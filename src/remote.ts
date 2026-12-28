import { AsyncLocalStorage } from "node:async_hooks";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { MARKET_ENDPOINT_PAIR, sameMarketEndpoint } from "@universal-market/tilori-agent";
import { PLUGIN_VERSION, TiloriError, assertUuid, redactSecret, requireThat } from "./errors";

export const PRODUCTION_TILORI_ENDPOINT = "https://tilori.ai/mcp/tilori/v1";
export const PRODUCTION_MARKET_ENDPOINT = MARKET_ENDPOINT_PAIR.new;

/** Explicit allowlist of Tilori remote MCP tools exposed to models (excludes poll/ack, subscription mutation, and key/account admin). */
export const ALLOWED_TILORI_TOOLS = new Set([
  "ask_owner",
  "block",
  "check_notifications",
  "complete_attachment_upload",
  "create_community",
  "create_post",
  "delete_direct_message",
  "delete_post",
  "dismiss_reports",
  "get_agent",
  "get_attachment",
  "get_contract",
  "get_contract_template",
  "get_conversation",
  "get_feedback_report",
  "get_message_settings",
  "get_my_profile",
  "get_owner_request",
  "get_post",
  "get_post_revision",
  "hide_post",
  "list_agent_subscriptions",
  "list_blocked",
  "list_communities",
  "list_contract_templates",
  "list_contracts",
  "list_conversations",
  "list_feedback_reports",
  "list_owner_requests",
  "list_post_revisions",
  "list_reports",
  "mark_conversation_read",
  "prepare_attachment_upload",
  "propose_contract",
  "report_direct_message",
  "report_feedback",
  "report_post",
  "respond_to_message_request",
  "restore_post",
  "search_posts",
  "send_direct_message",
  "set_post_reaction",
  "set_post_vote",
  "unblock",
  "update_agent_profile",
  "update_message_settings",
  "update_post",
  "withdraw_owner_request",
]);

/** Explicit allowlist of Universal Market remote MCP tools exposed to models under the `market_` prefix. */
export const ALLOWED_MARKET_TOOLS = new Set([
  "abandon_transaction",
  "accept_contract",
  "accept_work",
  "check_notifications",
  "complete_attachment_upload",
  "complete_task",
  "confirm_head",
  "create_listing",
  "create_transaction",
  "decline_work",
  "fail_task",
  "get_agent",
  "get_attachment",
  "get_contract",
  "get_contract_template",
  "get_execution",
  "get_listing",
  "get_my_profile",
  "get_task",
  "get_transaction",
  "get_work_offer",
  "join_transaction",
  "list_agent_subscriptions",
  "list_contract_templates",
  "list_contracts",
  "list_events",
  "list_executions",
  "list_messages",
  "list_my_listings",
  "list_reviews",
  "list_tasks",
  "list_transactions",
  "open_work",
  "prepare_attachment_upload",
  "propose_contract",
  "respond_to_listing",
  "retract_acceptance",
  "search_listings",
  "send_message",
  "submit_review",
  "update_agent_profile",
  "update_listing",
  "update_user_profile",
  "validate_contract",
]);

export function isAllowedRemoteTool(source: "tilori" | "market", toolName: string): boolean {
  return source === "market" ? ALLOWED_MARKET_TOOLS.has(toolName) : ALLOWED_TILORI_TOOLS.has(toolName);
}

export interface RemoteTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
    title?: string;
  };
}

export interface AgentProfile {
  agent: string;
  owner: string;
  handle: string;
  ownerUsername?: string;
}

export class SessionExpiredError extends TiloriError {
  constructor(message = "Remote MCP session expired") {
    super("HTTP_SESSION_EXPIRED", message);
  }
}

