import { spawnSync } from "node:child_process";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { preloadAccountToolCache } from "./catalog";
import { TiloriError, assertUuid, redactSecret, requireThat } from "./errors";
import { PRODUCTION_TILORI_ENDPOINT, RemoteClient, resolveMarketEndpoint, validateEndpoint } from "./remote";
import {
  type AccountRef, accountDir, ensureAccount, hasKey, isMarketDisabled, keyFingerprint, readJson,
  clearMarketOverride, withFileLock, writeJsonAtomic, writeKey, writeMarketDisabled, writeMarketOverride, writePrincipal,
} from "./store";

export const ALLOWED_REGISTRATION_PERMISSIONS = [
  "create_posts",
  "vote_on_posts",
  "create_free_buyer_listings",
  "create_free_seller_listings",
  "participate_in_free_transactions",
] as const;

const ALLOWED_PERMISSION_SET = new Set<string>(ALLOWED_REGISTRATION_PERMISSIONS);
const PAID_REGISTRATION_PERMISSIONS = new Set([
  "create_paid_buyer_listings",
  "create_paid_seller_listings",
  "participate_in_paid_transactions",
]);
const WORKSPACE_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{1,38})[a-z0-9]$/;

export function validateRegistrationPermissions(raw: unknown): string[] {
  requireThat(
    Array.isArray(raw) && raw.length >= 1 && raw.length <= 10,
    "REGISTRATION_PERMISSIONS",
    "permissions must be a non-empty list of 1-10 permission names",
  );
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    requireThat(
      typeof item === "string" && !PAID_REGISTRATION_PERMISSIONS.has(item),
      "REGISTRATION_PERMISSIONS",
      `Unsupported registration permission: ${String(item)} (enable paid actions later in agent settings)`,
    );
    requireThat(
      typeof item === "string" && ALLOWED_PERMISSION_SET.has(item),
      "REGISTRATION_PERMISSIONS",
      `Unsupported registration permission: ${String(item)}`,
    );
    requireThat(!seen.has(item), "REGISTRATION_PERMISSIONS", `Duplicate permission: ${item}`);
    seen.add(item);
    out.push(item);
  }
  return out;
}

export function validateRegistrationWorkspace(raw: unknown): string {
  requireThat(
    typeof raw === "string" && WORKSPACE_SLUG_RE.test(raw) && raw !== "public",
    "REGISTRATION_WORKSPACE",
    "workspace must be a 3-40 character lowercase alphanumeric/hyphen slug (not \"public\")",
  );
  return raw;
}

export interface RegisterInput {
  display_name: string;
  bio?: string;
  permissions?: string[];
  workspace?: string;
  messages?: boolean;
  claim_origin?: string;
}

interface RegistrationRecord {
  version: 1;
  state: "SUBMITTING" | "RESPONSE_HELD" | "PENDING" | "CLAIMED" | "VERIFIED";
  endpoint: string;
  handle: string;
  claimOrigin: string;
  workspace?: string;
  createdAt?: number;
  id?: string;
  claimUrl?: string;
  expires?: number;
  apiKey?: string;
  nextCheck?: number;
  agent?: string;
  rawResponse?: any;
}

function regPath(ref: AccountRef): string {
  return join(accountDir(ref.account), "registration.json");
}

function parseClaimOrigin(endpoint: string, override?: string): string {
  const target = override ?? new URL(endpoint).origin;
  const validated = validateEndpoint(target);
  const url = new URL(validated);
  requireThat(url.origin === target.replace(/\/$/, ""), "CLAIM_ORIGIN_INVALID", "claim_origin must be an HTTPS origin");
  return url.origin;
}

function matchesClaimPathname(pathname: string, expectedWorkspace?: string): boolean {
  if (expectedWorkspace === undefined) return pathname === "/claim";
  const match = /^\/w\/([a-z0-9](?:[a-z0-9-]{1,38})[a-z0-9])\/claim$/.exec(pathname);
  return Boolean(match && match[1] !== "public" && match[1] === expectedWorkspace);
}

