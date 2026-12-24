import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { PLUGIN_VERSION, TiloriError, assertUuid, requireThat } from "./errors";

export const BRIDGE_IDENTITY_TOOL = "get_tilori_notification_identity";

export interface ThreadInfo {
  id: string;
  cwd: string;
  path?: string;
  ephemeral: boolean;
  status: { type: string; activeFlags?: string[] };
  canAcceptDirectInput?: boolean | null;
}

export interface McpServerInfo {
  name: string;
  runtimeStatus: string;
  httpOrigin?: string | null;
  tools?: Record<string, unknown>;
}

export interface BridgeIdentity {
  thread: string;
  endpoint: string;
  handle: string;
  agent: string;
  owner: string;
}

export type MessageState = "QUEUED" | "RUNNING" | "COMPLETED" | "INTERRUPTED" | "FAILED" | "NOT_FOUND" | "UNKNOWN";

export interface QueueSidecarClient {
  isClosed(): boolean;
  isSubmissionQueued(threadId: string, queuedSubmissionId: string): Promise<boolean>;
  deleteQueuedSubmission(threadId: string, queuedSubmissionId: string): Promise<boolean>;
  close(): void;
}

const HUMAN_WAIT_REQUEST_METHODS = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/permissions/requestApproval",
  "item/tool/requestUserInput",
  "mcpServer/elicitation/request",
]);

export function desktopSocketPath(): string {
  const codexHome = process.env.CODEX_HOME || join(process.env.HOME || homedir(), ".codex");
  return join(codexHome, "app-server-control", "app-server-control.sock");
}

export function parseThreadId(input: string): string {
  if (!input.startsWith("codex://")) {
    assertUuid(input, "INVALID_THREAD_ID");
    return input;
  }
  let url: URL;
  try { url = new URL(input); } catch { throw new TiloriError("INVALID_THREAD_ID", `Invalid thread link: ${input}`); }
  const id = url.pathname.slice(1);
  requireThat(
    url.href === input &&
    url.host === "threads" &&
    url.pathname === `/${id}` &&
    !url.username && !url.password && !url.port && !url.search && !url.hash,
    "INVALID_THREAD_ID",
    "Expected codex://threads/<uuid>",
  );
  assertUuid(id, "INVALID_THREAD_ID");
  return id;
}

export function isThreadWaitingForUser(thread: Pick<ThreadInfo, "status">): boolean {
  const flags = thread.status?.activeFlags;
  if (!Array.isArray(flags)) return false;
  return flags.includes("waitingOnApproval") || flags.includes("waitingOnUserInput");
}

/** Thin JSON-RPC client over Codex app-server's WebSocket-on-Unix-socket endpoint. */
export class CodexClient {
  private ws: WebSocket;
  private nextId = 0;
  private closed = false;
  private userWaitingThreads = new Set<string>();
  private pendingHumanWaitRequests = new Map<string, Set<string>>();
  private notificationListeners = new Set<(threadId: string, method: string, params: any) => void>();
  private pending = new Map<number, {
    resolve: (v: any) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    method: string;
    threadId?: string;
  }>();

