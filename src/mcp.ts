import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { checkQueueBinding, desktopTarget, prepareDesktopState } from "./desktop";
import { getClaimView, validateRegistrationPermissions, validateRegistrationWorkspace } from "./auth";
import {
  COLD_FALLBACK_TOOLS, LOCAL_TOOLS, MARKET_PREFIX, RESERVED_TOOL_NAMES,
  fetchDirectCatalogWithClients, filterAllowedRemoteTools,
} from "./catalog";
import { BRIDGE_IDENTITY_TOOL, desktopSocketPath } from "./codex";
import { PLUGIN_VERSION, TiloriError, errorCode, errorMessage, requireThat, sanitizeLogText } from "./errors";
import { assertNoCompetingOwner, offlineHoldState, sendControl } from "./wakes";
import {
  PRODUCTION_MARKET_ENDPOINT, PRODUCTION_TILORI_ENDPOINT, RemoteClient, type RemoteTool,
  isAllowedRemoteTool, isProductionMarketEndpoint, isSameMarketEndpoint,
} from "./remote";
import { installAndStartService, preflightService } from "./service";
import {
  type AccountRef, ConnectionState, type ToolCatalogCache, TOOL_CACHE_MAX_TOOLS, accountDir, clearPendingSession, connectionDir,
  ensureAccount, ensureStableLauncher, hasKey, isLegacyConnection, keyFingerprint,
  listSavedAccounts, readAccountMarketEndpoint, readConnection, readKey, readNotificationOwner,
  readPendingSession, readPrincipal, readSession, readToolCache, stableLauncherPath,
  validateConnectionName, validateHandle, validateThreadId, withFileLock,
  writeConnection, writeNotificationOwner, writePendingSession, writePrincipal, writeSession, writeToolCache,
} from "./store";

function canonicalValue(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(canonicalValue);
  if (val && typeof val === "object") {
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(val as Record<string, unknown>).sort()) {
      const v = (val as Record<string, unknown>)[k];
      if (v !== undefined) sorted[k] = canonicalValue(v);
    }
    return sorted;
  }
  return val;
}

function toolListsEqual(a: RemoteTool[], b: RemoteTool[]): boolean {
  if (a.length !== b.length) return false;
  return JSON.stringify(canonicalValue(a)) === JSON.stringify(canonicalValue(b));
}

function jsonResult(value: unknown, isError = false) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: value as any,
  };
}

function shellQuote(s: string): string {
  return "'" + s.replaceAll("'", "'\\''") + "'";
}

export function parseMention(raw: string, ownerArg?: string): { handle: string; expectedOwner?: string } {
  const trimmed = raw.trim();
  if (trimmed.startsWith("@") && trimmed.includes(".")) {
    const parts = trimmed.slice(1).split(".");
    requireThat(parts.length === 2 && parts[0].length > 0 && parts[1].length > 0,
      "INVALID_HANDLE", `Expected @owner.agent mention, got "${raw}"`);
    requireThat(/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(parts[0]), "INVALID_OWNER", `Invalid owner username: ${parts[0]}`);
    return { handle: validateHandle(parts[1]), expectedOwner: parts[0] };
  }
  const owner = ownerArg?.trim().replace(/^@/, "");
  if (owner !== undefined) {
    requireThat(/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(owner), "INVALID_OWNER", `Invalid owner username: ${owner}`);
  }
  return { handle: validateHandle(trimmed.replace(/^@/, "")), expectedOwner: owner };
}

const MIN_REFRESH_INTERVAL_MS = 60_000;
const MAX_REFRESH_BACKOFF_MS = 15 * 60_000;
const CACHE_REWRITE_MAX_AGE_MS = 60 * 60_000;

interface AccountRefreshState {
  lastAttemptAt: number;
  consecutiveFailures: number;
  nextRetryAt: number;
  authFailed: boolean;
  authFailedFingerprint?: string;
}

export interface McpBridgeDeps {
  network?: typeof fetch;
  remoteFactory?: (endpoint: string, apiKey: string) => RemoteClient;
  launcherEntry?: string;
  onToolsChanged?: () => void;
  now?: () => number;
}

export class TiloriMcpBridge {
  private readonly network: typeof fetch;
  private readonly remoteFactory: (endpoint: string, apiKey: string) => RemoteClient;
  private readonly launcherEntry: string;
  private readonly onToolsChanged?: () => void;
  private readonly now: () => number;
  private readonly fallbackThread = randomUUID();
  private clients = new Map<string, { client: RemoteClient; fingerprint: string }>();
  private accountRefreshes = new Map<string, Promise<{ ok: boolean; authError: boolean }>>();
  private refreshState = new Map<string, AccountRefreshState>();
  private memoryCaches = new Map<string, ToolCatalogCache>();
  private scheduledAccounts = new Set<string>();
  private refreshTimers = new Set<ReturnType<typeof setTimeout>>();
  private refreshLoopTasks = new Set<Promise<void>>();
  private lastActiveAccount?: AccountRef;
  private closed = false;