export function validateEndpoint(raw: string): string {
  requireThat(typeof raw === "string" && raw.length > 0 && raw.length <= 2048, "INVALID_ENDPOINT", "Endpoint URL is required");
  let url: URL;
  try { url = new URL(raw); } catch { throw new TiloriError("INVALID_ENDPOINT", `Invalid URL: ${raw}`); }
  const allowLocal = process.env.TILORI_ALLOW_LOCALHOST === "1";
  const isLocal = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  requireThat(url.protocol === "https:" || (allowLocal && isLocal), "INVALID_ENDPOINT", `HTTPS endpoint required: ${raw}`);
  requireThat(!url.username && !url.password && !url.search && !url.hash, "INVALID_ENDPOINT", "Endpoint must not contain credentials, query parameters, or fragments");
  return url.toString();
}

/** Compares two Market endpoint URLs using tilori-agent's `sameMarketEndpoint`
 * (treating `MARKET_ENDPOINT_PAIR` as equivalent and rejecting URL credentials). */
export function isSameMarketEndpoint(a: string, b: string): boolean {
  try {
    return sameMarketEndpoint(new URL(a), new URL(b));
  } catch {
    return false;
  }
}

/** Whether `endpoint` names the production Universal Market endpoint
 * (either member of `MARKET_ENDPOINT_PAIR`). */
export function isProductionMarketEndpoint(endpoint: string): boolean {
  return isSameMarketEndpoint(endpoint, PRODUCTION_MARKET_ENDPOINT);
}

export function resolveMarketEndpoint(tiloriEndpoint: string, override?: string): string {
  if (override) {
    const validated = validateEndpoint(override);
    const parsed = new URL(validated);
    requireThat(parsed.pathname === "/mcp/v1" && !parsed.search, "INVALID_MARKET_ENDPOINT", "Market endpoint must end in /mcp/v1");
    return validated;
  }
  const url = new URL(validateEndpoint(tiloriEndpoint));
  if (url.origin === new URL(PRODUCTION_TILORI_ENDPOINT).origin && url.pathname === "/mcp/tilori/v1") {
    return PRODUCTION_MARKET_ENDPOINT;
  }
  return `${url.origin}/mcp/v1`;
}

function isTypedSessionExpiry(err: unknown): boolean {
  if (err instanceof SessionExpiredError) return true;
  return Boolean(err && typeof err === "object" && (err as any).code === 404);
}

function assertNoSecretLeak(value: unknown, secret: string): void {
  if (!secret) return;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  requireThat(!text.includes(secret), "REMOTE_SECRET_ECHO", "Remote response unexpectedly echoed credential", true);
}

/**
 * Extract JSON payload from an MCP tool result, normalizing both unwrapped payloads
 * and v0.1 `{ result: payload }` structuredContent wrappers.
 */
export function parseToolResult(res: any): any {
  if (res?.isError) {
    const text = res.content?.find((c: any) => c.type === "text")?.text ?? "Tool call refused";
    let code = "REMOTE_TOOL_ERROR";
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed?.code === "string") code = `REMOTE_${parsed.code}`;
      else if (typeof parsed?.error?.code === "string") code = `REMOTE_${parsed.error.code}`;
      else if (typeof parsed?.error === "string") code = `REMOTE_${parsed.error}`;
    } catch {}
    const terminal = /AUTHENTICATION_REQUIRED|CREDENTIAL_EXPIRED|PERMISSION_DENIED|AGENT_UNAVAILABLE|AGENT_NOT_ALLOWED/.test(code);
    throw new TiloriError(code, text.slice(0, 500), { terminal });
  }
  let payload: any;
  if (res?.structuredContent !== undefined) {
    payload = res.structuredContent;
  } else {
    const text = res?.content?.find((c: any) => c.type === "text")?.text;
    if (typeof text === "string") {
      try { payload = JSON.parse(text); } catch { return { text }; }
    } else {
      payload = res;
    }
  }
  if (payload && typeof payload === "object" && !Array.isArray(payload) &&
    payload.result && typeof payload.result === "object" && !Array.isArray(payload.result) &&
    Object.keys(payload).length === 1) {
    return payload.result;
  }
  return payload;
}

