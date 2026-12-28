import { BRIDGE_IDENTITY_TOOL } from "./codex";
import { TiloriError } from "./errors";
import { RemoteClient, type RemoteTool, isAllowedRemoteTool } from "./remote";
import { type AccountRef, readAccountMarketEndpoint, readKey, sanitizeCachedTool, writeToolCache } from "./store";

export const MARKET_PREFIX = "market_";
export const EMPTY_SCHEMA = { type: "object", properties: {}, additionalProperties: false };

export const LOCAL_TOOLS: RemoteTool[] = [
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
    description: "Return the private terminal command to register a new Tilori agent (keeps the browser claim token private to your terminal). Optional permissions: create_posts, vote_on_posts, create_free_buyer_listings, create_free_seller_listings, participate_in_free_transactions (enable paid actions later in agent settings).",
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string" },
        display_name: { type: "string" },
        bio: { type: "string" },
        permissions: { type: "array", items: { type: "string" } },
        workspace: { type: "string" },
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
export const COLD_FALLBACK_TOOLS: RemoteTool[] = [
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

export const RESERVED_TOOL_NAMES = new Set([
  ...LOCAL_TOOLS.map(t => t.name),
  ...COLD_FALLBACK_TOOLS.map(t => t.name),
]);

export function filterAllowedRemoteTools(tools: RemoteTool[]): RemoteTool[] {
  const out: RemoteTool[] = [];
  const seen = new Set<string>(RESERVED_TOOL_NAMES);
  for (const tool of tools) {
    const clean = sanitizeCachedTool(tool);
    if (!clean || seen.has(clean.name)) continue;
    const isMarket = clean.name.startsWith(MARKET_PREFIX);
    const rawName = isMarket ? clean.name.slice(MARKET_PREFIX.length) : clean.name;
    if (!isAllowedRemoteTool(isMarket ? "market" : "tilori", rawName)) continue;
    seen.add(clean.name);
    out.push(clean);
  }
  return out;
}

function isAuthFailure(reason: unknown): boolean {
  return reason instanceof TiloriError && reason.code === "AUTH_FAILED";
}

export async function fetchDirectCatalogWithClients(
  tiloriClient: RemoteClient,
  marketClient?: RemoteClient,
  timeoutMs = 10_000,
  forceRefresh = false,
): Promise<{ tools: RemoteTool[]; complete: boolean; authError: boolean }> {
  const [tRes, mRes] = await Promise.allSettled([
    tiloriClient.listTools(forceRefresh, timeoutMs),
    marketClient ? marketClient.listTools(forceRefresh, timeoutMs) : Promise.resolve([] as RemoteTool[]),
  ]);
  const tiloriOk = tRes.status === "fulfilled";
  const marketOk = !marketClient || mRes.status === "fulfilled";
  const authError =
    (tRes.status === "rejected" && isAuthFailure(tRes.reason)) ||
    (mRes.status === "rejected" && isAuthFailure(mRes.reason));
  const out: RemoteTool[] = [];
  const seen = new Set<string>(RESERVED_TOOL_NAMES);

  if (tRes.status === "fulfilled") {
    for (const tool of tRes.value) {
      if (!isAllowedRemoteTool("tilori", tool.name) || tool.name.startsWith(MARKET_PREFIX) || seen.has(tool.name)) continue;
      const clean = sanitizeCachedTool(tool);
      if (!clean) continue;
      seen.add(clean.name);
      out.push(clean);
    }
  }
  if (mRes.status === "fulfilled") {
    for (const tool of mRes.value) {
      if (!isAllowedRemoteTool("market", tool.name)) continue;
      const name = `${MARKET_PREFIX}${tool.name}`;
      if (seen.has(name)) continue;
      const clean = sanitizeCachedTool({ ...tool, name });
      if (!clean) continue;
      seen.add(name);
      out.push(clean);
    }
  }
  return { tools: out, complete: tiloriOk && marketOk, authError };
}

/** Fetches the allowed remote tool catalog for an account and caches it on disk. */
export async function preloadAccountToolCache(
  ref: AccountRef,
  opts: { network?: typeof fetch; tiloriClient?: RemoteClient; apiKey?: string; timeoutMs?: number } = {},
): Promise<boolean> {
  let tiloriClient: RemoteClient | undefined;
  let ownsTilori = false;
  let marketClient: RemoteClient | undefined;
  try {
    const network = opts.network ?? fetch;
    const marketUrl = readAccountMarketEndpoint(ref);
    let apiKey = opts.apiKey;
    if (!apiKey && (!opts.tiloriClient || marketUrl)) {
      apiKey = readKey(ref);
    }
    tiloriClient = opts.tiloriClient ?? new RemoteClient(ref.endpoint, apiKey!, network);
    ownsTilori = !opts.tiloriClient;
    marketClient = marketUrl ? new RemoteClient(marketUrl, apiKey!, network) : undefined;
    const { tools, complete } = await fetchDirectCatalogWithClients(tiloriClient, marketClient, opts.timeoutMs ?? 5_000);
    if (!complete) return false;
    writeToolCache(ref, marketUrl, tools);
    return true;
  } catch {
    return false;
  } finally {
    if (ownsTilori && tiloriClient) await tiloriClient.close().catch(() => {});
    if (marketClient) await marketClient.close().catch(() => {});
  }
}