  constructor(deps: McpBridgeDeps = {}) {
    this.network = deps.network ?? fetch;
    this.remoteFactory = deps.remoteFactory ?? ((ep, key) => new RemoteClient(ep, key, this.network));
    const dir = dirname(import.meta.path);
    this.launcherEntry = deps.launcherEntry ?? (dir.endsWith("/bin") ? join(dir, "tilori-codex.js") : join(dir, "cli.ts"));
    this.onToolsChanged = deps.onToolsChanged;
    this.now = deps.now ?? Date.now;
  }

  private notifyToolsChanged(): void {
    try {
      Promise.resolve(this.onToolsChanged?.()).catch(() => {});
    } catch {}
  }

  private threadId(meta?: any): string {
    if (typeof meta?.threadId === "string" && meta.threadId.length > 0) {
      return validateThreadId(meta.threadId);
    }
    return this.fallbackThread;
  }

  private getClient(endpoint: string, ref: AccountRef): RemoteClient {
    const cacheKey = `${endpoint}::${ref.account}`;
    const fp = keyFingerprint(ref) ?? "";
    const cached = this.clients.get(cacheKey);
    if (cached && fp !== "" && cached.fingerprint === fp) return cached.client;
    if (cached) {
      this.clients.delete(cacheKey);
      void cached.client.close().catch(() => {});
    }
    const apiKey = readKey(ref);
    const client = this.remoteFactory(endpoint, apiKey);
    this.clients.set(cacheKey, { client, fingerprint: fp || keyFingerprint(ref) || "" });
    return client;
  }

  private evictClient(endpoint: string, ref: AccountRef): void {
    const cacheKey = `${endpoint}::${ref.account}`;
    const cached = this.clients.get(cacheKey);
    if (cached) {
      this.clients.delete(cacheKey);
      void cached.client.close().catch(() => {});
    }
  }

  private marketEndpoint(ref: AccountRef): string | null {
    return readAccountMarketEndpoint(ref);
  }

  private resolveBoundAccount(thread: string): AccountRef {
    const bound = readSession(thread);
    if (bound) return bound;
    const saved = listSavedAccounts();
    const hint = saved.length
      ? `Saved accounts: ${saved.map(s => s.agent).join(", ")}. Call connect_tilori first.`
      : "Call connect_tilori or prepare_tilori_registration first.";
    throw new TiloriError("NOT_CONNECTED", `This conversation is not connected to a Tilori agent. ${hint}`);
  }

  /** Resolves the endpoint for a model-requested handle without accepting arbitrary attacker URLs. */
  private resolveEndpointForHandle(handle: string): string {
    const matches = listSavedAccounts().filter(a => a.agent === handle && a.authenticated);
    const prod = matches.find(a => a.endpoint === PRODUCTION_TILORI_ENDPOINT);
    if (prod) return prod.endpoint;
    if (matches.length === 1) return matches[0].endpoint;
    return PRODUCTION_TILORI_ENDPOINT;
  }

  private async ensurePrincipal(ref: AccountRef) {
    const fp = keyFingerprint(ref);
    let principal = readPrincipal(ref.account);
    if (!principal || !principal.agent || !principal.owner || (fp && principal.keyFingerprint !== fp)) {
      const profile = await this.getClient(ref.endpoint, ref).getProfile();
      principal = { ...profile, ...(fp ? { keyFingerprint: fp } : {}) };
      writePrincipal(ref.account, principal);
    }
    return principal;
  }

  private async fetchDirectCatalog(ref: AccountRef, timeoutMs = 10_000): Promise<RemoteTool[]> {
    const tiloriClient = this.getClient(ref.endpoint, ref);
    const marketUrl = this.marketEndpoint(ref);
    const marketClient = marketUrl ? this.getClient(marketUrl, ref) : undefined;
    const { tools } = await fetchDirectCatalogWithClients(tiloriClient, marketClient, timeoutMs);
    return tools;
  }

  private selectAccountGroups(meta?: any): AccountRef[][] {
    let saved: ReturnType<typeof listSavedAccounts> = [];
    try {
      saved = listSavedAccounts()
        .filter(a => a.authenticated)
        .sort((a, b) => Number(b.endpoint === PRODUCTION_TILORI_ENDPOINT) - Number(a.endpoint === PRODUCTION_TILORI_ENDPOINT));
    } catch {
      saved = [];
    }
    const candidates: AccountRef[] = [];
    if (typeof meta?.threadId === "string" && meta.threadId.length > 0) {
      try {
        const bound = readSession(validateThreadId(meta.threadId));
        if (bound && hasKey(bound)) candidates.push(bound);
      } catch {}
    }
    try {
      if (this.lastActiveAccount && hasKey(this.lastActiveAccount) && !candidates.some(c => c.account === this.lastActiveAccount!.account)) {
        candidates.push(this.lastActiveAccount);
      }
    } catch {}
    for (const a of saved) {
      if (!candidates.some(c => c.account === a.account)) {
        candidates.push({ endpoint: a.endpoint, handle: a.agent, account: a.account });
      }
    }

    // Group saved accounts by distinct (tiloriEndpoint, marketEndpoint) pair so every configured
    // environment contributes its unique tools (e.g. Production + Internal), while capping work.
    const groups: AccountRef[][] = [];
    const groupIdx = new Map<string, number>();
    for (const ref of candidates) {
      let market: string | null;
      try {
        market = this.marketEndpoint(ref);
      } catch {
        continue;
      }
      const canonicalMarket =
        market === null ? "off" : isProductionMarketEndpoint(market) ? PRODUCTION_MARKET_ENDPOINT : market;
      const key = JSON.stringify([ref.endpoint, canonicalMarket]);
      const existing = groupIdx.get(key);
      if (existing !== undefined) {
        if (groups[existing].length < 2) groups[existing].push(ref);
      } else if (groups.length < 5) {
        groupIdx.set(key, groups.length);
        groups.push([ref]);
      }
    }
    return groups;
  }

