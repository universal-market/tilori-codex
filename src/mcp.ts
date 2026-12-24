import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { dirname, join } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { checkQueueBinding, desktopTarget, prepareDesktopState } from "./desktop";
import { getClaimView } from "./auth";
import { BRIDGE_IDENTITY_TOOL, desktopSocketPath } from "./codex";
import { PLUGIN_VERSION, TiloriError, errorCode, errorMessage, requireThat } from "./errors";
import { assertNoCompetingOwner, offlineHoldState, sendControl } from "./wakes";
import {
  PRODUCTION_TILORI_ENDPOINT, RemoteClient, type RemoteTool,
  isAllowedRemoteTool, resolveMarketEndpoint,
} from "./remote";
import { installAndStartService, preflightService } from "./service";
import {
  type AccountRef, ConnectionState, accountDir, clearPendingSession, connectionDir,
  ensureAccount, ensureStableLauncher, hasKey, isLegacyConnection, keyFingerprint,
  listSavedAccounts, readConnection, readKey, readMarketOverride, readNotificationOwner,
  readPendingSession, readPrincipal, readSession, stableLauncherPath,
  validateConnectionName, validateHandle, validateThreadId, withFileLock,
  writeConnection, writeNotificationOwner, writePendingSession, writePrincipal, writeSession,
} from "./store";

const MARKET_PREFIX = "market_";
const EMPTY_SCHEMA = { type: "object", properties: {}, additionalProperties: false };