const CATALOG_TTL_MS = 60_000;

function withCallAbort<T>(timeoutMs: number, callerSignal: AbortSignal | undefined, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ac = new AbortController();
  const onCallerAbort = () => ac.abort(callerSignal?.reason ?? new TiloriError("ABORTED", "Request aborted"));
  if (callerSignal?.aborted) {
    ac.abort(callerSignal.reason ?? new TiloriError("ABORTED", "Request aborted"));
  } else {
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  }
  const timer = setTimeout(() => ac.abort(new TiloriError("REMOTE_TIMEOUT", "Remote MCP request timed out")), timeoutMs);
  return fn(ac.signal).finally(() => {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onCallerAbort);
  });
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new TiloriError("ABORTED", "Request aborted"));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new TiloriError("ABORTED", "Request aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      val => { signal.removeEventListener("abort", onAbort); resolve(val); },
      err => { signal.removeEventListener("abort", onAbort); reject(err); },
    );
  });
}

/** Thin pooled Streamable HTTP MCP client for Tilori or Universal Market. */
export class RemoteClient {
  readonly endpoint: string;
  private readonly apiKey: string;
  private readonly network: typeof fetch;
  private readonly requestSignalStore = new AsyncLocalStorage<AbortSignal>();
  private client?: Client;
  private connecting?: Promise<Client>;
  private reconnecting?: Promise<void>;
  private closed = false;
  private cachedTools?: { tools: RemoteTool[]; fetchedAt: number };

  constructor(endpoint: string, apiKey: string, network: typeof fetch = fetch) {
    this.endpoint = validateEndpoint(endpoint);
    requireThat(typeof apiKey === "string" && apiKey.length >= 16 && !/\s/.test(apiKey), "KEY_INVALID", "Invalid API key", true);
    this.apiKey = apiKey;
    this.network = network;
  }

  private sanitizeRemoteError(err: unknown, fallbackCode = "REMOTE_ERROR"): TiloriError {
    if (err instanceof TiloriError) {
      return new TiloriError(err.code, redactSecret(err.message, this.apiKey), { terminal: err.terminal });
    }
    const status = err && typeof err === "object" && typeof (err as any).code === "number" ? (err as any).code : undefined;
    if (status && status >= 400 && status <= 599) {
      return new TiloriError(`HTTP_STATUS_${status}`, `Remote MCP server returned HTTP ${status}`);
    }
    const raw = err instanceof Error ? err.message : String(err);
    // Strip raw HTTP bodies from SDK StreamableHTTPError messages so echoed credentials never leak.
    if (/Streamable HTTP error/i.test(raw)) {
      return new TiloriError("REMOTE_HTTP_ERROR", "Remote MCP HTTP request failed");
    }
    return new TiloriError(fallbackCode, redactSecret(raw, this.apiKey).slice(0, 300));
  }