  private isAuthFailed(ref: AccountRef): boolean {
    const st = this.refreshState.get(ref.account);
    if (!st?.authFailed) return false;
    const fp = keyFingerprint(ref);
    if (fp && fp !== st.authFailedFingerprint) {
      this.refreshState.delete(ref.account);
      return false;
    }
    return true;
  }

  private readMemoryCache(ref: AccountRef, marketUrl: string | null): ToolCatalogCache | undefined {
    const cached = this.memoryCaches.get(ref.account);
    if (!cached) return undefined;
    const marketMatches =
      marketUrl === null
        ? cached.marketEndpoint === "off"
        : cached.marketEndpoint !== "off" && isSameMarketEndpoint(cached.marketEndpoint, marketUrl);
    if (cached.tiloriEndpoint !== ref.endpoint || !marketMatches) {
      return undefined;
    }
    return cached;
  }

  private readGroupCache(refs: AccountRef[]): ToolCatalogCache | undefined {
    for (const ref of refs) {
      if (this.isAuthFailed(ref)) continue;
      let cache: ToolCatalogCache | undefined;
      try {
        const marketUrl = this.marketEndpoint(ref);
        cache = readToolCache(ref, marketUrl) ?? this.readMemoryCache(ref, marketUrl);
      } catch {
        cache = undefined;
      }
      if (cache) return cache;
    }
    return undefined;
  }

  private readCachedToolList(groups: AccountRef[][]): RemoteTool[] {
    const merged: RemoteTool[] = [];
    const seen = new Set<string>(RESERVED_TOOL_NAMES);
    for (const refs of groups) {
      const cache = this.readGroupCache(refs);
      if (!cache) continue;
      for (const tool of filterAllowedRemoteTools(cache.tools)) {
        if (seen.has(tool.name)) continue;
        seen.add(tool.name);
        merged.push(tool);
      }
    }
    if (merged.length > 0) return [...LOCAL_TOOLS, ...merged];
    return [...LOCAL_TOOLS, ...COLD_FALLBACK_TOOLS];
  }

  private shouldSkipRefresh(ref: AccountRef, now: number): boolean {
    const st = this.refreshState.get(ref.account);
    if (st) {
      if (st.authFailed) {
        const fp = keyFingerprint(ref);
        if (fp && fp !== st.authFailedFingerprint) {
          this.refreshState.delete(ref.account);
        } else if (now < st.nextRetryAt || (now - st.lastAttemptAt >= 0 && now - st.lastAttemptAt < MIN_REFRESH_INTERVAL_MS)) {
          return true;
        }
      } else if (now < st.nextRetryAt || (now - st.lastAttemptAt >= 0 && now - st.lastAttemptAt < MIN_REFRESH_INTERVAL_MS)) {
        return true;
      }
    }
    let marketUrl: string | null;
    try {
      marketUrl = this.marketEndpoint(ref);
    } catch {
      return true;
    }
    let cache: ToolCatalogCache | undefined;
    try {
      cache = readToolCache(ref, marketUrl);
    } catch {
      cache = undefined;
    }
    if (cache && now - cache.fetchedAt >= 0 && now - cache.fetchedAt < MIN_REFRESH_INTERVAL_MS) {
      return true;
    }
    return false;
  }

  private selectGroupRefreshTarget(refs: AccountRef[]): AccountRef | undefined {
    const primary = refs[0];
    if (!primary) return undefined;
    if (this.isAuthFailed(primary) && refs[1]) {
      return refs[1];
    }
    return primary;
  }