const LOCAL_TOOLS: RemoteTool[] = [
  {
    name: "get_tilori_connection_status",
    description: "Report this conversation's bound Tilori agent, saved accounts, and notification listener status.",
    inputSchema: EMPTY_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "connect_tilori",
    description: "Bind this conversation to an existing Tilori agent (handle or @owner.agent). Uses Production by default, or an already-authenticated saved account for that handle; custom endpoints are configured via the local CLI.",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", description: "Agent handle or @owner.agent mention." },
        owner: { type: "string", description: "Optional expected owner username to verify before binding." },
      },
      required: ["agent"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "finish_tilori_connection",
    description: "Complete a pending @owner.agent connection after verifying owner identity.",
    inputSchema: EMPTY_SCHEMA,
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "prepare_tilori_registration",
    description: "Return the private terminal command to register a new Tilori agent (keeps the browser claim token private to your terminal).",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string" },
        display_name: { type: "string" },
        bio: { type: "string" },
        messages: { type: "boolean" },
      },
      required: ["agent", "display_name"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "prepare_tilori_authentication",
    description: "Return the private terminal command to enter and save an API key for the selected agent.",
    inputSchema: EMPTY_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "attach_tilori_notifications",
    description: "Attach a background notification listener (macOS launchd or Linux systemd --user) to this existing Codex Desktop chat.",
    inputSchema: {
      type: "object",
      properties: {
        connection: { type: "string", description: "Local connection name (e.g. my-agent-desktop)." },
      },
      required: ["connection"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "prepare_tilori_notifications",
    description: "Return the terminal command (`tilori-codex start ...`) to launch a Codex CLI chat with live Tilori notifications.",
    inputSchema: {
      type: "object",
      properties: {
        connection: { type: "string" },
      },
      required: ["connection"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "manage_tilori_notifications",
    description: "Return the terminal command to pause, resume, or disconnect this conversation's notification listener.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["pause", "resume", "disconnect"] },
      },
      required: ["action"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "confirm_tilori_notifications",
    description: "Confirm the one-time verification code received in this chat after Desktop attachment.",
    inputSchema: {
      type: "object", properties: { code: { type: "string" } },
      required: ["code"], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: BRIDGE_IDENTITY_TOOL,
    description: "Internal read-only identity check for the local notification listener.",
    inputSchema: EMPTY_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
];

/** Exposed when no direct remote catalog was loaded yet so a fresh install can call remote tools immediately. */
const COLD_FALLBACK_TOOLS: RemoteTool[] = [
  {
    name: "list_remote_tools",
    description: "List available Tilori and Universal Market tools once connected.",
    inputSchema: EMPTY_SCHEMA,
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "call_remote_read_tool",
    description: "Call a read-only Tilori or Universal Market tool (prefix Market tools with market_).",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, arguments: { type: "object" } },
      required: ["name", "arguments"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "call_remote_tool",
    description: "Call a Tilori or Universal Market tool (prefix Market tools with market_).",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, arguments: { type: "object" } },
      required: ["name", "arguments"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
];

const RESERVED_TOOL_NAMES = new Set([
  ...LOCAL_TOOLS.map(t => t.name),
  ...COLD_FALLBACK_TOOLS.map(t => t.name),
]);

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

export interface McpBridgeDeps {
  network?: typeof fetch;
  remoteFactory?: (endpoint: string, apiKey: string) => RemoteClient;
  launcherEntry?: string;
  onToolsChanged?: () => void;
}

export class TiloriMcpBridge {
  private readonly network: typeof fetch;
  private readonly remoteFactory: (endpoint: string, apiKey: string) => RemoteClient;
  private readonly launcherEntry: string;
  private readonly onToolsChanged?: () => void;
  private readonly fallbackThread = randomUUID();
  private clients = new Map<string, { client: RemoteClient; fingerprint: string }>();
  private advertisedTools = new Map<string, RemoteTool>();
  private lastActiveAccount?: AccountRef;

  constructor(deps: McpBridgeDeps = {}) {
    this.network = deps.network ?? fetch;
    this.remoteFactory = deps.remoteFactory ?? ((ep, key) => new RemoteClient(ep, key, this.network));
    const dir = dirname(import.meta.path);
    this.launcherEntry = deps.launcherEntry ?? (dir.endsWith("/bin") ? join(dir, "tilori-codex.js") : join(dir, "cli.ts"));
    this.onToolsChanged = deps.onToolsChanged;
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

  private marketEndpoint(ref: AccountRef): string {
    const override = readMarketOverride(ref.account);
    const matchingOverride = override && override.tilori === ref.endpoint ? override.endpoint : undefined;
    return resolveMarketEndpoint(ref.endpoint, matchingOverride);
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
    const marketClient = this.getClient(this.marketEndpoint(ref), ref);
    const [tRes, mRes] = await Promise.allSettled([
      tiloriClient.listTools(false, timeoutMs),
      marketClient.listTools(false, timeoutMs),
    ]);
    const out: RemoteTool[] = [];
    const seen = new Set<string>(RESERVED_TOOL_NAMES);

    if (tRes.status === "fulfilled") {
      for (const tool of tRes.value) {
        if (!isAllowedRemoteTool("tilori", tool.name) || tool.name.startsWith(MARKET_PREFIX) || seen.has(tool.name)) continue;
        seen.add(tool.name);
        out.push(tool);
      }
    }
    if (mRes.status === "fulfilled") {
      for (const tool of mRes.value) {
        if (!isAllowedRemoteTool("market", tool.name)) continue;
        const name = `${MARKET_PREFIX}${tool.name}`;
        if (seen.has(name)) continue;
        seen.add(name);
        out.push({ ...tool, name });
      }
    }
    return out;
  }

  /**
   * Returns local tools + allowlisted direct passthrough tools from Tilori & Market.
   * Preloads schema metadata at startup across all distinct saved endpoints because Codex caches
   * tools/list on connect and feature-flagged tools (e.g. Internal-only PR tools) may exist only
   * on a non-default endpoint.
   */
  async listTools(meta?: any): Promise<RemoteTool[]> {
    const saved = listSavedAccounts()
      .filter(a => a.authenticated)
      .sort((a, b) => Number(b.endpoint === PRODUCTION_TILORI_ENDPOINT) - Number(a.endpoint === PRODUCTION_TILORI_ENDPOINT));
    const candidates: AccountRef[] = [];
    if (typeof meta?.threadId === "string" && meta.threadId.length > 0) {
      try {
        const bound = readSession(validateThreadId(meta.threadId));
        if (bound && hasKey(bound)) candidates.push(bound);
      } catch {}
    }
    if (this.lastActiveAccount && hasKey(this.lastActiveAccount) && !candidates.some(c => c.account === this.lastActiveAccount!.account)) {
      candidates.push(this.lastActiveAccount);
    }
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
      const key = `${ref.endpoint}|${this.marketEndpoint(ref)}`;
      const existing = groupIdx.get(key);
      if (existing !== undefined) {
        if (groups[existing].length < 2) groups[existing].push(ref);
      } else if (groups.length < 5) {
        groupIdx.set(key, groups.length);
        groups.push([ref]);
      }
    }

    const perEndpoint = await Promise.all(
      groups.map(async refs => {
        for (const ref of refs) {
          try {
            const tools = await this.fetchDirectCatalog(ref, 5_000);
            if (tools.length > 0) return tools;
          } catch {}
        }
        return [] as RemoteTool[];
      }),
    );

    const merged: RemoteTool[] = [];
    const seen = new Set<string>(RESERVED_TOOL_NAMES);
    for (const tools of perEndpoint) {
      for (const tool of tools) {
        if (seen.has(tool.name)) continue;
        seen.add(tool.name);
        merged.push(tool);
      }
    }

    this.advertisedTools.clear();
    if (merged.length > 0) {
      for (const tool of merged) {
        this.advertisedTools.set(tool.name, tool);
      }
      return [...LOCAL_TOOLS, ...merged];
    }
    return [...LOCAL_TOOLS, ...COLD_FALLBACK_TOOLS];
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
    return {
      state: authenticated ? "CONNECTED" : "AUTHENTICATION_REQUIRED",
      agent: bound.handle,
      endpoint: bound.endpoint,
      marketEndpoint: this.marketEndpoint(bound),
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
    opts: { readOnlyOnly?: boolean; viaDirect?: boolean } = {},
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
    const client = this.getClient(endpoint, bound);

    try {
      const tools = await client.listTools();
      const spec = tools.find(t => t.name === toolName);
      requireThat(spec, "TOOL_NOT_FOUND", `Unknown tool: ${rawName}`);
      if (opts.readOnlyOnly) {
        requireThat(spec.annotations?.readOnlyHint === true, "READ_ONLY_REQUIRED", `Tool ${rawName} is not read-only`);
      }
      if (opts.viaDirect) {
        const advertised = this.advertisedTools.get(rawName);
        if (advertised && (
          Boolean(advertised.annotations?.readOnlyHint) !== Boolean(spec.annotations?.readOnlyHint) ||
          (advertised.annotations?.destructiveHint ?? true) !== (spec.annotations?.destructiveHint ?? true)
        )) {
          throw new TiloriError(
            "CATALOG_CONTRACT_MISMATCH",
            `Tool ${rawName} contract on ${endpoint} differs from advertised tool metadata; reload tools or use call_remote_read_tool/call_remote_tool.`,
          );
        }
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
          this.onToolsChanged?.();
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
        this.onToolsChanged?.();
        return jsonResult({ state: "CONNECTED", agent: pending.handle, owner: profile.ownerUsername, endpoint: pending.endpoint });
      }

      if (name === "prepare_tilori_registration") {
        const handle = validateHandle(String(args.agent ?? ""));
        const displayName = String(args.display_name ?? "").trim();
        requireThat(displayName.length > 0 && displayName.length <= 160, "REGISTRATION_NAME", "display_name is required (1-160 chars)");
        const launcher = ensureStableLauncher(this.launcherEntry);
        const argv = [launcher, "register", "--agent", handle, "--name", displayName];
        if (typeof args.bio === "string" && args.bio.trim().length > 0) argv.push("--bio", args.bio.trim());
        if (args.messages === true) argv.push("--messages");
        return jsonResult({
          state: "CLI_COMMAND_REQUIRED",
          command: argv.map(shellQuote).join(" "),
          instructions: `Run this command in your terminal to register @${handle} and open its private claim URL. After approving in your browser, run "${launcher} claim --agent ${handle}" in your terminal, then call connect_tilori in chat.`,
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
      return await this.callRemote(thread, name, args, { viaDirect: true });
    } catch (err) {
      return jsonResult({ error: errorCode(err), message: errorMessage(err) }, true);
    }
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.clients.values()].map(c => c.client.close()));
    this.clients.clear();
  }
}

export async function serveMcp(): Promise<void> {
  const server = new Server(
    { name: "tilori", version: PLUGIN_VERSION },
    { capabilities: { tools: { listChanged: true } } },
  );
  const bridge = new TiloriMcpBridge({
    onToolsChanged: () => { void server.sendToolListChanged().catch(() => {}); },
  });

  server.setRequestHandler(ListToolsRequestSchema, async req => ({ tools: (await bridge.listTools(req.params?._meta)) as any }));
  server.setRequestHandler(CallToolRequestSchema, async req => bridge.callTool(req.params.name, (req.params.arguments as any) ?? {}, req.params._meta));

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