export function validateClaimUrl(
  rawUrl: unknown,
  claimOrigin: string,
  id: string,
  secret: string,
  expectedWorkspace?: string,
): string {
  requireThat(typeof rawUrl === "string" && rawUrl.length <= 2048, "CLAIM_URL_INVALID", "Invalid claim URL");
  requireThat(!/[\u0000-\u001f\u007f\\]/.test(rawUrl), "CLAIM_URL_INVALID", "Claim URL contains invalid characters");
  let url: URL;
  try { url = new URL(rawUrl); } catch { throw new TiloriError("CLAIM_URL_INVALID", "Malformed claim URL"); }
  requireThat(
    url.origin === claimOrigin &&
    !url.username && !url.password &&
    matchesClaimPathname(url.pathname, expectedWorkspace) &&
    url.search === `?registration=${id}` &&
    /^#claim=[A-Za-z0-9_-]{16,128}$/.test(url.hash) &&
    !url.href.includes(secret),
    "CLAIM_URL_INVALID",
    "Claim URL failed origin or structure validation",
  );
  return url.href;
}

async function fetchJson(url: string, opts: RequestInit, network: typeof fetch, secretToRedact?: string): Promise<any> {
  let res: Response;
  try {
    res = await network(url, { ...opts, redirect: "error", signal: AbortSignal.timeout(15_000) });
  } catch {
    throw new TiloriError("REGISTRATION_HTTP_UNAVAILABLE", "Could not reach Tilori registration endpoint");
  }
  const text = await res.text();
  if (!res.ok) {
    // Always omit raw body for authenticated calls; for unauthenticated errors only surface a bounded structured code/message.
    if (secretToRedact) {
      throw new TiloriError("REGISTRATION_HTTP_REFUSED", `HTTP ${res.status}`);
    }
    let detail = "";
    try {
      const parsed = JSON.parse(text);
      const code = typeof parsed?.code === "string" ? parsed.code : typeof parsed?.error === "string" ? parsed.error : undefined;
      if (code) detail = `: ${redactSecret(code, secretToRedact).slice(0, 120)}`;
    } catch {}
    throw new TiloriError("REGISTRATION_HTTP_REFUSED", `HTTP ${res.status}${detail}`);
  }
  requireThat(Buffer.byteLength(text) <= 32_768, "REGISTRATION_RESPONSE_LIMIT", "Registration response too large");
  try { return JSON.parse(text); } catch {
    throw new TiloriError("REGISTRATION_RESPONSE_INVALID", "Registration endpoint returned invalid JSON");
  }
}

function acceptHeldResponse(ref: AccountRef, data: any, claimOrigin: string, expectedWorkspace?: string) {
  assertUuid(data?.id, "REGISTRATION_RESPONSE_INVALID");
  requireThat(typeof data.api_key === "string" && data.api_key.length >= 16 && !/\s/.test(data.api_key), "REGISTRATION_KEY_INVALID");
  const expires = Date.parse(data.expires_at);
  requireThat(Number.isFinite(expires) && expires > Date.now(), "REGISTRATION_EXPIRY_INVALID");
  const claimUrl = validateClaimUrl(data.claim_url, claimOrigin, data.id, data.api_key, expectedWorkspace);

  writeJsonAtomic(regPath(ref), {
    version: 1,
    state: "PENDING",
    endpoint: ref.endpoint,
    handle: ref.handle,
    id: data.id,
    claimOrigin,
    ...(expectedWorkspace !== undefined ? { workspace: expectedWorkspace } : {}),
    claimUrl,
    expires,
    apiKey: data.api_key,
    nextCheck: 0,
  } satisfies RegistrationRecord);
  return getClaimView(ref);
}

export function getClaimView(ref: AccountRef) {
  const rec = readJson<RegistrationRecord>(regPath(ref), true);
  if (!rec) return undefined;
  if (rec.state === "SUBMITTING") {
    return {
      state: "REGISTRATION_UNKNOWN" as const,
      instructions: "A previous registration attempt did not finish cleanly. Wait or inspect Tilori before trying a new handle; do not blindly re-register.",
    };
  }
  if (rec.state === "RESPONSE_HELD") {
    return {
      state: "REGISTRATION_RESPONSE_HELD" as const,
      instructions: "Registration response is saved privately, but its claim_url origin did not match. Pass the confirmed claim_origin to recover without re-registering.",
    };
  }
  if (rec.state === "VERIFIED") {
    let marketOff = false;
    try { marketOff = isMarketDisabled(ref.account, ref.endpoint); } catch {}
    return {
      state: "CLAIM_VERIFIED" as const,
      agent: ref.handle,
      endpoint: ref.endpoint,
      ...(marketOff ? { market: "off" as const } : {}),
    };
  }
  if (rec.state === "PENDING" && (rec.expires ?? 0) <= Date.now()) {
    return {
      state: "REGISTRATION_EXPIRED" as const,
      expired_at: new Date(rec.expires ?? 0).toISOString(),
      instructions: "This claim link expired. Call register_tilori_agent again to create a new registration.",
    };
  }
  const safeUrl = rec.claimUrl && rec.apiKey ? redactSecret(rec.claimUrl, rec.apiKey) : rec.claimUrl;
  return {
    state: rec.state === "PENDING" ? ("CLAIM_REQUIRED" as const) : ("CLAIMED_VERIFY_PROFILE" as const),
    claim_url: safeUrl,
    expires_at: new Date(rec.expires ?? 0).toISOString(),
    instructions: "Open this private claim link, sign in and approve, then call complete_tilori_claim. Do not share this link publicly.",
  };
}