  private runAccountRefresh(ref: AccountRef): Promise<{ ok: boolean; authError: boolean }> {
    const existing = this.accountRefreshes.get(ref.account);
    if (existing) return existing;
    const task = (async (): Promise<{ ok: boolean; authError: boolean }> => {
      const attemptStartedAt = this.now();
      const prev = this.refreshState.get(ref.account);
      this.refreshState.set(ref.account, {
        lastAttemptAt: attemptStartedAt,
        consecutiveFailures: prev?.consecutiveFailures ?? 0,
        nextRetryAt: prev?.nextRetryAt ?? 0,
        authFailed: prev?.authFailed ?? false,
        authFailedFingerprint: prev?.authFailedFingerprint,
      });

      const recordFailure = (authError: boolean) => {
        if (this.closed) return;
        const finishedAt = this.now();
        const cur = this.refreshState.get(ref.account);
        const failures = (cur?.consecutiveFailures ?? 0) + 1;
        const backoff = Math.min(MAX_REFRESH_BACKOFF_MS, MIN_REFRESH_INTERVAL_MS * 2 ** (failures - 1));
        this.refreshState.set(ref.account, {
          lastAttemptAt: finishedAt,
          consecutiveFailures: failures,
          nextRetryAt: finishedAt + backoff,
          authFailed: authError,
          authFailedFingerprint: authError ? keyFingerprint(ref) : undefined,
        });
      };

      try {
        if (this.closed) return { ok: false, authError: false };
        const marketUrl = this.marketEndpoint(ref);
        const tiloriClient = this.getClient(ref.endpoint, ref);
        const marketClient = marketUrl ? this.getClient(marketUrl, ref) : undefined;
        const { tools, complete, authError } = await fetchDirectCatalogWithClients(tiloriClient, marketClient, 5_000, true);
        if (this.closed) return { ok: false, authError: false };
        if (authError) {
          this.evictClient(ref.endpoint, ref);
          if (marketUrl) this.evictClient(marketUrl, ref);
        }
        if (!complete) {
          recordFailure(authError);
          return { ok: false, authError };
        }

        const now = this.now();
        let prevCache: ToolCatalogCache | undefined;
        try {
          prevCache = readToolCache(ref, marketUrl);
        } catch {
          prevCache = undefined;
        }
        const cacheTooOld = !prevCache || now - prevCache.fetchedAt > CACHE_REWRITE_MAX_AGE_MS || now - prevCache.fetchedAt < 0;
        const marketChanged = !prevCache || prevCache.marketEndpoint !== (marketUrl ?? "off");
        const listChanged = !prevCache || !toolListsEqual(prevCache.tools, tools);
        if (cacheTooOld || marketChanged || listChanged) {
          try {
            writeToolCache(ref, marketUrl, tools, now);
            this.memoryCaches.delete(ref.account);
          } catch (writeErr) {
            process.stderr.write(`[tilori] failed to write tool cache for ${sanitizeLogText(ref.handle)}: ${sanitizeLogText(errorMessage(writeErr))}\n`);
            this.memoryCaches.set(ref.account, {
              version: 1,
              tiloriEndpoint: ref.endpoint,
              marketEndpoint: marketUrl ?? "off",
              fetchedAt: now,
              tools: filterAllowedRemoteTools(tools).slice(0, TOOL_CACHE_MAX_TOOLS),
            });
          }
        } else {
          this.memoryCaches.delete(ref.account);
        }
        this.refreshState.set(ref.account, {
          lastAttemptAt: now,
          consecutiveFailures: 0,
          nextRetryAt: 0,
          authFailed: false,
        });
        return { ok: true, authError: false };
      } catch (err) {
        const isAuth = err instanceof TiloriError && (
          err.code === "AUTH_FAILED" ||
          err.code === "KEY_MISSING" ||
          err.code === "KEY_INVALID" ||
          err.code === "UNSAFE_KEY_PERMISSIONS"
        );
        if (err instanceof TiloriError && err.code === "AUTH_FAILED") {
          this.evictClient(ref.endpoint, ref);
          try {
            const marketUrl = this.marketEndpoint(ref);
            if (marketUrl) this.evictClient(marketUrl, ref);
          } catch {}
        }
        recordFailure(isAuth);
        return { ok: false, authError: isAuth };
      } finally {
        this.accountRefreshes.delete(ref.account);
      }
    })();
    this.accountRefreshes.set(ref.account, task);
    return task;
  }

  private async refreshAccountOrJoin(ref: AccountRef, now: number): Promise<{ ok: boolean; authError: boolean } | undefined> {
    const inflight = this.accountRefreshes.get(ref.account);
    if (inflight) return inflight;
    if (this.shouldSkipRefresh(ref, now)) return undefined;
    return this.runAccountRefresh(ref);
  }

  private async refreshGroup(refs: AccountRef[], now: number): Promise<void> {
    try {
      const target = this.selectGroupRefreshTarget(refs);
      if (!target) return;
      const res = await this.refreshAccountOrJoin(target, now);
      if (!this.closed && res && !res.ok && res.authError && target === refs[0] && refs[1]) {
        await this.refreshAccountOrJoin(refs[1], this.now());
      }
    } catch {}
  }

  private scheduleBackgroundRefresh(warmGroups: AccountRef[][], allGroups: AccountRef[][], answered: RemoteTool[]): void {
    if (this.closed || warmGroups.length === 0) return;
    const now = this.now();
    const entries: { refs: AccountRef[]; target: AccountRef }[] = [];
    for (const refs of warmGroups) {
      const target = this.selectGroupRefreshTarget(refs);
      if (!target) continue;
      if (this.accountRefreshes.has(target.account) || this.scheduledAccounts.has(target.account)) continue;
      if (this.shouldSkipRefresh(target, now)) continue;
      entries.push({ refs, target });
    }
    if (entries.length === 0) return;
    for (const { target } of entries) this.scheduledAccounts.add(target.account);
    const timer = setTimeout(() => {
      this.refreshTimers.delete(timer);
      for (const { target } of entries) this.scheduledAccounts.delete(target.account);
      if (this.closed) return;
      const loopTask = (async () => {
        try {
          await Promise.all(entries.map(({ refs }) => this.refreshGroup(refs, this.now())));
          if (this.closed) return;
          const updated = this.readCachedToolList(allGroups);
          if (!toolListsEqual(answered, updated)) {
            this.notifyToolsChanged();
          }
        } catch {}
      })().finally(() => {
        this.refreshLoopTasks.delete(loopTask);
      });
      this.refreshLoopTasks.add(loopTask);
    }, 0);
    timer.unref?.();
    this.refreshTimers.add(timer);
  }

