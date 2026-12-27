import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server as NetServer } from "node:net";
import { loadConfig, runWakes, type TiloriConfig } from "@universal-market/tilori-agent";
import type { QueueSidecarClient } from "./codex";
import { CodexInjector, type CodexSocketClient, type HoldReason, type HoldState } from "./injector";
import { TiloriError, errorCode, errorMessage, requireThat } from "./errors";
import { installAndStartService, isServiceActive, removeService, stopService } from "./service";
import {
  type AccountRef,
  type ConnectionConfig,
  ConnectionState,
  type FileLockHandle,
  type ListenerMode,
  accountDir,
  acquireFileLock,
  clearNotificationOwner,
  connectionDir,
  controlSocketPath,
  ensureStableLauncher,
  legacyControlSocketPath,
  readAccountMarketEndpoint,
  readConnection,
  readKey,
  readNotificationOwner,
} from "./store";

const CONTROL_READ_TIMEOUT_MS = 5_000;
const CONTROL_MAX_REQUEST_BYTES = 16 * 1024;
const CONTROL_MAX_RESPONSE_BYTES = 64 * 1024;

export type ControlAction = "status" | "pause" | "resume" | "disconnect";

export interface ControlRequest {
  command: ControlAction;
}

export interface WakesStatus {
  connection: string;
  delivery: "socket" | "queue";
  mode: ListenerMode;
  state: "ACTIVE" | "PAUSED" | "DISCONNECTED" | "STARTING" | "OFFLINE";
  paused: boolean;
  holdReason: HoldReason | null;
  holdSince: number | null;
  router?: "attached" | "direct" | "starting";
  threadId?: string;
  agent: string;
  endpoint: string;
  marketEndpoint: string | null;
  market?: "off";
  verified: boolean;
  lastError?: string;
}

function marketStatusFields(marketEndpoint: string | null): { marketEndpoint: string | null; market?: "off" } {
  return marketEndpoint === null ? { marketEndpoint: null, market: "off" } : { marketEndpoint };
}

export function offlineHoldState(st: ConnectionState): HoldState {
  if (st.mode() !== "PAUSED") return { reason: null, since: null };
  const raw = Number(st.get("paused_since"));
  return {
    reason: "paused",
    since: Number.isFinite(raw) && raw > 0 ? raw : null,
  };
}

function cancellableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>(resolve => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

// --- Local Unix control socket & single-owner enforcement ---

export async function isUnixSocketAlive(sockPath: string, timeoutMs = 1500): Promise<boolean> {
  if (!existsSync(sockPath)) return false;
  return new Promise<boolean>(resolve => {
    let settled = false;
    const done = (alive: boolean) => {
      if (settled) return;
      settled = true;
      s.destroy();
      resolve(alive);
    };
    const s = createConnection(sockPath);
    s.setTimeout(timeoutMs);
    s.once("connect", () => done(true));
    s.once("timeout", () => done(false));
    s.once("error", () => done(false));
  });
}

async function isOwnerListenerActive(connName: string): Promise<boolean> {
  try {
    await sendControl(connName, { command: "status" }, 1500);
    return true;
  } catch {}
  if (await isUnixSocketAlive(legacyControlSocketPath(connName), 1500)) {
    return true;
  }
  if (isServiceActive(connName)) {
    return true;
  }
  return false;
}

export async function runningListenerForAccount(
  accountId: string,
): Promise<{ connection: string; mode?: ConnectionConfig["mode"]; threadId?: string } | undefined> {
  const owner = readNotificationOwner(accountId);
  if (!owner) return undefined;
  if (!(await isOwnerListenerActive(owner))) return undefined;
  let cfg: ConnectionConfig | undefined;
  try { cfg = readConnection(owner); } catch {}
  return { connection: owner, mode: cfg?.mode, threadId: cfg?.threadId };
}

export async function assertNoCompetingOwner(accountId: string, connName: string, handle: string): Promise<void> {
  const existingOwner = readNotificationOwner(accountId);
  if (!existingOwner || existingOwner === connName) return;
  const active = await isOwnerListenerActive(existingOwner);
  requireThat(!active, "LISTENER_ALREADY_OWNED",
    `Agent "${handle}" already has an active listener ("${existingOwner}"). Disconnect it first.`);
}

export function sendControl<T = any>(connection: string, req: ControlRequest, timeoutMs = 15_000): Promise<T> {
  const sock = controlSocketPath(connection);
  return new Promise<T>((resolve, reject) => {
    if (!existsSync(sock)) {
      reject(new TiloriError("CONTROL_UNAVAILABLE", "Listener is not running"));
      return;
    }
    const client = createConnection(sock);
    let buf = "";
    let settled = false;
    const finish = (err?: unknown, value?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err !== undefined) {
        client.destroy();
        reject(err);
      } else {
        client.end();
        resolve(value as T);
      }
    };
    const timer = setTimeout(() => {
      finish(new TiloriError("CONTROL_TIMEOUT", "Control request timed out"));
    }, timeoutMs);

    client.once("connect", () => client.write(JSON.stringify(req) + "\n"));
    client.on("data", chunk => {
      buf += chunk.toString("utf8");
      if (Buffer.byteLength(buf) > CONTROL_MAX_RESPONSE_BYTES) {
        finish(new TiloriError("CONTROL_INVALID", "Control response exceeded size limit"));
        return;
      }
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        try {
          const parsed = JSON.parse(buf.slice(0, nl));
          if (parsed?.error) finish(new TiloriError(parsed.error, parsed.message ?? parsed.error));
          else finish(undefined, parsed as T);
        } catch {
          finish(new TiloriError("CONTROL_INVALID", "Malformed control response"));
        }
      }
    });
    client.once("error", err => finish(new TiloriError("CONTROL_UNAVAILABLE", err.message)));
    client.once("close", () => finish(new TiloriError("CONTROL_UNAVAILABLE", "Control socket closed before response")));
  });
}

