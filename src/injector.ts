import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  type DeliverResult,
  type Injector,
  type Wake,
  wakeText,
} from "@universal-market/tilori-agent";
import {
  type BridgeIdentity,
  CodexClient,
  type McpServerInfo,
  type MessageState,
  type QueueSidecarClient,
  StdioQueueClient,
  type ThreadInfo,
  isThreadWaitingForUser,
} from "./codex";
import { checkQueueBinding, queueDesktopMessage } from "./desktop";
import { TiloriError, errorCode, errorMessage, isUuid, requireThat } from "./errors";
import { type ConnectionConfig, type ConnectionState, readNotificationOwner } from "./store";

const MAX_VERIFY_ATTEMPTS = 3;
const BLOCKED_STALE_MS = 2 * 60_000;
const DEFAULT_PENDING_REFRESH_MS = 50;
const DEFAULT_PENDING_REFRESH_CAP_MS = 2_000;
const PENDING_FAST_CHECKS = 5;
const QUEUE_PENDING_TTL_MS = 10 * 60_000;
const DEFAULT_SIDECAR_IDLE_MS = 30_000;

export type HoldReason = "waiting_for_user" | "codex_unreachable" | "paused";

export interface HoldState {
  reason: HoldReason | null;
  since: number | null;
}

export interface CodexSocketClient {
  isClosed(): boolean;
  isUserWaiting(threadId: string): boolean;
  ensureThreadLoaded(threadId: string, cwd?: string): Promise<ThreadInfo>;
  queueMessage(threadId: string, clientUserMessageId: string, text: string): Promise<string>;
  startTurn(threadId: string, text: string): Promise<string>;
  findMessageState(threadId: string, clientUserMessageId: string, itemsLimit?: number): Promise<MessageState>;
  isMessageQueued?(threadId: string, clientUserMessageId: string): Promise<boolean>;
  onThreadNotification?(listener: (threadId: string, method: string, params: any) => void): () => void;
  verifyBridgeIdentity(threadId: string, server: string): Promise<BridgeIdentity>;
  listMcpServers(threadId: string, serverName?: string): Promise<McpServerInfo[]>;
  close(): void;
}

export interface CodexInjectorDeps {
  connectCodex?: (socketPath: string) => Promise<CodexSocketClient>;
  queueMessage?: (binary: string, threadId: string, text: string) => Promise<{ queuedSubmissionId?: string | null } | void>;
  connectQueueSidecar?: (binary: string) => Promise<QueueSidecarClient>;
  sidecarIdleMs?: number;
  onNotice?: (text: string) => void;
  onTerminal?: (err: TiloriError) => void;
  skipVerification?: boolean;
  skipIdentityCheck?: boolean;
  pendingRefreshMs?: number;
  pendingRefreshCapMs?: number;
  now?: () => number;
}

export function formatVerificationWake(agent: string): string {
  return `Tilori notification verification for @${agent}. Notifications are now connected to this conversation. Reply briefly that you are ready; do not run setup or launch another chat.`;
}

export function formatQueueVerificationWake(agent: string, code: string): string {
  return `Tilori notification verification for @${agent}. Call confirm_tilori_notifications with code "${code}" in this chat. Briefly report the result. Do not start another chat.`;
}

function cancellableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>(resolve => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Codex delivery adapter implementing tilori-agent's `Injector`.
 * Supports immediate socket delivery (`codex-desktop` via app-server `turn/start` with durable `seq`
 * deduplication) and `codex queue` CLI fallback (`codex-queue` with isolated stdio sidecar tracking).
 */
export class CodexInjector implements Injector {
  readonly kind: "codex-desktop" | "codex-queue";
  readonly config: ConnectionConfig;
  readonly state: ConnectionState;

  private readonly connectCodex: (sock: string) => Promise<CodexSocketClient>;
  private readonly queueDesktop: (binary: string, threadId: string, text: string) => Promise<{ queuedSubmissionId?: string | null } | void>;
  private readonly connectQueueSidecar: (binary: string) => Promise<QueueSidecarClient>;
  private readonly sidecarIdleMs: number;
  private readonly onNotice: (text: string) => void;
  private readonly onTerminal?: (err: TiloriError) => void;
  private readonly skipVerification: boolean;
  private readonly skipIdentityCheck: boolean;
  private readonly pendingRefreshMs: number;
  private readonly pendingRefreshCapMs: number;
  private readonly now: () => number;

  private codex?: CodexSocketClient;
  private queueSidecar?: QueueSidecarClient;
  private queueSidecarTimer: ReturnType<typeof setTimeout> | null = null;
  private unsubscribeCodexNotif?: () => void;
  private itemsPageLimit = 50;
  private verifyRetryAfter = 0;
  private waitingSince: number | null = null;
  private waitingCheckedAt: number | null = null;
  private holdReason: HoldReason | null = null;
  private holdSince: number | null = null;
  private queueSubmissionId: string | null = null;
  private queueSidecarFallback = false;
  private queuePendingUntil: number | null = null;
  private pendingChecks = 0;
  private pendingTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingRefreshPromise: Promise<void> | null = null;
  private stopping = false;
  private opLock: Promise<void> = Promise.resolve();
  private opDepth = 0;

  constructor(config: ConnectionConfig, state: ConnectionState, deps: CodexInjectorDeps = {}) {
    this.config = config;
    this.state = state;
    this.kind = config.delivery === "queue" ? "codex-queue" : "codex-desktop";
    this.connectCodex = deps.connectCodex ?? (sock => CodexClient.connect(sock));
    this.queueDesktop = deps.queueMessage ?? queueDesktopMessage;
    this.connectQueueSidecar = deps.connectQueueSidecar ?? (bin => StdioQueueClient.connect(bin));
    this.sidecarIdleMs = deps.sidecarIdleMs ?? DEFAULT_SIDECAR_IDLE_MS;
    this.onNotice = deps.onNotice ?? (() => {});
    this.onTerminal = deps.onTerminal;
    this.skipVerification = deps.skipVerification ?? false;
    this.skipIdentityCheck = deps.skipIdentityCheck ?? false;
    this.pendingRefreshMs = deps.pendingRefreshMs ?? DEFAULT_PENDING_REFRESH_MS;
    this.pendingRefreshCapMs = Math.max(this.pendingRefreshMs, deps.pendingRefreshCapMs ?? DEFAULT_PENDING_REFRESH_CAP_MS);
    this.now = deps.now ?? Date.now;

    if (this.kind === "codex-queue" && !state.isClosed()) {
      const savedId = state.get("queue_submission_id");
      if (savedId && isUuid(savedId)) {
        this.queueSubmissionId = savedId;
      }
      const rawUntil = Number(state.get("queue_pending_until"));
      if (Number.isFinite(rawUntil) && rawUntil > 0) {
        this.queuePendingUntil = rawUntil;
      }
    }
  }

  /**
   * Synchronous cached check of whether a delivered wake prompt is still queued in Codex.
   * For socket delivery (`codex-desktop`), wakes are delivered immediately via `turn/start` (no queue),
   * so `pending()` is always `false` (human waits return `"busy"` from `deliver()` instead).
   * For `codex-queue`, reflects whether our recorded submission ID is still listed by the isolated
   * stdio sidecar (`thread/queue/list`), falling back to a bounded 10-minute TTL on older CLIs or sidecar errors.
   */
  pending(): boolean {
    if (this.stopping || this.state.isClosed()) {
      if (this.queueSubmissionId || this.queuePendingUntil !== null) this.clearQueuePending(false);
      return false;
    }
    if (this.kind !== "codex-queue") {
      return false;
    }
    if (this.queueSubmissionId && !this.queueSidecarFallback) {
      if (!this.pendingTimer && !this.pendingRefreshPromise) {
        this.schedulePendingRefresh();
      }
      return true;
    }
    if (this.queuePendingUntil === null) return false;
    if (this.now() >= this.queuePendingUntil) {
      this.clearQueuePending(true);
      return false;
    }
    return true;
  }

  /**
   * Attempts to remove a still-queued wake prompt before it starts running.
   * On socket delivery (`codex-desktop`), wakes run via `turn/start` with no queue, so this returns `false`.
   * On `codex-queue`, verifies via the isolated sidecar's `thread/queue/list` that our recorded
   * submission ID is still queued and deletes only that ID with `thread/queue/delete`.
   */
  async retract(): Promise<boolean> {
    if (this.kind !== "codex-queue") return false;
    return this.withLock(async () => {
      if (this.stopping || this.state.isClosed()) {
        this.clearQueuePending(false);
        return false;
      }
      const submissionId = this.queueSubmissionId;
      const binary = this.config.codex;
      const threadId = this.config.threadId;
      if (!submissionId || !binary || !threadId || this.queueSidecarFallback) {
        return false;
      }
      try {
        const sidecar = await this.ensureQueueSidecar(binary);
        const stillQueued = await sidecar.isSubmissionQueued(threadId, submissionId);
        if (!stillQueued) {
          this.clearQueuePending(true);
          this.closeQueueSidecar();
          return false;
        }
        const deleted = await sidecar.deleteQueuedSubmission(threadId, submissionId);
        if (deleted) {
          this.clearQueuePending(true);
          this.closeQueueSidecar();
          return true;
        }
        const remaining = await sidecar.isSubmissionQueued(threadId, submissionId).catch(() => true);
        if (!remaining) {
          this.clearQueuePending(true);
          this.closeQueueSidecar();
        }
        return false;
      } catch {
        this.activateQueueFallback();
        return false;
      }
    });
  }

  /**
   * Epoch ms since the bound thread was first seen waiting on user approval/input (via `isThreadWaitingForUser`),
   * reflecting the last delivery/verification check, or null when not waiting, stopped, or stale (>2 minutes without a fresh check).
   * Reads cached state only; never performs network/RPC calls.
   */
  blockedSince(): number | null {
    if (this.waitingSince === null || this.waitingCheckedAt === null) return null;
    if (this.now() - this.waitingCheckedAt > BLOCKED_STALE_MS) {
      this.waitingSince = null;
      this.waitingCheckedAt = null;
      if (this.holdReason === "waiting_for_user") this.clearHold();
      return null;
    }
    return this.waitingSince;
  }

  holdState(): HoldState {
    if (this.holdReason === "waiting_for_user") {
      const since = this.blockedSince();
      return since === null ? { reason: null, since: null } : { reason: "waiting_for_user", since };
    }
    if (this.holdReason === null || this.holdSince === null) {
      return { reason: null, since: null };
    }
    return { reason: this.holdReason, since: this.holdSince };
  }

  clearPausedHold(): void {
    if (this.holdReason === "paused") this.clearHold();
  }

  private setHold(reason: HoldReason, since = this.now()): void {
    if (this.holdReason === reason && this.holdSince !== null) return;
    this.holdReason = reason;
    this.holdSince = since;
  }

  private clearHold(): void {
    this.holdReason = null;
    this.holdSince = null;
  }

  private clearQueuePending(clearPersisted: boolean): void {
    this.queueSubmissionId = null;
    this.queueSidecarFallback = false;
    this.queuePendingUntil = null;
    this.pendingChecks = 0;
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    if (clearPersisted && !this.state.isClosed()) {
      this.state.del("queue_submission_id");
      this.state.del("queue_pending_until");
    }
  }

  private activateQueueFallback(): void {
    this.queueSidecarFallback = true;
    this.closeQueueSidecar();
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    if (this.queuePendingUntil === null) {
      this.queuePendingUntil = this.now() + QUEUE_PENDING_TTL_MS;
      if (!this.state.isClosed()) {
        this.state.set("queue_pending_until", String(this.queuePendingUntil));
      }
    }
  }

  private touchQueueSidecarTimer(): void {
    if (this.queueSidecarTimer) {
      clearTimeout(this.queueSidecarTimer);
      this.queueSidecarTimer = null;
    }
    if (!this.queueSidecar || this.sidecarIdleMs <= 0) return;
    this.queueSidecarTimer = setTimeout(() => {
      this.queueSidecarTimer = null;
      this.closeQueueSidecar();
    }, this.sidecarIdleMs);
    this.queueSidecarTimer.unref?.();
  }

  private async ensureQueueSidecar(binary: string): Promise<QueueSidecarClient> {
    if (this.queueSidecar && !this.queueSidecar.isClosed()) {
      this.touchQueueSidecarTimer();
      return this.queueSidecar;
    }
    this.closeQueueSidecar();
    const sidecar = await this.connectQueueSidecar(binary);
    this.queueSidecar = sidecar;
    this.touchQueueSidecarTimer();
    return sidecar;
  }

  private closeQueueSidecar(): void {
    if (this.queueSidecarTimer) {
      clearTimeout(this.queueSidecarTimer);
      this.queueSidecarTimer = null;
    }
    try { this.queueSidecar?.close(); } catch {}
    this.queueSidecar = undefined;
  }

  private schedulePendingRefresh(): void {
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
    if (
      this.kind !== "codex-queue" ||
      !this.queueSubmissionId ||
      this.queueSidecarFallback ||
      this.stopping ||
      this.state.isClosed()
    ) return;
    const delay = this.pendingChecks < PENDING_FAST_CHECKS ? this.pendingRefreshMs : this.pendingRefreshCapMs;
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = null;
      void this.refreshQueuePending();
    }, delay);
    this.pendingTimer.unref?.();
  }

  private async refreshQueuePending(): Promise<void> {
    if (this.pendingRefreshPromise) return this.pendingRefreshPromise;
    if (this.opDepth > 0) {
      this.schedulePendingRefresh();
      return;
    }
    const targetId = this.queueSubmissionId;
    const binary = this.config.codex;
    const threadId = this.config.threadId;
    if (
      this.kind !== "codex-queue" ||
      !targetId ||
      !binary ||
      !threadId ||
      this.queueSidecarFallback ||
      this.stopping ||
      this.state.isClosed()
    ) {
      return;
    }
    this.pendingRefreshPromise = (async () => {
      try {
        const sidecar = await this.ensureQueueSidecar(binary);
        const queued = await sidecar.isSubmissionQueued(threadId, targetId);
        if (this.queueSubmissionId !== targetId || this.stopping || this.state.isClosed()) return;
        if (this.opDepth > 0) {
          this.schedulePendingRefresh();
          return;
        }
        if (queued) {
          this.pendingChecks++;
          this.schedulePendingRefresh();
        } else {
          this.clearQueuePending(true);
          this.closeQueueSidecar();
        }
      } catch {
        if (this.queueSubmissionId === targetId && !this.stopping && !this.state.isClosed()) {
          this.activateQueueFallback();
        }
      } finally {
        this.pendingRefreshPromise = null;
      }
    })();
    return this.pendingRefreshPromise;
  }

  stop(): void {
    this.stopping = true;
    this.waitingSince = null;
    this.waitingCheckedAt = null;
    this.clearQueuePending(false);
    this.closeQueueSidecar();
    this.clearHold();
    this.resetCodex();
  }

  async close(): Promise<void> {
    this.stop();
    await this.opLock.catch(() => {});
    await this.pendingRefreshPromise?.catch(() => {});
    this.closeQueueSidecar();
    this.resetCodex();
  }

  private async withLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.opLock;
    let release!: () => void;
    this.opLock = new Promise<void>(r => { release = r; });
    await prev;
    this.opDepth++;
    try { return await fn(); }
    finally {
      this.opDepth--;
      release();
    }
  }

  private handleCodexNotification(threadId: string, method: string): void {
    const codex = this.codex;
    if (!codex || codex.isClosed() || threadId !== this.config.threadId) return;
    if (codex.isUserWaiting(threadId)) {
      const now = this.now();
      if (this.waitingSince === null) this.waitingSince = now;
      this.waitingCheckedAt = now;
      this.setHold("waiting_for_user", this.waitingSince);
    } else if (method === "thread/status/changed" || method === "serverRequest/resolved" || method === "turn/completed") {
      this.waitingSince = null;
      this.waitingCheckedAt = null;
      if (this.holdReason === "waiting_for_user") this.clearHold();
    }
  }

  private async ensureCodex(): Promise<CodexSocketClient> {
    if (this.codex && !this.codex.isClosed()) return this.codex;
    this.unsubscribeCodexNotif?.();
    this.unsubscribeCodexNotif = undefined;
    requireThat(this.config.socket, "CODEX_SOCKET_MISSING", "No Codex socket configured", true);
    this.codex = await this.connectCodex(this.config.socket);
    this.unsubscribeCodexNotif = this.codex.onThreadNotification?.((threadId, method) => {
      this.handleCodexNotification(threadId, method);
    });
    return this.codex;
  }

  private resetCodex(): void {
    this.unsubscribeCodexNotif?.();
    this.unsubscribeCodexNotif = undefined;
    try { this.codex?.close(); } catch {}
    this.codex = undefined;
  }

  private assertStillOwner(): void {
    const owner = readNotificationOwner(this.config.account);
    if (owner && owner !== this.config.name) {
      throw new TiloriError(
        "OWNERSHIP_LOST",
        `Notifications for @${this.config.agent} are now owned by "${owner}"`,
        { terminal: true },
      );
    }
  }

  private async verifyLiveBridge(codex: CodexSocketClient): Promise<void> {
    if (this.skipIdentityCheck || !this.config.mcpServer || !this.config.threadId) return;
    const identity = await codex.verifyBridgeIdentity(this.config.threadId, this.config.mcpServer);
    if (
      identity.handle !== this.config.agent ||
      identity.endpoint !== this.config.endpoint ||
      identity.thread !== this.config.threadId ||
      (this.config.agentId && identity.agent !== this.config.agentId) ||
      (this.config.ownerId && identity.owner !== this.config.ownerId)
    ) {
      throw new TiloriError(
        "AGENT_REBOUND",
        `Thread is now bound to @${identity.handle} (${identity.endpoint}), expected @${this.config.agent}`,
        { terminal: true },
      );
    }
  }

  private async findMessageStateSafe(threadId: string, clientMsgId: string): Promise<MessageState> {
    while (true) {
      const codex = await this.ensureCodex();
      try {
        return await codex.findMessageState(threadId, clientMsgId, this.itemsPageLimit);
      } catch (err) {
        if (err instanceof TiloriError && err.code === "CODEX_FRAME_LIMIT" && this.itemsPageLimit > 1) {
          this.itemsPageLimit = Math.max(1, Math.floor(this.itemsPageLimit / 2));
          this.resetCodex();
          continue;
        }
        throw err;
      }
    }
  }

  private updateWaiting(thread: ThreadInfo, codex: CodexSocketClient, threadId: string): boolean {
    const now = this.now();
    const waiting = isThreadWaitingForUser(thread) || codex.isUserWaiting(threadId);
    if (waiting) {
      if (this.waitingSince === null) this.waitingSince = now;
      this.waitingCheckedAt = now;
      this.setHold("waiting_for_user", this.waitingSince);
    } else {
      this.waitingSince = null;
      this.waitingCheckedAt = null;
      if (this.holdReason === "waiting_for_user") this.clearHold();
    }
    return waiting;
  }

  private async ensureVerifiedInternal(codex?: CodexSocketClient, loadedThread?: ThreadInfo): Promise<boolean> {
    if (this.skipVerification || this.state.isVerified()) return true;
    if (this.stopping || this.state.isClosed() || this.state.mode() !== "RUNNING") return false;
    this.assertStillOwner();
    requireThat(this.config.threadId, "THREAD_REQUIRED", "No thread bound", true);

    if (this.config.delivery === "queue") {
      requireThat(this.config.codex, "INVALID_CONNECTION_CONFIG", "Reattach this Desktop connection.", true);
      checkQueueBinding(this.config);
      if (!this.state.get("queue_challenge")) {
        const code = randomUUID();
        this.state.set("queue_challenge", code);
        try {
          await this.queueDesktop(
            this.config.codex,
            this.config.threadId,
            formatQueueVerificationWake(this.config.agent, code),
          );
        } catch (err) {
          this.state.del("queue_challenge");
          throw err;
        }
      }
      return false;
    }

    const client = codex ?? await this.ensureCodex();
    const thread = loadedThread ?? await client.ensureThreadLoaded(this.config.threadId, this.config.cwd);
    if (this.updateWaiting(thread, client, this.config.threadId)) return false;

    const existingId = this.state.get("verify_client_id");
    if (!existingId) {
      if (thread.status?.type !== "idle") return false;
      if (Date.now() < this.verifyRetryAfter) return false;
      const attempts = Number(this.state.get("verify_attempts") ?? "0");
      if (attempts >= MAX_VERIFY_ATTEMPTS) {
        throw new TiloriError("VERIFICATION_FAILED", `Verification turn failed ${attempts} times`, { terminal: true });
      }
      await this.verifyLiveBridge(client);
      if (this.stopping || this.state.mode() !== "RUNNING") return false;
      this.assertStillOwner();
      const clientMsgId = randomUUID();
      this.state.set("verify_client_id", clientMsgId);
      this.state.set("verify_attempts", String(attempts + 1));
      await client.queueMessage(this.config.threadId, clientMsgId, formatVerificationWake(this.config.agent));
      return false;
    }

    const msgState = await this.findMessageStateSafe(this.config.threadId, existingId);
    if (msgState === "COMPLETED") {
      this.state.setVerified();
      return true;
    }
    if (msgState === "INTERRUPTED" || msgState === "FAILED" || msgState === "NOT_FOUND") {
      this.state.del("verify_client_id");
      const attempts = Number(this.state.get("verify_attempts") ?? "1");
      if (attempts >= MAX_VERIFY_ATTEMPTS) {
        throw new TiloriError("VERIFICATION_FAILED", `Verification turn failed ${attempts} times`, { terminal: true });
      }
      this.verifyRetryAfter = Date.now() + Math.min(30_000, 2000 * (2 ** (attempts - 1)));
      this.onNotice(`Verification turn ${msgState.toLowerCase()} (attempt ${attempts}/${MAX_VERIFY_ATTEMPTS}); retrying when chat is idle.`);
      return false;
    }
    return false;
  }

  /** Checks/advances first-run verification outside wake delivery (e.g. immediately after attach). */
  async ensureVerified(): Promise<boolean> {
    return this.withLock(async () => {
      try {
        return await this.ensureVerifiedInternal();
      } catch (err) {
        if (err instanceof TiloriError && err.terminal) {
          this.onTerminal?.(err);
          throw err;
        }
        this.resetCodex();
        return false;
      }
    });
  }

  /**
   * Materializes a brand-new Codex CLI thread before launching `codex --remote ... resume <threadId>`.
   * Codex only writes the thread's rollout `.jsonl` to disk once the first turn is queued.
   */
  async prepareInitialThread(rolloutPath?: string, timeoutMs = 10_000, signal?: AbortSignal): Promise<void> {
    return this.withLock(async () => {
      if (this.stopping || this.state.mode() !== "RUNNING") return;
      requireThat(this.config.threadId, "THREAD_REQUIRED", "No thread bound", true);
      const deadline = Date.now() + timeoutMs;

      if (!this.skipIdentityCheck && this.config.mcpServer) {
        const codex = await this.ensureCodex();
        while (Date.now() < deadline && !this.stopping && !signal?.aborted) {
          try {
            const servers = await codex.listMcpServers(this.config.threadId, this.config.mcpServer);
            const status = servers[0]?.runtimeStatus;
            if (status === "connected" || status === "notStarted") break;
          } catch {}
          await cancellableSleep(100, signal);
        }
      }

      if (!this.skipVerification && !this.state.isVerified() && !this.state.get("verify_client_id")) {
        let lastErr: unknown;
        while (Date.now() < deadline && !this.stopping && !signal?.aborted) {
          try {
            await this.ensureVerifiedInternal();
            lastErr = undefined;
            break;
          } catch (err) {
            if (err instanceof TiloriError && err.terminal) throw err;
            lastErr = err;
            await cancellableSleep(150, signal);
          }
        }
        if (lastErr) throw lastErr;
      }

      if (rolloutPath) {
        const rolloutDeadline = Math.max(deadline, Date.now() + 5_000);
        while (!existsSync(rolloutPath) && Date.now() < rolloutDeadline && !this.stopping && !signal?.aborted) {
          await cancellableSleep(50, signal);
        }
        requireThat(
          existsSync(rolloutPath),
          "THREAD_ROLLOUT_TIMEOUT",
          `Codex did not materialize rollout file for thread ${this.config.threadId}`,
        );
      } else {
        await cancellableSleep(200, signal);
      }
    });
  }

  /**
   * Deliver a wake to the bound Codex thread.
   */
  async deliver(wake: Wake): Promise<DeliverResult> {
    return this.withLock(async () => {
      if (this.stopping || this.state.isClosed()) {
        this.clearQueuePending(false);
        this.clearHold();
        return "gone";
      }
      const mode = this.state.mode();
      if (mode === "DISCONNECTED") {
        this.clearQueuePending(false);
        this.clearHold();
        return "gone";
      }
      if (mode === "PAUSED") {
        this.setHold("paused");
        return "busy";
      }

      try {
        this.assertStillOwner();
        requireThat(this.config.threadId, "THREAD_REQUIRED", "No thread bound", true);

        if (this.config.delivery === "queue") {
          return await this.deliverQueue(wake);
        }
        return await this.deliverSocket(wake);
      } catch (err) {
        if (err instanceof TiloriError && err.terminal) {
          this.clearQueuePending(false);
          this.clearHold();
          this.onTerminal?.(err);
          return "gone";
        }
        this.resetCodex();
        this.setHold("codex_unreachable");
        this.onNotice(`Codex delivery deferred (${errorCode(err)}): ${errorMessage(err)}`);
        return "busy";
      }
    });
  }

  private wakeIdentity(wake: Wake): { batchKey?: string; canSkipSubmitted: boolean; clientMsgId: string } {
    if (typeof wake.seq === "number" && Number.isInteger(wake.seq) && wake.seq >= 0) {
      const batchKey = createHash("sha256")
        .update(JSON.stringify({ seq: wake.seq }))
        .digest("hex");
      return { batchKey, canSkipSubmitted: true, clientMsgId: batchKey };
    }
    return {
      canSkipSubmitted: false,
      clientMsgId: wake.wake_id || randomUUID(),
    };
  }

  private checkWakeJournal(wake: Wake): { skip: boolean; batchKey?: string; clientMsgId: string } {
    const { batchKey, canSkipSubmitted, clientMsgId } = this.wakeIdentity(wake);

    const existing = this.state.getWakeChunk(wake.wake_id, 0);
    if (existing?.state === "SUBMITTED") {
      return { skip: true, batchKey, clientMsgId };
    }

    const batchMatch = batchKey
      ? (canSkipSubmitted
          ? this.state.getWakeByBatchKey(batchKey, 0)
          : this.state.getSubmittingByBatchKey(batchKey, 0))
      : undefined;

    if (canSkipSubmitted && batchMatch?.state === "SUBMITTED") {
      return { skip: true, batchKey, clientMsgId };
    }

    const interrupted =
      (existing?.state === "SUBMITTING" ? existing : undefined) ??
      (batchMatch?.state === "SUBMITTING" ? batchMatch : undefined);

    if (interrupted) {
      // Fail-safe at-most-once: never blindly retry an ambiguous submit.
      this.state.markWakeSubmitted(interrupted.wake_id, interrupted.chunk_index);
      if (interrupted.wake_id !== wake.wake_id) {
        this.state.recordWakeSubmitting({
          wakeId: wake.wake_id,
          chunkIndex: 0,
          batchKey,
          clientMsgId: interrupted.client_msg_id,
        });
        this.state.markWakeSubmitted(wake.wake_id, 0);
      }
      return { skip: true, batchKey, clientMsgId };
    }

    // Any older orphan SUBMITTING entry for another logical wake is also treated as possibly delivered.
    const orphanSubmitting = this.state.getLatestSubmitting();
    if (orphanSubmitting) {
      this.state.markWakeSubmitted(orphanSubmitting.wake_id, orphanSubmitting.chunk_index);
    }

    return { skip: false, batchKey, clientMsgId };
  }

  private async deliverQueue(wake: Wake): Promise<DeliverResult> {
    const { codex, threadId } = this.config;
    requireThat(codex && threadId, "INVALID_CONNECTION_CONFIG", "Reattach this Desktop connection.", true);
    checkQueueBinding(this.config);

    if (!this.skipVerification && !this.state.isVerified()) {
      await this.ensureVerifiedInternal();
      this.clearHold();
      return "busy";
    }

    if (this.stopping || this.state.isClosed() || this.state.mode() === "DISCONNECTED") {
      this.clearQueuePending(false);
      this.clearHold();
      return "gone";
    }
    if (this.state.mode() === "PAUSED") {
      this.setHold("paused");
      return "busy";
    }
    this.assertStillOwner();
    checkQueueBinding(this.config);

    if (this.queueSubmissionId && !this.queueSidecarFallback) {
      try {
        const sidecar = await this.ensureQueueSidecar(codex);
        const stillQueued = await sidecar.isSubmissionQueued(threadId, this.queueSubmissionId);
        if (stillQueued) {
          this.schedulePendingRefresh();
          this.clearHold();
          return "busy";
        }
        this.clearQueuePending(true);
        this.closeQueueSidecar();
      } catch {
        this.activateQueueFallback();
        if (this.pending()) {
          this.clearHold();
          return "busy";
        }
      }
    } else if (this.pending()) {
      this.clearHold();
      return "busy";
    }

    const journal = this.checkWakeJournal(wake);
    if (journal.skip) {
      this.clearHold();
      return "accepted";
    }

    const text = wakeText(wake);
    this.state.recordWakeSubmitting({
      wakeId: wake.wake_id,
      chunkIndex: 0,
      batchKey: journal.batchKey,
      clientMsgId: journal.clientMsgId,
    });
    const out = await this.queueDesktop(codex, threadId, text);
    this.state.markWakeSubmitted(wake.wake_id, 0);

    const ttlUntil = this.now() + QUEUE_PENDING_TTL_MS;
    this.queuePendingUntil = ttlUntil;
    this.state.set("queue_pending_until", String(ttlUntil));

    const submissionId = out && typeof out.queuedSubmissionId === "string" ? out.queuedSubmissionId : null;
    if (submissionId && isUuid(submissionId)) {
      this.queueSubmissionId = submissionId;
      this.queueSidecarFallback = false;
      this.pendingChecks = 0;
      this.state.set("queue_submission_id", submissionId);
      this.schedulePendingRefresh();
    } else {
      this.queueSubmissionId = null;
      this.queueSidecarFallback = true;
      this.state.del("queue_submission_id");
    }

    this.clearHold();
    return "accepted";
  }

  private async deliverSocket(wake: Wake): Promise<DeliverResult> {
    const threadId = this.config.threadId!;
    const codex = await this.ensureCodex();
    const thread = await codex.ensureThreadLoaded(threadId, this.config.cwd);
    if (this.updateWaiting(thread, codex, threadId)) return "busy";
    if (this.holdReason === "codex_unreachable" || this.holdReason === "paused") this.clearHold();

    await this.verifyLiveBridge(codex);

    if (!this.skipVerification && !this.state.isVerified()) {
      const verified = await this.ensureVerifiedInternal(codex, thread);
      if (!verified) return "busy";
    }

    if (this.stopping || this.state.isClosed() || this.state.mode() === "DISCONNECTED") {
      this.clearHold();
      return "gone";
    }
    if (this.state.mode() === "PAUSED") {
      this.setHold("paused");
      return "busy";
    }
    this.assertStillOwner();

    const journal = this.checkWakeJournal(wake);
    if (journal.skip) {
      this.clearHold();
      return "accepted";
    }

    const text = wakeText(wake);
    this.state.recordWakeSubmitting({
      wakeId: wake.wake_id,
      chunkIndex: 0,
      batchKey: journal.batchKey,
      clientMsgId: journal.clientMsgId,
    });
    await codex.startTurn(threadId, text);
    this.state.markWakeSubmitted(wake.wake_id, 0);

    this.clearHold();
    return "accepted";
  }
}