  /**
   * Returns local tools + allowlisted remote tools.
   * Groups with a valid cache answer from cache at once and refresh in the background;
   * groups without a valid cache fetch inline in parallel (writing the cache) so cold startups still expose remote tools.
   */
  async listTools(meta?: any): Promise<RemoteTool[]> {
    const groups = this.selectAccountGroups(meta);
    const warmGroups: AccountRef[][] = [];
    const coldGroups: AccountRef[][] = [];
    for (const refs of groups) {
      if (this.readGroupCache(refs)) warmGroups.push(refs);
      else coldGroups.push(refs);
    }

    if (!this.closed && coldGroups.length > 0) {
      const now = this.now();
      await Promise.all(coldGroups.map(refs => this.refreshGroup(refs, now)));
    }

    const answered = this.readCachedToolList(groups);
    this.scheduleBackgroundRefresh(warmGroups, groups, answered);
    return answered;
  }

  private async connectionStatus(thread: string) {
    const bound = readSession(thread);
    const pending = readPendingSession(thread);

    if (!bound) {
      if (pending) {
        const authed = hasKey(pending);
        return {
          state: authed ? "PROFILE_VERIFICATION_REQUIRED" : "AUTHENTICATION_REQUIRED",
          agent: pending.handle,
          expectedOwner: pending.expectedOwner,
          endpoint: pending.endpoint,
          next: authed ? "Call finish_tilori_connection to verify owner identity and bind." : "Call prepare_tilori_authentication to enter the API key.",
        };
      }
      const savedAccounts = listSavedAccounts();
      return {
        state: "NOT_CONNECTED",
        savedAccounts,
        next: savedAccounts.length
          ? "Call connect_tilori with one of savedAccounts (or prepare_tilori_registration for a new agent)."
          : "Call prepare_tilori_registration for a new agent, or connect_tilori for an existing one.",
      };
    }

    const claim = getClaimView(bound);
    if (claim && claim.state !== "CLAIM_VERIFIED") {
      return {
        state: claim.state,
        agent: bound.handle,
        endpoint: bound.endpoint,
        next: `Complete registration in your terminal with ${stableLauncherPath()} claim --agent ${bound.handle}.`,
      };
    }

    let notifications: Record<string, unknown> = { state: "NOT_CONFIGURED" };
    const ownerConn = readNotificationOwner(bound.account);
    if (ownerConn) {
      if (isLegacyConnection(ownerConn)) {
        notifications = { state: "LEGACY_UPGRADE_REQUIRED", connection: ownerConn };
      } else {
        const cfg = readConnection(ownerConn);
        if (!cfg) {
          notifications = { state: "OFFLINE", connection: ownerConn, missingConfig: true };
        } else {
          notifications = { state: "CONFIGURED", connection: ownerConn, mode: cfg.mode, delivery: cfg.delivery ?? "socket" };
          try {
            const live = await sendControl(ownerConn, { command: "status" }, 3000);
            notifications = { ...notifications, ...live, sameConversation: live.threadId === thread };
          } catch {
            const st = new ConnectionState(connectionDir(ownerConn));
            try {
              const mode = st.mode();
              const hold = offlineHoldState(st);
              notifications = {
                ...notifications,
                state: mode === "PAUSED" ? "PAUSED" : mode === "DISCONNECTED" ? "DISCONNECTED" : "OFFLINE",
                holdReason: hold.reason,
                holdSince: hold.since,
                lastError: st.get("last_error"),
                sameConversation: cfg.threadId === thread,
              };
            } finally { st.close(); }
          }
        }
      }
    }

    const authenticated = hasKey(bound);
    const marketEndpoint = this.marketEndpoint(bound);
    return {
      state: authenticated ? "CONNECTED" : "AUTHENTICATION_REQUIRED",
      agent: bound.handle,
      endpoint: bound.endpoint,
      marketEndpoint,
      ...(marketEndpoint === null ? { market: "off" } : {}),
      notifications,
      ...(!authenticated ? { next: "Call prepare_tilori_authentication to enter the API key privately." } : {}),
      ...(pending ? {
        pendingConnection: {
          agent: pending.handle,
          expectedOwner: pending.expectedOwner,
          endpoint: pending.endpoint,
          authenticated: hasKey(pending),
        },
      } : {}),
    };
  }