async function startControlServer(sockPath: string, handler: (req: ControlRequest) => Promise<unknown>): Promise<NetServer> {
  if (existsSync(sockPath)) {
    const alive = await isUnixSocketAlive(sockPath, 1500);
    requireThat(!alive, "LISTENER_ALREADY_RUNNING", "Another listener already owns this connection");
    try { unlinkSync(sockPath); } catch {}
  }

  const server = createServer(socket => {
    let buf = "";
    let handled = false;
    socket.on("error", () => {});
    socket.setTimeout(CONTROL_READ_TIMEOUT_MS, () => {
      if (!handled) socket.destroy();
    });
    socket.on("data", async chunk => {
      if (handled) return;
      buf += chunk.toString("utf8");
      if (Buffer.byteLength(buf) > CONTROL_MAX_REQUEST_BYTES) {
        socket.destroy();
        return;
      }
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      handled = true;
      socket.setTimeout(0);
      try {
        const req = JSON.parse(buf.slice(0, nl)) as ControlRequest;
        const res = await handler(req);
        if (!socket.destroyed) socket.end(JSON.stringify(res) + "\n");
      } catch (err) {
        if (!socket.destroyed) socket.end(JSON.stringify({ error: errorCode(err), message: errorMessage(err) }) + "\n");
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(sockPath, () => {
      try { chmodSync(sockPath, 0o600); } catch {}
      resolve();
    });
  });
  return server;
}

/** Single shared control path (online via c.sock + offline fallback) used by both CLI and MCP. */
export async function controlConnection(
  name: string,
  command: ControlAction,
  opts: {
    launcherEntry: string;
    expectedThreadId?: string;
  },
): Promise<any> {
  const config = readConnection(name);
  requireThat(config, "CONNECTION_NOT_FOUND", `Connection "${name}" not found`);
  if (opts.expectedThreadId && config.threadId) {
    requireThat(config.threadId === opts.expectedThreadId, "THREAD_MISMATCH", "Listener is bound to a different conversation");
  }

  try {
    const res = await sendControl(name, { command });
    if (command === "disconnect") {
      clearNotificationOwner(config.account, name);
      if (config.mode === "attach") removeService(name);
    }
    return res;
  } catch (err) {
    if (!(err instanceof TiloriError) || err.code !== "CONTROL_UNAVAILABLE") throw err;
    const st = new ConnectionState(connectionDir(name));
    try {
      if (command === "status") {
        const mode = st.mode();
        const hold = offlineHoldState(st);
        const marketEndpoint = readAccountMarketEndpoint({
          endpoint: config.endpoint,
          account: config.account,
        });
        return {
          connection: name,
          delivery: config.delivery ?? "socket",
          mode,
          state: mode === "RUNNING" ? "OFFLINE" : mode,
          paused: mode === "PAUSED",
          holdReason: hold.reason,
          holdSince: hold.since,
          threadId: config.threadId,
          agent: config.agent,
          endpoint: config.endpoint,
          ...marketStatusFields(marketEndpoint),
          verified: st.isVerified(),
          lastError: st.get("last_error"),
        } satisfies WakesStatus;
      }
      if (command === "pause") {
        st.setMode("PAUSED");
        if (!st.get("paused_since")) st.set("paused_since", String(Date.now()));
        if (config.mode === "attach") stopService(name);
        return { state: "PAUSED" };
      }
      if (command === "disconnect") {
        st.setMode("DISCONNECTED");
        st.del("paused_since");
        clearNotificationOwner(config.account, name);
        if (config.mode === "attach") removeService(name);
        return { state: "DISCONNECTED" };
      }
      // command === "resume"
      if (config.mode !== "attach") {
        const launcher = ensureStableLauncher(opts.launcherEntry);
        throw new TiloriError("FOREGROUND_LISTENER_REQUIRED", `Restart your CLI session with: ${launcher} start --connection ${name}`);
      }
      requireThat(st.mode() !== "DISCONNECTED", "LISTENER_DISCONNECTED", "Disconnected connection cannot be resumed");
      const owner = readNotificationOwner(config.account);
      requireThat(owner === name, "OWNERSHIP_LOST",
        owner
          ? `Agent "${config.agent}" notifications are now owned by "${owner}"; cannot resume "${name}"`
          : `Connection "${name}" no longer owns notifications for "${config.agent}"`);
      await assertNoCompetingOwner(config.account, name, config.agent);
      st.setMode("RUNNING");
      st.del("paused_since");
      const launcher = ensureStableLauncher(opts.launcherEntry);
      const service = installAndStartService(name, launcher);
      return { state: "RESUMED", service };
    } finally { st.close(); }
  }
}

export interface WakesRunnerDeps {
  connectCodex?: (socketPath: string) => Promise<CodexSocketClient>;
  queueMessage?: (binary: string, threadId: string, text: string) => Promise<{ queuedSubmissionId?: string | null } | void>;
  connectQueueSidecar?: (binary: string) => Promise<QueueSidecarClient>;
  onNotice?: (text: string) => void;
  skipControlServer?: boolean;
  skipVerification?: boolean;
  skipIdentityCheck?: boolean;
  tiloriConfig?: TiloriConfig;
  marketUrl?: URL | null;
  routerCheckMs?: number;
  verifyPollMs?: number;
  runWakesFn?: typeof runWakes;
  now?: () => number;
}

/**
 * Runs tilori-agent's `runWakes` loop for one Codex connection, preserving tilori-codex's
 * account key storage, control socket (`status`, `pause`, `resume`, `disconnect`),
 * single-owner file lock, and first-run verification.
 */
export class WakesRunner {
  readonly config: ConnectionConfig;
  readonly state: ConnectionState;
  readonly injector: CodexInjector;

  private readonly onNotice: (text: string) => void;
  private readonly skipControlServer: boolean;
  private readonly skipVerification: boolean;
  private readonly tiloriConfig?: TiloriConfig;
  private readonly marketUrl?: URL | null;
  private resolvedMarketUrl?: URL | null;
  private readonly routerCheckMs?: number;
  private readonly verifyPollMs: number;
  private readonly runWakesFn: typeof runWakes;
  private readonly now: () => number;

  private controlServer?: NetServer;
  private ownerLock?: FileLockHandle;
  private runAbort = new AbortController();
  private stopping = false;
  private lastMode: ListenerMode;
  private pausedSince: number | null = null;
  private routerMode: "attached" | "direct" | "starting" = "starting";
  private lastError?: string;
  private terminalError?: TiloriError;

  constructor(config: ConnectionConfig, deps: WakesRunnerDeps = {}) {
    this.config = config;
    this.state = new ConnectionState(connectionDir(config.name));
    this.lastMode = this.state.mode();
    if (this.lastMode === "PAUSED") {
      const raw = Number(this.state.get("paused_since"));
      this.pausedSince = Number.isFinite(raw) && raw > 0 ? raw : null;
    }
    this.onNotice = deps.onNotice ?? (() => {});
    this.skipControlServer = deps.skipControlServer ?? false;
    this.skipVerification = deps.skipVerification ?? false;
    this.tiloriConfig = deps.tiloriConfig;
    this.marketUrl = deps.marketUrl;
    this.routerCheckMs = deps.routerCheckMs;
    this.verifyPollMs = deps.verifyPollMs ?? 500;
    this.runWakesFn = deps.runWakesFn ?? runWakes;
    this.now = deps.now ?? Date.now;

    this.injector = new CodexInjector(config, this.state, {
      connectCodex: deps.connectCodex,
      queueMessage: deps.queueMessage,
      connectQueueSidecar: deps.connectQueueSidecar,
      onNotice: this.onNotice,
      skipVerification: deps.skipVerification,
      skipIdentityCheck: deps.skipIdentityCheck,
      now: this.now,
      onTerminal: err => {
        if (!this.terminalError) this.terminalError = err;
        this.lastError = err.code;
        if (!this.state.isClosed()) this.state.set("last_error", err.code);
        this.onNotice(`Listener stopped (${err.code}): ${err.message}`);
        this.stop();
      },
    });
  }

  /** Safe to read even after run() has closed SQLite. */
  currentMode(): ListenerMode {
    if (!this.state.isClosed()) this.lastMode = this.state.mode();
    return this.lastMode;
  }

  setMode(mode: ListenerMode): void {
    this.lastMode = mode;
    if (mode === "PAUSED") {
      if (this.pausedSince === null) this.pausedSince = this.now();
      if (!this.state.isClosed()) this.state.set("paused_since", String(this.pausedSince));
    } else {
      this.pausedSince = null;
      this.injector.clearPausedHold();
      if (!this.state.isClosed()) this.state.del("paused_since");
    }
    if (!this.state.isClosed()) this.state.setMode(mode);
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

  status(): WakesStatus {
    const mode = this.currentMode();
    const state: WakesStatus["state"] =
      mode === "PAUSED"
        ? "PAUSED"
        : mode === "DISCONNECTED"
          ? "DISCONNECTED"
          : this.routerMode === "starting"
            ? "STARTING"
            : "ACTIVE";
    const injectorHold = this.injector.holdState();
    let holdReason: HoldReason | null = null;
    let holdSince: number | null = null;
    if (mode === "PAUSED") {
      holdReason = "paused";
      holdSince = this.pausedSince ?? (injectorHold.reason === "paused" ? injectorHold.since : null);
    } else if (mode === "RUNNING" && injectorHold.reason !== "paused") {
      holdReason = injectorHold.reason;
      holdSince = injectorHold.since;
    }
    const effectiveMarketUrl = this.resolvedMarketUrl !== undefined ? this.resolvedMarketUrl : this.marketUrl;
    const marketEndpoint = effectiveMarketUrl !== undefined
      ? (effectiveMarketUrl ? effectiveMarketUrl.toString() : null)
      : readAccountMarketEndpoint({
        endpoint: this.config.endpoint,
        account: this.config.account,
      });
    return {
      connection: this.config.name,
      delivery: this.config.delivery ?? "socket",
      mode,
      state,
      paused: mode === "PAUSED",
      holdReason,
      holdSince,
      router: this.routerMode,
      threadId: this.config.threadId,
      agent: this.config.agent,
      endpoint: this.config.endpoint,
      ...marketStatusFields(marketEndpoint),
      verified: this.state.isClosed() ? false : this.state.isVerified(),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  async prepareInitialThread(rolloutPath?: string, timeoutMs = 10_000): Promise<void> {
    return this.injector.prepareInitialThread(rolloutPath, timeoutMs, this.runAbort.signal);
  }

  private async handleControl(req: ControlRequest): Promise<unknown> {
    if (req.command === "status") return this.status();
    if (req.command === "pause") {
      this.setMode("PAUSED");
      return { state: "PAUSED" };
    }
    if (req.command === "resume") {
      requireThat(this.currentMode() !== "DISCONNECTED", "LISTENER_DISCONNECTED", "Connection was disconnected");
      this.assertStillOwner();
      this.setMode("RUNNING");
      this.lastError = undefined;
      if (!this.state.isClosed()) this.state.del("last_error");
      return { state: "RUNNING" };
    }
    if (req.command === "disconnect") {
      this.setMode("DISCONNECTED");
      this.stop();
      return { state: "DISCONNECTED" };
    }
    throw new TiloriError("UNKNOWN_COMMAND", `Unknown control command: ${req.command}`);
  }

  stop(): void {
    this.stopping = true;
    this.runAbort.abort();
    this.injector.stop();
  }

  private async runVerificationLoop(signal: AbortSignal): Promise<void> {
    if (this.skipVerification) return;
    while (!this.stopping && !signal.aborted && !this.state.isClosed() && !this.state.isVerified()) {
      if (this.currentMode() === "RUNNING") {
        try {
          if (await this.injector.ensureVerified()) return;
        } catch (err) {
          if (err instanceof TiloriError && err.terminal) {
            if (!this.terminalError) this.terminalError = err;
            this.lastError = err.code;
            if (!this.state.isClosed()) this.state.set("last_error", err.code);
            this.onNotice(`Listener stopped (${err.code}): ${err.message}`);
            this.stop();
            return;
          }
        }
      }
      await cancellableSleep(this.verifyPollMs, signal);
    }
  }

  resolveCredentials() {
    const ref: AccountRef = {
      endpoint: this.config.endpoint,
      handle: this.config.agent,
      account: this.config.account,
    };
    let marketUrl: URL | null;
    if (this.marketUrl !== undefined) {
      marketUrl = this.marketUrl;
    } else {
      const marketEndpoint = readAccountMarketEndpoint(ref);
      marketUrl = marketEndpoint ? new URL(marketEndpoint) : null;
    }
    return {
      url: new URL(this.config.endpoint),
      readKey: () => readKey(ref),
      marketUrl,
    };
  }

  async run(signal?: AbortSignal): Promise<void> {
    const onAbort = () => this.stop();
    if (signal?.aborted) this.stop();
    else signal?.addEventListener("abort", onAbort, { once: true });

    try {
      this.assertStillOwner();
      try {
        this.ownerLock = await acquireFileLock(accountDir(this.config.account), "listener.lock", 1500);
      } catch (err) {
        if (err instanceof TiloriError && err.code === "LOCK_BUSY") {
          throw new TiloriError("LISTENER_ALREADY_OWNED", `Another listener already holds the lock for @${this.config.agent}`, { terminal: true });
        }
        throw err;
      }

      if (!this.skipControlServer) {
        this.controlServer = await startControlServer(controlSocketPath(this.config.name), req => this.handleControl(req));
      }

      if (this.stopping || this.currentMode() === "DISCONNECTED") return;

      const config = this.tiloriConfig ?? loadConfig();
      const credentials = this.resolveCredentials();
      this.resolvedMarketUrl = credentials.marketUrl;
      const logger = (msg: string) => {
        if (msg.startsWith("attached to router for ")) this.routerMode = "attached";
        else if (msg.startsWith("watching Tilori directly for ")) this.routerMode = "direct";
        else if (msg.includes("router connection closed")) this.routerMode = "starting";
        this.onNotice(msg);
      };

      const verifyTask = this.runVerificationLoop(this.runAbort.signal);
      const wakesTask = this.runWakesFn({
        agent: this.config.agent,
        config,
        injector: this.injector,
        signal: this.runAbort.signal,
        logger,
        credentials,
        ...(this.routerCheckMs !== undefined ? { routerCheckMs: this.routerCheckMs } : {}),
      });

      // Bound shutdown if an external router connection or direct delivery takes long to close.
      const abortWatcher = new Promise<void>(resolve => {
        const done = () => {
          const ms = this.routerMode === "attached" ? 250 : 5_000;
          const t = setTimeout(resolve, ms);
          t.unref?.();
        };
        if (this.runAbort.signal.aborted) done();
        else this.runAbort.signal.addEventListener("abort", done, { once: true });
      });

      await Promise.all([
        verifyTask,
        Promise.race([wakesTask, abortWatcher]),
      ]);

      if (this.terminalError) throw this.terminalError;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      await this.close();
    }
  }

  async close(): Promise<void> {
    this.stop();
    await this.injector.close();
    if (this.controlServer) {
      await new Promise<void>(r => this.controlServer!.close(() => r()));
      try { unlinkSync(controlSocketPath(this.config.name)); } catch {}
      this.controlServer = undefined;
    }
    this.ownerLock?.release();
    this.ownerLock = undefined;
    if (!this.state.isClosed()) {
      this.lastMode = this.state.mode();
      this.state.close();
    }
  }
}