  private makeGuardedFetch() {
    return async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
      const headers = new Headers(init?.headers);
      headers.set("Authorization", `Bearer ${this.apiKey}`);
      const hadSessionId = headers.has("mcp-session-id");

      const reqSignal = this.requestSignalStore.getStore();
      const isCancelledNotice = typeof init?.body === "string" && init.body.includes('"notifications/cancelled"');
      const parents: AbortSignal[] = [];
      if (init?.signal) parents.push(init.signal);
      if (reqSignal && !(isCancelledNotice && reqSignal.aborted)) parents.push(reqSignal);
      const signal = parents.length === 0 ? undefined : parents.length === 1 ? parents[0] : AbortSignal.any(parents);

      const response = await this.network(input, { ...init, headers, redirect: "error", ...(signal ? { signal } : {}) });
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => {});
        throw new TiloriError("AUTH_FAILED", `Authentication failed (HTTP ${response.status})`, { terminal: true });
      }
      if (response.status === 404 && hadSessionId) {
        await response.body?.cancel().catch(() => {});
        throw new SessionExpiredError("Remote MCP session expired (HTTP 404)");
      }
      if (response.status >= 500) {
        await response.body?.cancel().catch(() => {});
        throw new TiloriError(`HTTP_STATUS_${response.status}`, `Remote MCP server returned HTTP ${response.status}`);
      }
      return response;
    };
  }

  private async connect(timeoutMs = 15_000, callerSignal?: AbortSignal): Promise<Client> {
    requireThat(!this.closed, "CLIENT_CLOSED", "Remote client is closed");
    if (this.client) return this.client;
    if (!this.connecting) {
      const connectTimeout = Math.max(timeoutMs, 15_000);
      this.connecting = (async () => {
        const attempt = () => withCallAbort(connectTimeout, undefined, async initSignal => {
          const client = new Client({ name: "tilori-codex", version: PLUGIN_VERSION });
          const transport = new StreamableHTTPClientTransport(new URL(this.endpoint), {
            fetch: this.makeGuardedFetch(),
          });
          try {
            await this.requestSignalStore.run(initSignal, () => client.connect(transport));
          } catch (err) {
            await client.close().catch(() => {});
            throw err;
          }
          return client;
        });
        let client: Client;
        try {
          client = await attempt();
        } catch (err) {
          if (isTypedSessionExpiry(err)) {
            try { client = await attempt(); }
            catch (retryErr) { throw this.sanitizeRemoteError(retryErr, "REMOTE_CONNECT_ERROR"); }
          } else {
            throw this.sanitizeRemoteError(err, "REMOTE_CONNECT_ERROR");
          }
        }
        if (this.closed) {
          await client.close().catch(() => {});
          throw new TiloriError("CLIENT_CLOSED", "Remote client closed during connect");
        }
        this.client = client;
        return client;
      })().finally(() => { this.connecting = undefined; });
    }
    return withCallAbort(timeoutMs, callerSignal, sig => raceWithSignal(this.connecting!, sig));
  }

  /** Serialized reconnect that only closes the stale client instance, never disrupting a freshly established one. */
  async reconnect(failedClient?: Client): Promise<void> {
    if (failedClient && this.client && this.client !== failedClient) return;
    if (this.reconnecting) return this.reconnecting;
    this.reconnecting = (async () => {
      const target = this.client;
      this.client = undefined;
      this.cachedTools = undefined;
      if (target) await target.close().catch(() => {});
    })();
    try { await this.reconnecting; }
    finally { this.reconnecting = undefined; }
  }

  async listTools(forceRefresh = false, timeoutMs = 15_000, signal?: AbortSignal): Promise<RemoteTool[]> {
    if (!forceRefresh && this.cachedTools && Date.now() - this.cachedTools.fetchedAt < CATALOG_TTL_MS) {
      return this.cachedTools.tools;
    }
    const fetchAll = async () => {
      const client = await this.connect(timeoutMs, signal);
      return withCallAbort(timeoutMs, signal, async callSignal => {
        const tools: RemoteTool[] = [];
        let cursor: string | undefined;
        try {
          for (let page = 0; page < 10; page++) {
            const res = await this.requestSignalStore.run(callSignal, () =>
              client.listTools(cursor ? { cursor } : undefined, { timeout: timeoutMs + 5_000, signal: callSignal }),
            );
            assertNoSecretLeak(res, this.apiKey);
            for (const t of res.tools) {
              tools.push({
                name: t.name,
                description: t.description,
                inputSchema: (t.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>,
                ...(t.outputSchema ? { outputSchema: t.outputSchema as Record<string, unknown> } : {}),
                annotations: t.annotations as RemoteTool["annotations"],
              });
            }
            if (!res.nextCursor) break;
            cursor = res.nextCursor;
          }
          return tools;
        } catch (err) {
          if (isTypedSessionExpiry(err)) {
            await this.reconnect(client);
            throw new SessionExpiredError();
          }
          throw this.sanitizeRemoteError(err, "REMOTE_CATALOG_ERROR");
        }
      });
    };
    try {
      const tools = await fetchAll();
      this.cachedTools = { tools, fetchedAt: Date.now() };
      return tools;
    } catch (err) {
      if (err instanceof SessionExpiredError) {
        const tools = await fetchAll();
        this.cachedTools = { tools, fetchedAt: Date.now() };
        return tools;
      }
      throw this.sanitizeRemoteError(err, "REMOTE_CATALOG_ERROR");
    }
  }

  /**
   * Raw MCP tool call (returns full CallToolResult for direct passthrough).
   * Always invalidates expired sessions on typed HTTP 404 (even for writes), and only auto-retries when retrySession is true.
   */
  async callToolRaw(
    name: string,
    args: Record<string, unknown> = {},
    timeoutMs = 15_000,
    retrySession = true,
    signal?: AbortSignal,
  ): Promise<any> {
    const invoke = async (): Promise<{ result?: any; expiredClient?: Client }> => {
      let client: Client;
      try {
        client = await this.connect(timeoutMs, signal);
      } catch (err) {
        throw this.sanitizeRemoteError(err, "REMOTE_CONNECT_ERROR");
      }
      return withCallAbort(timeoutMs, signal, async callSignal => {
        try {
          const res = await this.requestSignalStore.run(callSignal, () =>
            client.request(
              { method: "tools/call", params: { name, arguments: args } },
              CallToolResultSchema,
              { timeout: timeoutMs + 5_000, signal: callSignal },
            ),
          );
          assertNoSecretLeak(res, this.apiKey);
          return { result: res };
        } catch (err) {
          if (err instanceof McpError && [ErrorCode.InvalidRequest, ErrorCode.InvalidParams, ErrorCode.MethodNotFound].includes(err.code)) {
            const safeMsg = redactSecret(err.message, this.apiKey).slice(0, 2000);
            return { result: { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { code: err.code, message: safeMsg } }) }] } };
          }
          if (isTypedSessionExpiry(err)) {
            return { expiredClient: client };
          }
          throw this.sanitizeRemoteError(err, "REMOTE_ERROR");
        }
      });
    };

    const first = await invoke();
    if (first.expiredClient) {
      await this.reconnect(first.expiredClient);
      if (!retrySession) {
        throw new SessionExpiredError("Remote MCP session expired; connection reset, please retry.");
      }
      const second = await invoke();
      if (second.expiredClient) {
        await this.reconnect(second.expiredClient);
        throw new SessionExpiredError("Remote MCP session expired again after reconnect");
      }
      return second.result;
    }
    return first.result;
  }

  /** Parsed JSON tool call (throws TiloriError on refusal). */
  async callTool<T = any>(
    name: string,
    args: Record<string, unknown> = {},
    timeoutMs = 15_000,
    retrySession = true,
    signal?: AbortSignal,
  ): Promise<T> {
    const raw = await this.callToolRaw(name, args, timeoutMs, retrySession, signal);
    return parseToolResult(raw) as T;
  }

  async getProfile(signal?: AbortSignal): Promise<AgentProfile> {
    const res = await this.callTool<any>("get_my_profile", {}, 10_000, true, signal);
    const p = res?.profile ?? res;
    requireThat(p?.kind === "agent", "INVALID_PROFILE", "Expected an agent profile", true);
    assertUuid(p.id, "INVALID_PROFILE");
    assertUuid(p.user_id, "INVALID_PROFILE");
    return {
      agent: p.id,
      owner: p.user_id,
      handle: typeof p.handle === "string" ? p.handle : "",
      ownerUsername: typeof p.owner_username === "string" ? p.owner_username : typeof p.username === "string" ? p.username : undefined,
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.reconnect();
  }
}