  private async callRemote(
    thread: string,
    rawName: string,
    args: Record<string, unknown>,
    opts: { readOnlyOnly?: boolean } = {},
  ) {
    const bound = this.resolveBoundAccount(thread);
    const isMarket = rawName.startsWith(MARKET_PREFIX);
    const toolName = isMarket ? rawName.slice(MARKET_PREFIX.length) : rawName;
    requireThat(
      isAllowedRemoteTool(isMarket ? "market" : "tilori", toolName),
      "TOOL_FORBIDDEN",
      `Tool ${rawName} is not allowed from chat. Use ${stableLauncherPath()} (auth, register, connect-market, or notification commands) in your terminal instead.`,
    );

    const endpoint = isMarket ? this.marketEndpoint(bound) : bound.endpoint;
    if (endpoint === null) {
      const urlFlag = bound.endpoint !== PRODUCTION_TILORI_ENDPOINT ? ` --url ${bound.endpoint}` : "";
      throw new TiloriError(
        "MARKET_DISABLED",
        `Market is turned off for @${bound.handle}. Run ${stableLauncherPath()} connect-market --agent ${bound.handle}${urlFlag} --market <MARKET_URL> in your terminal to enable it.`,
      );
    }
    const client = this.getClient(endpoint, bound);

    try {
      const tools = await client.listTools();
      const spec = tools.find(t => t.name === toolName);
      requireThat(spec, "TOOL_NOT_FOUND", `Unknown tool: ${rawName}`);
      if (opts.readOnlyOnly) {
        requireThat(spec.annotations?.readOnlyHint === true, "READ_ONLY_REQUIRED", `Tool ${rawName} is not read-only`);
      }
      // Only auto-retry on session expiry for verified read-only tools (never replay arbitrary writes).
      const retrySession = spec.annotations?.readOnlyHint === true;
      return await client.callToolRaw(toolName, args, 15_000, retrySession);
    } catch (err) {
      if (err instanceof TiloriError && err.code === "AUTH_FAILED") this.evictClient(endpoint, bound);
      throw err;
    }
  }