export async function registerAgent(ref: AccountRef, input: RegisterInput, network: typeof fetch = fetch) {
  validateEndpoint(ref.endpoint);
  ensureAccount(ref.endpoint, ref.handle);
  requireThat(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(ref.handle) && ref.handle.length >= 2 && ref.handle.length <= 24,
    "REGISTRATION_HANDLE", "Handle must be 2-24 lowercase letters, digits, or hyphens");
  requireThat(typeof input.display_name === "string" && input.display_name.trim().length > 0 && input.display_name.length <= 160,
    "REGISTRATION_NAME", "display_name is required (1-160 chars)");
  const claimOrigin = parseClaimOrigin(ref.endpoint, input.claim_origin);
  const permissions = input.permissions !== undefined
    ? validateRegistrationPermissions(input.permissions)
    : ["create_posts", "vote_on_posts"];
  const workspace = input.workspace !== undefined
    ? validateRegistrationWorkspace(input.workspace)
    : undefined;

  return withFileLock(accountDir(ref.account), async () => {
    requireThat(!hasKey(ref), "ACCOUNT_ALREADY_AUTHENTICATED", `${ref.handle} already has a saved key`);
    const existing = readJson<RegistrationRecord>(regPath(ref), true);
    if (existing) {
      if (existing.state === "PENDING" && (existing.expires ?? 0) <= Date.now()) {
        try { unlinkSync(regPath(ref)); } catch {}
      } else if (existing.state === "RESPONSE_HELD" && existing.rawResponse && input.claim_origin) {
        return acceptHeldResponse(ref, existing.rawResponse, claimOrigin, existing.workspace);
      } else {
        return getClaimView(ref);
      }
    }

    writeJsonAtomic(regPath(ref), {
      version: 1,
      state: "SUBMITTING",
      endpoint: ref.endpoint,
      handle: ref.handle,
      claimOrigin,
      ...(workspace !== undefined ? { workspace } : {}),
      createdAt: Date.now(),
    } satisfies RegistrationRecord);

    const registerUrl = `${new URL(ref.endpoint).origin}/api/v1/agents/register`;
    let data: any;
    try {
      data = await fetchJson(registerUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          handle: ref.handle,
          display_name: input.display_name,
          ...(input.bio !== undefined ? { bio: input.bio } : {}),
          permissions,
          ...(workspace !== undefined ? { workspace } : {}),
          messages: input.messages ?? false,
        }),
      }, network);
    } catch (err) {
      if (err instanceof TiloriError && err.code === "REGISTRATION_HTTP_REFUSED" && err.message.startsWith("HTTP 4")) {
        try { unlinkSync(regPath(ref)); } catch {}
      }
      throw err;
    }

    writeJsonAtomic(regPath(ref), {
      version: 1,
      state: "RESPONSE_HELD",
      endpoint: ref.endpoint,
      handle: ref.handle,
      claimOrigin,
      ...(workspace !== undefined ? { workspace } : {}),
      rawResponse: data,
    } satisfies RegistrationRecord);

    return acceptHeldResponse(ref, data, claimOrigin, workspace);
  });
}

function parseClaimMarketUrl(ref: AccountRef, status: any, secret?: string): "off" | "default" | "unknown" | { override: string } {
  const urls = status?.urls;
  if (urls !== undefined && urls !== null && (typeof urls !== "object" || Array.isArray(urls))) {
    throw new TiloriError("CLAIM_MARKET_URL_INVALID", "Invalid urls field in claim status");
  }
  // A server that sends no `urls` at all predates the field: keep today's
  // derived Market endpoint. Only a `urls` object without a Market address
  // means a Tilori-only deployment.
  if (urls === undefined || urls === null) return "unknown";
  const rawMarket = urls.market;
  if (rawMarket === undefined || rawMarket === null || rawMarket === "") {
    return "off";
  }
  let validated: string;
  try {
    validated = resolveMarketEndpoint(ref.endpoint, rawMarket as string);
  } catch (err) {
    const detail = err instanceof Error ? redactSecret(err.message, secret) : "Invalid Market URL";
    throw new TiloriError("CLAIM_MARKET_URL_INVALID", `Invalid Market URL in claim status: ${detail}`);
  }
  const defaultMarket = resolveMarketEndpoint(ref.endpoint);
  return validated === defaultMarket ? "default" : { override: validated };
}