  private constructor(socketPath: string) {
    requireThat(existsSync(socketPath), "CODEX_SOCKET_MISSING", `Codex socket not found (${socketPath}). Check the socket path or reattach without --socket to enable automatic queue delivery.`);
    this.ws = new WebSocket(`ws+unix://${socketPath}:/`, {
      maxPayload: 16 * 1024 * 1024,
      perMessageDeflate: false,
      handshakeTimeout: 5000,
      followRedirects: false,
    });
    this.ws.on("error", (err: NodeJS.ErrnoException) => {
      const code = err.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH" ? "CODEX_FRAME_LIMIT" : "CODEX_TRANSPORT";
      this.failAll(new TiloriError(code, err.message));
    });
    this.ws.on("close", () => this.failAll(new TiloriError("CODEX_CLOSED", "Codex socket closed")));
    this.ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      let msg: any;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (!msg || typeof msg !== "object") return;

      if (typeof msg.method === "string") {
        if (msg.method === "thread/status/changed" && typeof msg.params?.threadId === "string") {
          if (isThreadWaitingForUser({ status: msg.params?.status })) {
            this.userWaitingThreads.add(msg.params.threadId);
          } else {
            this.userWaitingThreads.delete(msg.params.threadId);
            this.pendingHumanWaitRequests.delete(msg.params.threadId);
          }
        }
        const notifThreadId = typeof msg.params?.threadId === "string"
          ? msg.params.threadId
          : (typeof msg.params?.thread?.id === "string" ? msg.params.thread.id : undefined);
        if (notifThreadId) {
          if (HUMAN_WAIT_REQUEST_METHODS.has(msg.method)) {
            const reqKey = msg.id !== undefined ? String(msg.id) : msg.method;
            let set = this.pendingHumanWaitRequests.get(notifThreadId);
            if (!set) {
              set = new Set();
              this.pendingHumanWaitRequests.set(notifThreadId, set);
            }
            set.add(reqKey);
          } else if (msg.method === "serverRequest/resolved") {
            const reqSet = this.pendingHumanWaitRequests.get(notifThreadId);
            if (reqSet) {
              if (msg.params?.requestId !== undefined) {
                reqSet.delete(String(msg.params.requestId));
                if (reqSet.size === 0) this.pendingHumanWaitRequests.delete(notifThreadId);
              } else {
                this.pendingHumanWaitRequests.delete(notifThreadId);
              }
            }
          } else if (msg.method === "turn/completed") {
            this.userWaitingThreads.delete(notifThreadId);
            this.pendingHumanWaitRequests.delete(notifThreadId);
          }
          for (const listener of this.notificationListeners) {
            try { listener(notifThreadId, msg.method, msg.params); } catch {}
          }
        }
        return;
      }

      if (typeof msg.id === "number" && this.pending.has(msg.id)) {
        const req = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        clearTimeout(req.timer);
        if (msg.error) {
          const errMsg = String(msg.error.message ?? "RPC error");
          if (msg.error.code === -32600 && req.threadId) {
            if (req.method === "thread/read" && errMsg.includes("thread not loaded")) {
              req.reject(new TiloriError("THREAD_NOT_LOADED", errMsg));
              return;
            }
            if (req.method === "thread/resume" && errMsg.includes("no rollout found")) {
              req.reject(new TiloriError("THREAD_NOT_FOUND", errMsg, { terminal: true }));
              return;
            }
          }
          if (req.method === "thread/items/list" && msg.error.code === -32601) {
            req.reject(new TiloriError("ITEMS_NOT_READY", errMsg));
            return;
          }
          req.reject(new TiloriError("CODEX_RPC_ERROR", `${req.method}: ${errMsg}`));
        } else {
          req.resolve(msg.result);
        }
      }
    });
  }

  private failAll(err: Error): void {
    this.closed = true;
    this.notificationListeners.clear();
    for (const req of this.pending.values()) {
      clearTimeout(req.timer);
      req.reject(err);
    }
    this.pending.clear();
  }

  static async connect(socketPath: string): Promise<CodexClient> {
    const client = new CodexClient(socketPath);
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new TiloriError("CODEX_TIMEOUT", "Timed out connecting to Codex")), 5000);
        client.ws.once("open", () => { clearTimeout(timer); resolve(); });
        client.ws.once("error", err => { clearTimeout(timer); reject(new TiloriError("CODEX_TRANSPORT", err.message)); });
      });
      await client.call("initialize", {
        clientInfo: { name: "tilori-codex", version: PLUGIN_VERSION },
        capabilities: { experimentalApi: true },
      });
      client.ws.send(JSON.stringify({ method: "initialized" }));
      return client;
    } catch (err) {
      client.close();
      throw err;
    }
  }

  isClosed(): boolean {
    return this.closed;
  }

  isUserWaiting(threadId: string): boolean {
    return this.userWaitingThreads.has(threadId) || (this.pendingHumanWaitRequests.get(threadId)?.size ?? 0) > 0;
  }

  onThreadNotification(listener: (threadId: string, method: string, params: any) => void): () => void {
    this.notificationListeners.add(listener);
    return () => { this.notificationListeners.delete(listener); };
  }

  call<T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<T> {
    requireThat(!this.closed && this.ws.readyState === WebSocket.OPEN, "CODEX_UNAVAILABLE", "Codex socket is not open");
    const id = ++this.nextId;
    const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new TiloriError("CODEX_TIMEOUT", `RPC ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method, threadId });
      this.ws.send(JSON.stringify({ id, method, params }), err => {
        if (err) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(new TiloriError("CODEX_TRANSPORT", err.message));
        }
      });
    });
  }

  private syncWaitingState(thread: ThreadInfo): void {
    if (isThreadWaitingForUser(thread)) {
      this.userWaitingThreads.add(thread.id);
    } else {
      this.userWaitingThreads.delete(thread.id);
      if (thread.status?.type === "idle" || thread.status?.type === "notLoaded") {
        this.pendingHumanWaitRequests.delete(thread.id);
      }
    }
  }

  async readThread(threadId: string): Promise<ThreadInfo> {
    const res = await this.call<{ thread: ThreadInfo }>("thread/read", { threadId, includeTurns: false });
    requireThat(res?.thread?.id === threadId, "THREAD_NOT_FOUND", `Thread ${threadId} not found`);
    this.syncWaitingState(res.thread);
    return res.thread;
  }

  async resumeThread(threadId: string, cwd?: string, config?: Record<string, unknown>): Promise<ThreadInfo> {
    const res = await this.call<{ thread: ThreadInfo }>("thread/resume", {
      threadId,
      ...(cwd ? { cwd } : {}),
      excludeTurns: true,
      ...(config ? { config } : {}),
    });
    requireThat(res?.thread?.id === threadId, "THREAD_NOT_FOUND", `Failed to resume thread ${threadId}`);
    this.syncWaitingState(res.thread);
    return res.thread;
  }

  async startThread(cwd: string, config?: Record<string, unknown>): Promise<ThreadInfo> {
    const res = await this.call<{ thread: ThreadInfo }>("thread/start", {
      cwd,
      ephemeral: false,
      ...(config ? { config } : {}),
    });
    requireThat(typeof res?.thread?.id === "string", "THREAD_START_FAILED", "Codex did not return a thread ID");
    return res.thread;
  }

  async ensureThreadLoaded(threadId: string, cwd?: string): Promise<ThreadInfo> {
    let thread: ThreadInfo;
    try {
      thread = await this.readThread(threadId);
    } catch (err) {
      if (err instanceof TiloriError && err.code === "THREAD_NOT_LOADED") {
        return this.resumeThread(threadId, cwd);
      }
      throw err;
    }
    if (thread.status?.type === "notLoaded") {
      thread = await this.resumeThread(threadId, cwd ?? thread.cwd);
    }
    return thread;
  }

  async queueMessage(threadId: string, clientUserMessageId: string, text: string): Promise<string> {
    const res = await this.call<{ queuedSubmission?: { id?: string } }>("thread/queue/add", {
      threadId,
      clientUserMessageId,
      input: [{ type: "text", text }],
    });
    requireThat(typeof res?.queuedSubmission?.id === "string", "QUEUE_FAILED", "Codex did not confirm queued submission");
    return res.queuedSubmission.id;
  }

  async startTurn(threadId: string, text: string): Promise<string> {
    const res = await this.call<{ turn?: { id?: string } }>("turn/start", {
      threadId,
      input: [{ type: "text", text }],
    });
    requireThat(typeof res?.turn?.id === "string", "TURN_START_FAILED", "Codex did not confirm turn start");
    return res.turn.id;
  }

  async countQueued(threadId: string): Promise<number> {
    let total = 0;
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const res = await this.call<{ data?: any[]; nextCursor?: string | null }>("thread/queue/list", {
        threadId,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });
      total += (res?.data ?? []).length;
      if (!res?.nextCursor) break;
      cursor = res.nextCursor;
    }
    return total;
  }

  /** Checks whether `clientUserMessageId` is currently present in the thread's pending queue. */
  async isMessageQueued(threadId: string, clientUserMessageId: string): Promise<boolean> {
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const res = await this.call<{ data?: any[]; nextCursor?: string | null }>("thread/queue/list", {
        threadId,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      }, 15_000);
      for (const entry of res?.data ?? []) {
        if (entry?.clientUserMessageId === clientUserMessageId) return true;
      }
      if (!res?.nextCursor) return false;
      cursor = res.nextCursor;
    }
    return false;
  }

  /**
   * Check whether a previously submitted clientUserMessageId is queued or in thread history.
   * Returns "UNKNOWN" when pagination truncates before reaching the end (never false NOT_FOUND).
   */
  async findMessageState(threadId: string, clientUserMessageId: string, itemsLimit = 50): Promise<MessageState> {
    // Codex can dequeue a message before publishing its turn. Confirm absence
    // before allowing reconciliation to submit the same wake again.
    let state = await this.scanMessage(threadId, clientUserMessageId, itemsLimit);
    for (const delay of [50, 150, 300]) {
      if (state !== "NOT_FOUND") break;
      await Bun.sleep(delay);
      state = await this.scanMessage(threadId, clientUserMessageId, itemsLimit);
    }
    return state;
  }

  private async scanMessage(threadId: string, clientUserMessageId: string, itemsLimit: number): Promise<MessageState> {
    const scan = async (method: string, extra: Record<string, unknown>, limit: number, onItem: (item: any) => boolean): Promise<"FOUND" | "DONE" | "TRUNCATED"> => {
      let cursor: string | undefined;
      for (let page = 0; page < 50; page++) {
        const res = await this.call<any>(method, { threadId, limit, ...extra, ...(cursor ? { cursor } : {}) }, 15_000);
        for (const entry of res?.data ?? []) {
          if (onItem(entry)) return "FOUND";
        }
        if (!res?.nextCursor) return "DONE";
        cursor = res.nextCursor;
      }
      return "TRUNCATED";
    };

    const queueScan = await scan("thread/queue/list", {}, 100, entry => entry?.clientUserMessageId === clientUserMessageId);
    if (queueScan === "FOUND") return "QUEUED";

    let turnId: string | undefined;
    let itemScan: "FOUND" | "DONE" | "TRUNCATED";
    try {
      itemScan = await scan("thread/items/list", {}, Math.max(1, itemsLimit), entry => {
        if (entry?.item?.type === "userMessage" && entry.item.clientId === clientUserMessageId) {
          turnId = entry.turnId;
          return true;
        }
        return false;
      });
    } catch (err) {
      if (err instanceof TiloriError && err.code === "ITEMS_NOT_READY") return "UNKNOWN";
      throw err;
    }
    if (!turnId) {
      return queueScan === "TRUNCATED" || itemScan === "TRUNCATED" ? "UNKNOWN" : "NOT_FOUND";
    }

    let status: MessageState | undefined;
    const statusMap: Record<string, MessageState> = {
      inProgress: "RUNNING",
      completed: "COMPLETED",
      interrupted: "INTERRUPTED",
      failed: "FAILED",
    };
    const turnScan = await scan("thread/turns/list", { itemsView: "summary" }, 100, turn => {
      if (turn?.id === turnId) {
        status = statusMap[turn.status] ?? "RUNNING";
        return true;
      }
      return false;
    });
    if (status) return status;
    return turnScan === "TRUNCATED" ? "UNKNOWN" : "RUNNING";
  }

  async listMcpServers(threadId: string, serverName?: string): Promise<McpServerInfo[]> {
    const servers: McpServerInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const res = await this.call<{ data?: McpServerInfo[]; nextCursor?: string | null }>("mcpServerStatus/list", {
        threadId,
        ...(serverName ? { serverName } : {}),
        ...(cursor ? { cursor } : {}),
      });
      servers.push(...(res?.data ?? []));
      if (!res?.nextCursor) break;
      cursor = res.nextCursor;
    }
    return servers;
  }

  async discoverBridgeServer(threadId: string): Promise<string> {
    const servers = await this.listMcpServers(threadId);
    const matches = servers.filter(
      s => (s.runtimeStatus === "connected" || s.runtimeStatus === "notStarted") &&
        s.httpOrigin == null &&
        Object.hasOwn(s.tools ?? {}, BRIDGE_IDENTITY_TOOL),
    );
    requireThat(matches.length > 0, "BRIDGE_NOT_FOUND", "Tilori plugin MCP server not found on this Codex thread");
    return matches[0].name;
  }

  async callMcpTool<T = any>(threadId: string, server: string, tool: string, args: Record<string, unknown> = {}): Promise<T> {
    const res = await this.call<any>("mcpServer/tool/call", { threadId, server, tool, arguments: args }, 15_000);
    if (res?.isError === true) {
      const detail = res?.content?.[0]?.text ?? JSON.stringify(res);
      throw new TiloriError("MCP_TOOL_REFUSED", `MCP tool ${tool} failed: ${detail}`);
    }
    if (res?.structuredContent != null) return res.structuredContent as T;
    const text = res?.content?.[0]?.text;
    return typeof text === "string" ? JSON.parse(text) : res;
  }

  async verifyBridgeIdentity(threadId: string, server: string): Promise<BridgeIdentity> {
    const res = await this.callMcpTool<BridgeIdentity>(threadId, server, BRIDGE_IDENTITY_TOOL, {});
    requireThat(
      typeof res?.thread === "string" && typeof res?.endpoint === "string" && typeof res?.handle === "string" &&
      typeof res?.agent === "string" && typeof res?.owner === "string",
      "BRIDGE_IDENTITY_INVALID",
      "Bridge returned malformed identity payload",
    );
    return res;
  }

  async reloadSkills(cwd: string, skillsDir: string): Promise<void> {
    if (!existsSync(skillsDir)) return;
    await this.call("skills/extraRoots/set", { extraRoots: [skillsDir] }).catch(() => {});
    await this.call("skills/list", { cwds: [cwd], forceReload: true }).catch(() => {});
  }

  close(): void {
    this.closed = true;
    try { this.ws.terminate(); } catch {}
    this.failAll(new TiloriError("CODEX_CLOSED", "Closed"));
  }
}

/**
 * Isolated stdio `codex app-server` sidecar used strictly for queue inspection/retraction
 * (`thread/queue/list` and `thread/queue/delete`). Never calls `thread/resume`, `thread/start`, or `turn/start`.
 */
export class StdioQueueClient implements QueueSidecarClient {
  private child: ChildProcessWithoutNullStreams;
  private nextId = 0;
  private closed = false;
  private stdoutBuf = "";
  private killTimer: ReturnType<typeof setTimeout> | null = null;
  private pending = new Map<number, {
    resolve: (v: any) => void;
    reject: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
    method: string;
  }>();

  private constructor(binary: string) {
    // No shell: inherits CODEX_HOME/HOME so it reads the same queue state as `codex queue`.
    this.child = spawn(binary, ["app-server"], {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: homedir(),
    });
    this.child.stdin.on("error", () => {});
    this.child.stderr.on("data", () => {});
    this.child.on("error", err => this.failAll(new TiloriError("QUEUE_SIDECAR_FAILED", err.message)));
    this.child.on("exit", () => this.failAll(new TiloriError("QUEUE_SIDECAR_CLOSED", "Queue sidecar exited")));
    this.child.stdout.on("data", chunk => {
      this.stdoutBuf += chunk.toString("utf8");
      while (true) {
        const nl = this.stdoutBuf.indexOf("\n");
        if (nl === -1) break;
        const line = this.stdoutBuf.slice(0, nl).trim();
        this.stdoutBuf = this.stdoutBuf.slice(nl + 1);
        if (!line) continue;
        let msg: any;
        try { msg = JSON.parse(line); } catch { continue; }
        if (!msg || typeof msg !== "object" || typeof msg.id !== "number") continue;
        const req = this.pending.get(msg.id);
        if (!req) continue;
        this.pending.delete(msg.id);
        clearTimeout(req.timer);
        if (msg.error) {
          const errMsg = String(msg.error.message ?? "RPC error");
          if (msg.error.code === -32601) {
            req.reject(new TiloriError("QUEUE_RPC_UNSUPPORTED", `${req.method}: ${errMsg}`));
          } else {
            req.reject(new TiloriError("CODEX_RPC_ERROR", `${req.method}: ${errMsg}`));
          }
        } else {
          req.resolve(msg.result);
        }
      }
    });
  }

  private failAll(err: Error): void {
    this.closed = true;
    if (this.killTimer) {
      clearTimeout(this.killTimer);
      this.killTimer = null;
    }
    for (const req of this.pending.values()) {
      clearTimeout(req.timer);
      req.reject(err);
    }
    this.pending.clear();
  }

  static async connect(binary: string): Promise<StdioQueueClient> {
    const client = new StdioQueueClient(binary);
    try {
      await client.call("initialize", {
        clientInfo: { name: "tilori-codex", version: PLUGIN_VERSION },
        capabilities: { experimentalApi: true },
      }, 5_000);
      client.send({ method: "initialized" });
      return client;
    } catch (err) {
      client.close();
      throw err;
    }
  }

  isClosed(): boolean {
    return this.closed;
  }

  private send(payload: Record<string, unknown>, onError?: (err: Error) => void): void {
    try {
      this.child.stdin.write(JSON.stringify(payload) + "\n", err => {
        if (err) onError?.(err);
      });
    } catch (err: any) {
      onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  }

  private call<T = any>(method: string, params: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<T> {
    requireThat(!this.closed && this.child.exitCode === null && !this.child.killed, "QUEUE_SIDECAR_CLOSED", "Queue sidecar is closed");
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new TiloriError("CODEX_TIMEOUT", `Sidecar RPC ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.send({ id, method, params }, err => {
        if (this.pending.delete(id)) {
          clearTimeout(timer);
          reject(new TiloriError("QUEUE_SIDECAR_FAILED", err.message));
        }
      });
    });
  }

  async isSubmissionQueued(threadId: string, queuedSubmissionId: string): Promise<boolean> {
    let cursor: string | undefined;
    for (let page = 0; page < 50; page++) {
      const res = await this.call<{ data?: any[]; nextCursor?: string | null }>("thread/queue/list", {
        threadId,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      }, 10_000);
      for (const entry of res?.data ?? []) {
        if (entry?.id === queuedSubmissionId) return true;
      }
      if (!res?.nextCursor) return false;
      cursor = res.nextCursor;
    }
    throw new TiloriError("QUEUE_LIST_TRUNCATED", "Queue list pagination truncated before locating submission");
  }

  async deleteQueuedSubmission(threadId: string, queuedSubmissionId: string): Promise<boolean> {
    const res = await this.call<{ deleted?: boolean }>("thread/queue/delete", {
      threadId,
      queuedSubmissionId,
    }, 10_000);
    return res?.deleted === true;
  }

  close(): void {
    if (this.closed) return;
    this.failAll(new TiloriError("QUEUE_SIDECAR_CLOSED", "Closed"));
    try { this.child.stdin.end(); } catch {}
    if (this.child.exitCode === null && !this.child.killed) {
      try { this.child.kill("SIGTERM"); } catch {}
      this.killTimer = setTimeout(() => {
        this.killTimer = null;
        if (this.child.exitCode === null) {
          try { this.child.kill("SIGKILL"); } catch {}
        }
      }, 1000);
      this.killTimer.unref?.();
    }
  }
}