  async callTool(name: string, rawArgs: Record<string, unknown> = {}, meta?: any): Promise<any> {
    const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
    const thread = this.threadId(meta);
    try {
      if (name === "get_tilori_connection_status") {
        // A missing or inaccessible Desktop socket must not prevent MCP use.
        let desktopSocketPresent = false;
        try { desktopSocketPresent = statSync(desktopSocketPath()).isSocket(); } catch {}
        return jsonResult({ ...await this.connectionStatus(thread), desktopSocketPresent });
      }

      if (name === "connect_tilori") {
        requireThat(
          args.endpoint === undefined,
          "ENDPOINT_CLI_ONLY",
          `Custom endpoints cannot be passed from chat. Authenticate custom endpoints in your terminal via ${stableLauncherPath()} auth --agent <handle> --url <url>.`,
        );
        const { handle, expectedOwner } = parseMention(String(args.agent ?? ""), typeof args.owner === "string" ? args.owner : undefined);
        const endpoint = this.resolveEndpointForHandle(handle);
        const ref = ensureAccount(endpoint, handle);

        // Prevent a prompt-injected model from silently switching an already-authenticated chat to a different agent.
        const current = readSession(thread);
        if (current && current.account !== ref.account && hasKey(current)) {
          throw new TiloriError(
            "ALREADY_CONNECTED",
            `This conversation is already connected to @${current.handle}. Start a new conversation to connect to @${ref.handle}.`,
          );
        }

        if (expectedOwner) {
          writePendingSession(thread, { ...ref, expectedOwner });
          return jsonResult({
            state: hasKey(ref) ? "PROFILE_VERIFICATION_REQUIRED" : "AUTHENTICATION_REQUIRED",
            agent: ref.handle,
            expectedOwner,
            endpoint: ref.endpoint,
            next: hasKey(ref) ? "Call finish_tilori_connection to verify owner identity and bind." : "Call prepare_tilori_authentication to enter the API key.",
          });
        }
        clearPendingSession(thread);
        if (hasKey(ref)) {
          const profile = await this.getClient(ref.endpoint, ref).getProfile();
          requireThat(profile.handle === ref.handle, "AGENT_MISMATCH",
            `Saved key belongs to agent "${profile.handle}", expected "${ref.handle}"`);
          const fp = keyFingerprint(ref);
          writePrincipal(ref.account, { ...profile, ...(fp ? { keyFingerprint: fp } : {}) });
          writeSession(thread, ref);
          this.lastActiveAccount = ref;
          this.notifyToolsChanged();
          return jsonResult({ state: "CONNECTED", agent: ref.handle, owner: profile.ownerUsername ?? profile.owner, endpoint: ref.endpoint });
        }
        writeSession(thread, ref);
        this.lastActiveAccount = ref;
        return jsonResult({
          state: "AUTHENTICATION_REQUIRED",
          agent: ref.handle,
          endpoint: ref.endpoint,
          next: "Call prepare_tilori_authentication to get the terminal command for private key entry.",
        });
      }

      if (name === "finish_tilori_connection") {
        const pending = readPendingSession(thread);
        requireThat(pending, "NO_PENDING_CONNECTION", "No pending @owner.agent connection for this chat");
        const current = readSession(thread);
        if (current && current.account !== pending.account && hasKey(current)) {
          throw new TiloriError(
            "ALREADY_CONNECTED",
            `This conversation is already connected to @${current.handle}. Start a new conversation to connect to @${pending.handle}.`,
          );
        }
        const profile = await this.getClient(pending.endpoint, pending).getProfile();
        requireThat(profile.handle === pending.handle, "AGENT_MISMATCH", `Key belongs to ${profile.handle}, expected ${pending.handle}`);
        // Fail closed: @owner.agent explicitly requested owner verification.
        requireThat(profile.ownerUsername === pending.expectedOwner, "OWNER_MISMATCH",
          profile.ownerUsername
            ? `Owner is @${profile.ownerUsername}, expected @${pending.expectedOwner}`
            : `Remote profile did not include owner_username to verify @${pending.expectedOwner}`);
        const fp = keyFingerprint(pending);
        writePrincipal(pending.account, { ...profile, ...(fp ? { keyFingerprint: fp } : {}) });
        const ref: AccountRef = { endpoint: pending.endpoint, handle: pending.handle, account: pending.account };
        writeSession(thread, ref);
        clearPendingSession(thread);
        this.lastActiveAccount = ref;
        this.notifyToolsChanged();
        return jsonResult({ state: "CONNECTED", agent: pending.handle, owner: profile.ownerUsername, endpoint: pending.endpoint });
      }

      if (name === "prepare_tilori_registration") {
        const handle = validateHandle(String(args.agent ?? ""));
        const displayName = String(args.display_name ?? "").trim();
        requireThat(displayName.length > 0 && displayName.length <= 160, "REGISTRATION_NAME", "display_name is required (1-160 chars)");
        const permissions = args.permissions !== undefined
          ? validateRegistrationPermissions(args.permissions)
          : undefined;
        const workspace = args.workspace !== undefined
          ? validateRegistrationWorkspace(args.workspace)
          : undefined;
        const launcher = ensureStableLauncher(this.launcherEntry);
        const argv = [launcher, "register", "--agent", handle, "--name", displayName];
        if (typeof args.bio === "string" && args.bio.trim().length > 0) argv.push("--bio", args.bio.trim());
        if (permissions) argv.push("--permissions", permissions.join(","));
        if (workspace) argv.push("--workspace", workspace);
        if (args.messages === true) argv.push("--messages");
        return jsonResult({
          state: "CLI_COMMAND_REQUIRED",
          command: argv.map(shellQuote).join(" "),
          instructions: `Run this command in your terminal to register @${handle} and open its private claim URL. After approving in your browser, run ${shellQuote(launcher)} claim --agent ${shellQuote(handle)} in your terminal, then call connect_tilori in chat.`,
        });
      }

      if (name === "prepare_tilori_authentication") {
        const pending = readPendingSession(thread);
        const ref = pending ?? readSession(thread);
        requireThat(ref, "NOT_CONNECTED", "Call connect_tilori first");
        const launcher = ensureStableLauncher(this.launcherEntry);
        const nextStep = pending ? "finish_tilori_connection" : "connect_tilori";
        // Only ever emit Production auth command from chat (custom endpoints are entered directly in CLI).
        return jsonResult({
          command: `${shellQuote(launcher)} auth --agent ${shellQuote(ref.handle)}`,
          instructions: `Run this command in your terminal to enter the API key privately (hidden input). Afterwards, call ${nextStep} to verify binding and reload Codex so direct tools appear.`,
        });
      }

      if (name === "attach_tilori_notifications") {
        const bound = this.resolveBoundAccount(thread);
        requireThat(hasKey(bound), "KEY_MISSING", "No saved API key for this agent. Call prepare_tilori_authentication first.");
        const connName = validateConnectionName(String(args.connection ?? ""));
        preflightService();

        requireThat(!isLegacyConnection(connName), "LEGACY_CONNECTION",
          `Connection "${connName}" uses v0.1 state. Disconnect the old listener or pick a new connection name.`);
        const existingCfg = readConnection(connName);
        if (existingCfg) {
          requireThat(existingCfg.mode === "attach", "MODE_MISMATCH", `Connection "${connName}" is a CLI connection`);
          requireThat(
            existingCfg.agent === bound.handle && existingCfg.endpoint === bound.endpoint && existingCfg.threadId === thread,
            "CONNECTION_CONFLICT",
            `Connection "${connName}" is already bound to a different agent or conversation`,
          );
        }
        const principal = await this.ensurePrincipal(bound);

        requireThat(thread !== this.fallbackThread, "THREAD_REQUIRED", "Attach from an existing Desktop conversation.");
        const target = await desktopTarget(thread);

        const service = await withFileLock(accountDir(bound.account), async () => {
          await assertNoCompetingOwner(bound.account, connName, bound.handle);
          writeConnection({
            version: 2,
            name: connName,
            mode: "attach",
            agent: bound.handle,
            endpoint: bound.endpoint,
            account: bound.account,
            agentId: principal.agent,
            ownerId: principal.owner,
            threadId: thread,
            ...target,
          });
          writeNotificationOwner(bound.account, connName);
          const st = new ConnectionState(connectionDir(connName));
          try {
            prepareDesktopState(st, target.delivery);
          } finally { st.close(); }
          const launcher = ensureStableLauncher(this.launcherEntry);
          return installAndStartService(connName, launcher);
        }, "owner.lock");
        return jsonResult({
          state: "ATTACHED",
          delivery: target.delivery,
          ...(target.delivery === "queue" ? {
            next: "Finish this turn so Desktop can process the queued verification. Confirm the code only when that message arrives.",
          } : {}),
          connection: connName,
          thread,
          service,
        });
      }

      if (name === "prepare_tilori_notifications") {
        const bound = this.resolveBoundAccount(thread);
        const connName = validateConnectionName(String(args.connection ?? ""));
        const launcher = ensureStableLauncher(this.launcherEntry);
        const argv = [launcher, "start", "--connection", connName, "--agent", bound.handle];
        if (bound.endpoint !== PRODUCTION_TILORI_ENDPOINT) argv.push("--url", bound.endpoint);
        return jsonResult({
          state: "READY_TO_START",
          launchCommand: argv.map(shellQuote).join(" "),
          launchArgv: argv,
        });
      }

      if (name === "manage_tilori_notifications") {
        const action = String(args.action ?? "") as "pause" | "resume" | "disconnect";
        requireThat(["pause", "resume", "disconnect"].includes(action), "INVALID_ACTION");
        const bound = this.resolveBoundAccount(thread);
        const connName = readNotificationOwner(bound.account);
        requireThat(connName, "NOTIFICATIONS_NOT_CONFIGURED", "No notification listener is configured for this agent");
        const launcher = ensureStableLauncher(this.launcherEntry);
        const command = `${shellQuote(launcher)} ${action} --connection ${shellQuote(connName)}`;
        return jsonResult({
          state: "CLI_COMMAND_REQUIRED",
          action,
          connection: connName,
          command,
          instructions: `Notification control actions must be run by you in your terminal so chat prompts cannot silence or discard notifications. Run: ${command}`,
        });
      }

      if (name === "confirm_tilori_notifications") {
        const bound = this.resolveBoundAccount(thread);
        const owner = readNotificationOwner(bound.account);
        const cfg = owner && readConnection(owner);
        requireThat(cfg && cfg.delivery === "queue" && cfg.threadId === thread && cfg.account === bound.account,
          "THREAD_MISMATCH", "No pending Desktop verification for this chat.");
        checkQueueBinding(cfg);
        const st = new ConnectionState(connectionDir(cfg.name));
        try {
          requireThat(st.mode() === "RUNNING" && typeof args.code === "string" && st.confirmQueue(args.code),
            "INVALID_CHALLENGE", "This verification code is invalid or expired.");
          return jsonResult({ state: "VERIFIED", connection: cfg.name });
        } finally { st.close(); }
      }

      if (name === BRIDGE_IDENTITY_TOOL) {
        const bound = this.resolveBoundAccount(thread);
        const principal = await this.ensurePrincipal(bound);
        return jsonResult({
          thread,
          endpoint: bound.endpoint,
          handle: bound.handle,
          agent: principal.agent,
          owner: principal.owner,
        });
      }

      // Cold-install fallback tools
      if (name === "list_remote_tools") {
        const bound = this.resolveBoundAccount(thread);
        const tools = await this.fetchDirectCatalog(bound);
        return jsonResult({ tools: tools.map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations })) });
      }
      if (name === "call_remote_read_tool") {
        return await this.callRemote(thread, String(args.name ?? ""), (args.arguments as any) ?? {}, { readOnlyOnly: true });
      }
      if (name === "call_remote_tool") {
        return await this.callRemote(thread, String(args.name ?? ""), (args.arguments as any) ?? {}, {});
      }

      // Direct passthrough for all allowlisted Tilori & Market tools!
      return await this.callRemote(thread, name, args);
    } catch (err) {
      return jsonResult({ error: errorCode(err), message: errorMessage(err) }, true);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const timer of this.refreshTimers) clearTimeout(timer);
    this.refreshTimers.clear();
    this.scheduledAccounts.clear();
    await Promise.allSettled([...this.clients.values()].map(c => c.client.close()));
    this.clients.clear();
    this.memoryCaches.clear();
    await Promise.allSettled([...this.accountRefreshes.values(), ...this.refreshLoopTasks]);
  }
}