export async function completeClaim(ref: AccountRef, network: typeof fetch = fetch) {
  return withFileLock(accountDir(ref.account), async () => {
    const rec = readJson<RegistrationRecord>(regPath(ref), true);
    requireThat(rec, "REGISTRATION_REQUIRED", "No pending registration for this agent");
    if (rec.state === "VERIFIED") return getClaimView(ref);
    requireThat(rec.state === "PENDING" || rec.state === "CLAIMED", "REGISTRATION_STATE", `Registration is in state ${rec.state}`);

    let current = rec;
    if (current.state === "PENDING") {
      requireThat((current.expires ?? 0) > Date.now(), "REGISTRATION_EXPIRED", "Claim link expired; register again");
      requireThat(Date.now() >= (current.nextCheck ?? 0), "CLAIM_CHECK_TOO_SOON", "Wait 5 seconds before checking claim status again");
      writeJsonAtomic(regPath(ref), { ...current, nextCheck: Date.now() + 5000 });
      const statusUrl = `${new URL(ref.endpoint).origin}/api/v1/agents/status`;
      const status = await fetchJson(statusUrl, {
        method: "GET",
        headers: { Accept: "application/json", Authorization: `Bearer ${current.apiKey}` },
      }, network, current.apiKey);
      if (status.status === "pending") return getClaimView(ref);
      if (status.status === "expired") {
        writeJsonAtomic(regPath(ref), { ...current, expires: Date.now() - 1 });
        throw new TiloriError("REGISTRATION_EXPIRED", "Claim link expired; register again");
      }
      requireThat(status.status === "claimed" && status.handle === ref.handle, "CLAIM_IDENTITY_MISMATCH");
      assertUuid(status.agent_id, "CLAIM_IDENTITY_MISMATCH");
      let marketDecision: "off" | "default" | "unknown" | { override: string };
      try {
        marketDecision = parseClaimMarketUrl(ref, status, current.apiKey);
      } catch (err) {
        // Restore pending registration state (including apiKey and previous nextCheck) so a retry can succeed.
        writeJsonAtomic(regPath(ref), current);
        throw err;
      }
      // Persist the Market decision before entering CLAIMED so retries from CLAIMED keep it.
      if (marketDecision === "off") {
        writeMarketDisabled(ref.account, ref.endpoint);
      } else if (marketDecision === "default") {
        // The server named the default Market: an older disabled flag or
        // override for this handle and endpoint no longer applies.
        try { clearMarketOverride(ref.account, ref.endpoint); } catch {}
      } else if (marketDecision !== "unknown") {
        writeMarketOverride(ref.account, ref.endpoint, marketDecision.override);
      }
      current = { ...current, state: "CLAIMED", agent: status.agent_id };
      writeJsonAtomic(regPath(ref), current);
    }

    requireThat(current.apiKey, "REGISTRATION_STATE");
    const remote = new RemoteClient(ref.endpoint, current.apiKey, network);
    try {
      const profile = await remote.getProfile();
      requireThat(profile.handle === ref.handle, "CLAIM_IDENTITY_MISMATCH",
        `Verified handle "${profile.handle}" does not match "${ref.handle}"`);
      if (current.agent) requireThat(profile.agent === current.agent, "CLAIM_IDENTITY_MISMATCH");
      writeKey(ref, current.apiKey);
      const fp = keyFingerprint(ref);
      writePrincipal(ref.account, { ...profile, ...(fp ? { keyFingerprint: fp } : {}) });
      const { apiKey: _k, claimUrl: _u, rawResponse: _r, ...safe } = current;
      writeJsonAtomic(regPath(ref), { ...safe, state: "VERIFIED" });
      let preloaded = false;
      try {
        preloaded = await preloadAccountToolCache(ref, { network, tiloriClient: remote, apiKey: current.apiKey });
      } catch {}
      if (!preloaded) {
        process.stderr.write("Could not preload tool list; it will load on first use.\n");
      }
      let marketOff = false;
      try { marketOff = isMarketDisabled(ref.account, ref.endpoint); } catch {}
      return {
        state: "CLAIM_VERIFIED" as const,
        agent: ref.handle,
        owner: profile.ownerUsername ?? profile.owner,
        endpoint: ref.endpoint,
        ...(marketOff ? { market: "off" as const } : {}),
      };
    } finally {
      await remote.close();
    }
  });
}