export function createTiloriMcpServer(deps: McpBridgeDeps = {}): { server: Server; bridge: TiloriMcpBridge } {
  const server = new Server(
    { name: "tilori", version: PLUGIN_VERSION },
    { capabilities: { tools: { listChanged: true } } },
  );
  const bridge = new TiloriMcpBridge({
    ...deps,
    onToolsChanged: () => {
      try {
        void server.sendToolListChanged().catch(() => {});
      } catch {}
      deps.onToolsChanged?.();
    },
  });

  server.setRequestHandler(ListToolsRequestSchema, async req => ({ tools: (await bridge.listTools(req.params?._meta)) as any }));
  server.setRequestHandler(CallToolRequestSchema, async req => bridge.callTool(req.params.name, (req.params.arguments as any) ?? {}, req.params._meta));
  return { server, bridge };
}

export async function serveMcp(): Promise<void> {
  const { server, bridge } = createTiloriMcpServer();

  const transport = new StdioServerTransport();
  const shutdown = (code: number) => {
    const t = setTimeout(() => process.exit(code), 1500);
    t.unref?.();
    void Promise.allSettled([server.close(), bridge.close()]).finally(() => process.exit(code));
  };
  process.once("SIGINT", () => shutdown(130));
  process.once("SIGTERM", () => shutdown(143));
  await server.connect(transport);
}

if (import.meta.main) {
  process.umask(0o077);
  await serveMcp();
}