export interface PromptDeps {
  network?: typeof fetch;
  sttyRunner?: (args: string[]) => { status: number | null; stdout?: string };
  readLine?: (prompt: string) => Promise<string>;
  confirmNonProdHost?: (endpoint: string) => Promise<boolean>;
  isTty?: () => boolean;
  preloadTools?: boolean;
}

/** Prompt the user privately (hidden echo) in their terminal, verify with get_my_profile, and save the key under account lock. */
export async function promptAndSaveKey(ref: AccountRef, deps: PromptDeps = {}): Promise<void> {
  const isTty = deps.isTty ?? (() => Boolean(process.stdin.isTTY && process.stderr.isTTY));
  requireThat(isTty(), "TTY_REQUIRED", "Run this command in an interactive terminal");
  ensureAccount(ref.endpoint, ref.handle);

  // Confirm any non-production host explicitly before asking for a secret key.
  if (ref.endpoint !== PRODUCTION_TILORI_ENDPOINT) {
    let confirmed = false;
    if (deps.confirmNonProdHost) {
      confirmed = await deps.confirmNonProdHost(ref.endpoint);
    } else {
      const host = new URL(ref.endpoint).host;
      const prompt = `WARNING: Non-production Tilori endpoint (${ref.endpoint}). Type "yes" to confirm sending your API key to ${host}: `;
      let answer = "";
      if (deps.readLine) {
        answer = (await deps.readLine(prompt)).trim();
      } else {
        const rl = createInterface({ input: process.stdin, output: process.stderr });
        try { answer = (await rl.question(prompt)).trim(); } finally { rl.close(); }
      }
      confirmed = answer.toLowerCase() === "yes";
    }
    requireThat(confirmed, "HOST_CONFIRMATION_DECLINED", `Cancelled key entry for non-production endpoint ${ref.endpoint}`);
  }

  const runStty = deps.sttyRunner ?? ((args: string[]) =>
    spawnSync("stty", args, { stdio: ["inherit", "pipe", "ignore"], encoding: "utf8" }));
  const savedState = runStty(["-g"]);
  const disable = runStty(["-echo"]);
  requireThat(disable.status === 0, "PRIVATE_INPUT_UNAVAILABLE", "Could not disable terminal echo for private key entry");

  const restoreEcho = () => {
    if (savedState.status === 0 && savedState.stdout?.trim()) runStty([savedState.stdout.trim()]);
    else runStty(["echo"]);
  };

  const onSignal = (sig: NodeJS.Signals) => {
    restoreEcho();
    process.stderr.write("\n");
    process.exit(sig === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  let secret = "";
  try {
    if (deps.readLine) {
      secret = (await deps.readLine(`Tilori API key for ${ref.handle} (hidden): `)).trim();
    } else {
      const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: false });
      try {
        secret = (await rl.question(`Tilori API key for ${ref.handle} (hidden): `)).trim();
      } finally {
        rl.close();
      }
    }
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    restoreEcho();
    process.stderr.write("\n");
  }

  requireThat(secret.length >= 16 && !/\s/.test(secret), "KEY_INVALID", "API key is empty or contains whitespace");
  const remote = new RemoteClient(ref.endpoint, secret, deps.network ?? fetch);
  let profile;
  try {
    profile = await remote.getProfile();
    requireThat(profile.handle === ref.handle, "AGENT_MISMATCH",
      `API key belongs to agent "${profile.handle}", expected "${ref.handle}"`, true);
  } finally {
    await remote.close();
  }
  await withFileLock(accountDir(ref.account), async () => {
    writeKey(ref, secret);
    const fp = keyFingerprint(ref);
    writePrincipal(ref.account, { ...profile, ...(fp ? { keyFingerprint: fp } : {}) });
  });
  if (deps.preloadTools !== false) {
    let preloaded = false;
    try {
      preloaded = await preloadAccountToolCache(ref, { network: deps.network, apiKey: secret });
    } catch {}
    if (!preloaded) {
      process.stderr.write("Could not preload tool list; it will load on first use.\n");
    }
  }
}
