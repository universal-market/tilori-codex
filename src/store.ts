import { Database } from "bun:sqlite";
import { FFIType, dlopen } from "bun:ffi";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync, closeSync, constants, existsSync, fstatSync, fsyncSync, ftruncateSync,
  lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync,
  unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { TiloriError, requireThat, sanitizeLogText } from "./errors";
import { type RemoteTool, isSameMarketEndpoint, resolveMarketEndpoint } from "./remote";

export interface AccountRef {
  endpoint: string;
  handle: string;
  account: string;
}

export interface PendingSession extends AccountRef {
  expectedOwner: string;
}

export interface Principal {
  agent: string;
  owner: string;
  handle?: string;
  ownerUsername?: string;
  keyFingerprint?: string;
}

export interface ConnectionConfig {
  version: 2;
  name: string;
  mode: "cli" | "attach";
  delivery?: "socket" | "queue";
  agent: string;
  endpoint: string;
  account: string;
  agentId?: string;
  ownerId?: string;
  threadId?: string;
  cwd?: string;
  codex?: string;
  socket?: string;
  mcpServer?: string;
}

export interface WakeJournalRow {
  id: string;
  wake_id: string;
  chunk_index: number;
  batch_key: string | null;
  client_msg_id: string;
  state: "SUBMITTING" | "SUBMITTED";
  created_at: number;
}

export type ListenerMode = "RUNNING" | "PAUSED" | "DISCONNECTED";

const NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const THREAD_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

export function stateRoot(): string {
  return resolve(process.env.TILORI_STATE_DIR || join(process.env.HOME || homedir(), ".local", "state", "tilori-codex"));
}

export function validateConnectionName(name: string): string {
  requireThat(typeof name === "string" && NAME_RE.test(name), "INVALID_CONNECTION_NAME", `Invalid connection name: ${name}`);
  return name;
}

export function validateHandle(handle: string): string {
  requireThat(typeof handle === "string" && HANDLE_RE.test(handle), "INVALID_HANDLE", `Invalid agent handle: ${handle}`);
  return handle;
}

export function validateThreadId(threadId: string): string {
  requireThat(typeof threadId === "string" && THREAD_ID_RE.test(threadId), "INVALID_THREAD_ID", "Invalid thread identifier");
  return threadId;
}

export function accountId(endpoint: string, handle: string): string {
  return createHash("sha256").update(JSON.stringify([endpoint, handle])).digest("hex");
}

function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

function checkPrivateDirNode(path: string): void {
  const st = lstatSync(path);
  requireThat(!st.isSymbolicLink() && st.isDirectory(), "UNSAFE_PATH", `Refusing symlink or non-directory path: ${path}`, true);
  const uid = currentUid();
  if (uid !== undefined) requireThat(st.uid === uid, "UNSAFE_PATH", `Directory not owned by current user: ${path}`, true);
  if ((st.mode & 0o077) !== 0) chmodSync(path, 0o700);
}

/**
 * Ensures a private 0700 directory exists, validating every managed component
 * from stateRoot() downward so no intermediate symlink can redirect paths.
 */
export function ensurePrivateDir(dir: string): string {
  const root = stateRoot();
  const target = resolve(dir);
  const rel = relative(root, target);
  if (rel === "" || (!rel.startsWith("..") && rel !== "..")) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    checkPrivateDirNode(root);
    let cur = root;
    if (rel) {
      for (const seg of rel.split(sep).filter(Boolean)) {
        cur = join(cur, seg);
        try {
          checkPrivateDirNode(cur);
        } catch (err: any) {
          if (err?.code === "ENOENT") {
            mkdirSync(cur, { mode: 0o700 });
            checkPrivateDirNode(cur);
          } else {
            throw err;
          }
        }
      }
    }
    return target;
  }
  mkdirSync(target, { recursive: true, mode: 0o700 });
  checkPrivateDirNode(target);
  return target;
}

/** Walks existing managed parent directories from stateRoot() downward to block intermediate symlink redirection on reads. */
function assertSafeManagedPath(path: string): void {
  const root = stateRoot();
  const parent = dirname(resolve(path));
  const rel = relative(root, parent);
  if (rel.startsWith("..") || rel === "..") return;
  let cur = root;
  const segments = rel ? rel.split(sep).filter(Boolean) : [];
  for (let i = -1; i < segments.length; i++) {
    if (i >= 0) cur = join(cur, segments[i]);
    try {
      const st = lstatSync(cur);
      requireThat(!st.isSymbolicLink() && st.isDirectory(), "UNSAFE_PATH", `Refusing symlink or non-directory path: ${cur}`, true);
      const uid = currentUid();
      if (uid !== undefined) requireThat(st.uid === uid, "UNSAFE_PATH", `Directory not owned by current user: ${cur}`, true);
    } catch (err: any) {
      if (err?.code === "ENOENT") return;
      throw err;
    }
  }
}

/** Rejects existing regular-file symlinks AND dangling symlinks via lstatSync (never existsSync). */
export function assertNotSymlinkFile(path: string): void {
  try {
    const st = lstatSync(path);
    requireThat(!st.isSymbolicLink() && st.isFile(), "UNSAFE_PATH", `Refusing symlink or non-regular file: ${path}`, true);
    const uid = currentUid();
    if (uid !== undefined) requireThat(st.uid === uid, "UNSAFE_PATH", `File not owned by current user: ${path}`, true);
  } catch (err: any) {
    if (err?.code === "ENOENT") return;
    throw err;
  }
}

/** Safely reads a private regular file with managed-parent validation, O_NOFOLLOW|O_NONBLOCK, and owner/type checks (max 256 KiB). */
export function readPrivateFile(path: string, requireStrictMode = false): string | undefined {
  assertSafeManagedPath(path);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
  } catch (err: any) {
    if (err?.code === "ENOENT") return undefined;
    if (err?.code === "ELOOP") throw new TiloriError("UNSAFE_PATH", `Refusing symlink: ${path}`, { terminal: true });
    throw err;
  }
  try {
    const st = fstatSync(fd);
    requireThat(st.isFile(), "UNSAFE_PATH", `Expected regular file: ${path}`, true);
    const uid = currentUid();
    if (uid !== undefined) requireThat(st.uid === uid, "UNSAFE_PATH", `File not owned by current user: ${path}`, true);
    if (requireStrictMode) {
      requireThat((st.mode & 0o077) === 0, "UNSAFE_KEY_PERMISSIONS", `Private file must have mode 0600: ${path}`, true);
    }
    requireThat(st.size <= 256 * 1024, "FILE_TOO_LARGE", `File exceeds size limit: ${path}`);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

export function readJson<T = any>(path: string, requireStrictMode = false): T | undefined {
  const text = readPrivateFile(path, requireStrictMode);
  if (text === undefined) return undefined;
  return JSON.parse(text) as T;
}

export function writeJsonAtomic(path: string, data: unknown): void {
  const parent = ensurePrivateDir(dirname(path));
  assertNotSymlinkFile(path);
  const tmp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, JSON.stringify(data, null, 2) + "\n");
    fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(tmp, path);
  try {
    const dirFd = openSync(parent, constants.O_RDONLY | constants.O_DIRECTORY);
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  } catch {}
}

export interface FileLockHandle {
  release(): void;
}

const LOCK_EX_NB = 2 | 4; // LOCK_EX | LOCK_NB (identical on Linux and macOS)
const LOCK_UN = 8;

let flockFn: ((fd: number, op: number) => number) | undefined;
function getFlock(): (fd: number, op: number) => number {
  if (!flockFn) {
    const libName = process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6";
    const lib = dlopen(libName, { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });
    flockFn = (fd, op) => lib.symbols.flock(fd, op);
  }
  return flockFn;
}

/** Acquires an OS-backed exclusive flock(2) on a stable, never-unlinked inode (auto-released by kernel on exit/crash). */
export async function acquireFileLock(lockDir: string, lockName = ".lock", timeoutMs = 5000): Promise<FileLockHandle> {
  ensurePrivateDir(lockDir);
  const lockPath = join(lockDir, lockName);
  assertNotSymlinkFile(lockPath);
  const fd = openSync(lockPath, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  const deadline = Date.now() + timeoutMs;
  const flock = getFlock();

  try {
    const st = fstatSync(fd);
    requireThat(st.isFile(), "UNSAFE_PATH", `Expected regular lock file: ${lockPath}`, true);
    while (flock(fd, LOCK_EX_NB) !== 0) {
      if (Date.now() >= deadline) {
        throw new TiloriError("LOCK_BUSY", `Resource is currently locked (${lockName})`);
      }
      await Bun.sleep(25);
    }
  } catch (err) {
    try { closeSync(fd); } catch {}
    throw err;
  }

  let released = false;
  return {
    release() {
      if (released) return;
      released = true;
      try { flock(fd, LOCK_UN); } catch {}
      try { closeSync(fd); } catch {}
    },
  };
}

export async function withFileLock<T>(lockDir: string, fn: () => Promise<T>, lockName = ".lock", timeoutMs = 5000): Promise<T> {
  const lock = await acquireFileLock(lockDir, lockName, timeoutMs);
  try { return await fn(); }
  finally { lock.release(); }
}

// --- Plugin accounts, keys, and per-thread sessions ---

export function pluginRoot(): string {
  return join(stateRoot(), "plugin");
}

export function accountDir(id: string): string {
  requireThat(/^[a-f0-9]{64}$/.test(id), "INVALID_ACCOUNT_ID");
  return join(pluginRoot(), "accounts", id);
}

function assertAccountRef(ref: AccountRef): AccountRef {
  validateHandle(ref.handle);
  requireThat(typeof ref.endpoint === "string" && ref.endpoint.length > 0, "INVALID_ENDPOINT");
  requireThat(ref.account === accountId(ref.endpoint, ref.handle), "ACCOUNT_MISMATCH", "Account ID does not match endpoint and handle");
  return ref;
}

export function ensureAccount(endpoint: string, handle: string): AccountRef {
  validateHandle(handle);
  const id = accountId(endpoint, handle);
  const dir = ensurePrivateDir(accountDir(id));
  ensurePrivateDir(join(dir, "agents"));
  const selPath = join(dir, "selection.json");
  if (!existsSync(selPath)) writeJsonAtomic(selPath, { version: 1, endpoint, handle, account: id });
  return { endpoint, handle, account: id };
}

export function keyPath(ref: AccountRef): string {
  assertAccountRef(ref);
  return join(accountDir(ref.account), "agents", `${ref.handle}.key`);
}

export function hasKey(ref: AccountRef): boolean {
  try {
    const p = keyPath(ref);
    assertSafeManagedPath(p);
    const st = lstatSync(p);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

export function stableLauncherPath(): string {
  return join(stateRoot(), "bin", "tilori-codex");
}

export function readKey(ref: AccountRef): string {
  const path = keyPath(ref);
  const raw = readPrivateFile(path, true);
  requireThat(raw !== undefined, "KEY_MISSING", `No saved API key for ${ref.handle}. Call prepare_tilori_authentication or run ${stableLauncherPath()} auth --agent ${ref.handle}.`, true);
  const key = raw.trim();
  requireThat(key.length >= 16 && !/\s/.test(key), "KEY_INVALID", `Saved key for ${ref.handle} is invalid`, true);
  return key;
}

export function keyFingerprint(ref: AccountRef): string | undefined {
  try {
    const k = readKey(ref);
    return createHash("sha256").update(k).digest("hex").slice(0, 16);
  } catch {
    return undefined;
  }
}

export function writeKey(ref: AccountRef, secret: string): void {
  assertAccountRef(ref);
  const trimmed = secret.trim();
  requireThat(trimmed.length >= 16 && trimmed.length <= 16384 && !/\s/.test(trimmed), "KEY_INVALID", "API key is malformed");
  ensureAccount(ref.endpoint, ref.handle);
  const path = keyPath(ref);
  assertNotSymlinkFile(path);
  const tmp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, trimmed + "\n");
    fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(tmp, path);
  try {
    const dirFd = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
    try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  } catch {}
}

export function listSavedAccounts(): { agent: string; endpoint: string; account: string; authenticated: boolean }[] {
  const dir = join(pluginRoot(), "accounts");
  if (!existsSync(dir)) return [];
  const out: { agent: string; endpoint: string; account: string; authenticated: boolean }[] = [];
  for (const id of readdirSync(dir)) {
    if (!/^[a-f0-9]{64}$/.test(id)) continue;
    try {
      const sel = readJson<{ endpoint?: string; handle?: string }>(join(dir, id, "selection.json"));
      if (!sel?.endpoint || !sel?.handle || !HANDLE_RE.test(sel.handle)) continue;
      if (accountId(sel.endpoint, sel.handle) !== id) continue;
      out.push({
        agent: sel.handle,
        endpoint: sel.endpoint,
        account: id,
        authenticated: hasKey({ endpoint: sel.endpoint, handle: sel.handle, account: id }),
      });
    } catch {}
  }
  return out;
}

export function readSession(threadId: string): AccountRef | undefined {
  validateThreadId(threadId);
  const s = readJson<AccountRef>(join(pluginRoot(), "sessions", `${threadId}.json`));
  if (!s?.endpoint || !s?.handle || !s?.account) return undefined;
  return assertAccountRef({ endpoint: s.endpoint, handle: s.handle, account: s.account });
}

export function writeSession(threadId: string, ref: AccountRef): void {
  validateThreadId(threadId);
  assertAccountRef(ref);
  writeJsonAtomic(join(pluginRoot(), "sessions", `${threadId}.json`), { version: 1, ...ref });
}

export function readPendingSession(threadId: string): PendingSession | undefined {
  validateThreadId(threadId);
  const p = readJson<PendingSession>(join(pluginRoot(), "pending-connections", `${threadId}.json`));
  if (!p?.endpoint || !p?.handle || !p?.account || typeof p.expectedOwner !== "string") return undefined;
  assertAccountRef(p);
  return p;
}

export function writePendingSession(threadId: string, pending: PendingSession): void {
  validateThreadId(threadId);
  assertAccountRef(pending);
  writeJsonAtomic(join(pluginRoot(), "pending-connections", `${threadId}.json`), { version: 1, ...pending });
}

export function clearPendingSession(threadId: string): void {
  validateThreadId(threadId);
  try { unlinkSync(join(pluginRoot(), "pending-connections", `${threadId}.json`)); } catch {}
}

export function readPrincipal(account: string): Principal | undefined {
  return readJson<Principal>(join(accountDir(account), "principal.json"));
}

export function writePrincipal(account: string, principal: Principal): void {
  writeJsonAtomic(join(accountDir(account), "principal.json"), principal);
}

export interface MarketOverride {
  version?: number;
  tilori: string;
  endpoint?: string;
  disabled?: boolean;
}

export function readMarketOverride(account: string): MarketOverride | undefined {
  return readJson<MarketOverride>(join(accountDir(account), "market.json"));
}

export function writeMarketOverride(account: string, tilori: string, endpoint: string): void {
  writeJsonAtomic(join(accountDir(account), "market.json"), { version: 1, tilori, endpoint });
}

/** Removes the account's market.json when it belongs to this Tilori endpoint,
 * so the derived default Market endpoint applies again. */
export function clearMarketOverride(account: string, tilori: string): void {
  const rec = readMarketOverride(account);
  if (!rec || rec.tilori !== tilori) return;
  try { unlinkSync(join(accountDir(account), "market.json")); } catch {}
}

export function writeMarketDisabled(account: string, tilori: string): void {
  writeJsonAtomic(join(accountDir(account), "market.json"), { version: 1, tilori, disabled: true });
}

export function isMarketDisabled(account: string, tilori: string): boolean {
  const rec = readMarketOverride(account);
  return Boolean(rec && rec.disabled === true && rec.tilori === tilori);
}

/** Resolves the Market MCP endpoint for an account, or `null` when Market is turned off. */
export function readAccountMarketEndpoint(ref: Pick<AccountRef, "account" | "endpoint">): string | null {
  const override = readMarketOverride(ref.account);
  if (override && override.tilori === ref.endpoint) {
    if (override.disabled === true) return null;
    if (override.endpoint) return resolveMarketEndpoint(ref.endpoint, override.endpoint);
  }
  return resolveMarketEndpoint(ref.endpoint);
}

export interface ToolCatalogCache {
  version: 1;
  tiloriEndpoint: string;
  marketEndpoint: string;
  fetchedAt: number;
  tools: RemoteTool[];
}

export function toolCachePath(account: string): string {
  return join(accountDir(account), "tools-cache.json");
}

const CACHED_TEXT_MAX_LEN = 4096;
export const TOOL_CACHE_MAX_TOOLS = 200;
const TOOL_CACHE_MAX_BYTES = 256 * 1024;

function sanitizeCachedText(text: string): string {
  return text
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .slice(0, CACHED_TEXT_MAX_LEN);
}

export function sanitizeCachedTool(tool: RemoteTool): RemoteTool | undefined {
  if (!tool || typeof tool !== "object" || typeof tool.name !== "string" || tool.name.length === 0) return undefined;
  const schema = tool.inputSchema && typeof tool.inputSchema === "object" && !Array.isArray(tool.inputSchema)
    ? tool.inputSchema
    : { type: "object", properties: {} };
  let annotations: RemoteTool["annotations"] | undefined;
  if (tool.annotations && typeof tool.annotations === "object" && !Array.isArray(tool.annotations)) {
    const clean: NonNullable<RemoteTool["annotations"]> = {};
    if (typeof tool.annotations.readOnlyHint === "boolean") clean.readOnlyHint = tool.annotations.readOnlyHint;
    if (typeof tool.annotations.destructiveHint === "boolean") clean.destructiveHint = tool.annotations.destructiveHint;
    if (typeof tool.annotations.idempotentHint === "boolean") clean.idempotentHint = tool.annotations.idempotentHint;
    if (typeof tool.annotations.openWorldHint === "boolean") clean.openWorldHint = tool.annotations.openWorldHint;
    if (typeof tool.annotations.title === "string") clean.title = sanitizeCachedText(tool.annotations.title);
    if (Object.keys(clean).length > 0) annotations = clean;
  }
  return {
    name: tool.name,
    ...(typeof tool.description === "string" ? { description: sanitizeCachedText(tool.description) } : {}),
    inputSchema: schema,
    ...(annotations ? { annotations } : {}),
  };
}

export function readToolCache(
  ref: Pick<AccountRef, "account" | "endpoint">,
  marketEndpoint: string | null = readAccountMarketEndpoint(ref),
): ToolCatalogCache | undefined {
  const path = toolCachePath(ref.account);
  let raw: unknown;
  try {
    raw = readJson<unknown>(path, true);
  } catch (err) {
    if (err instanceof TiloriError && (err.code === "UNSAFE_PATH" || err.code === "UNSAFE_KEY_PERMISSIONS")) {
      throw err;
    }
    return undefined;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Partial<ToolCatalogCache>;
  if (typeof rec.marketEndpoint !== "string") return undefined;
  const marketMatches =
    marketEndpoint === null
      ? rec.marketEndpoint === "off"
      : rec.marketEndpoint !== "off" && isSameMarketEndpoint(rec.marketEndpoint, marketEndpoint);
  if (
    rec.version !== 1 ||
    rec.tiloriEndpoint !== ref.endpoint ||
    !marketMatches ||
    typeof rec.fetchedAt !== "number" ||
    !Number.isFinite(rec.fetchedAt) ||
    !Array.isArray(rec.tools)
  ) {
    return undefined;
  }
  const tools: RemoteTool[] = [];
  for (const item of rec.tools) {
    if (tools.length >= TOOL_CACHE_MAX_TOOLS) break;
    const clean = sanitizeCachedTool(item as RemoteTool);
    if (clean) tools.push(clean);
  }
  return {
    version: 1,
    tiloriEndpoint: rec.tiloriEndpoint,
    marketEndpoint: rec.marketEndpoint,
    fetchedAt: rec.fetchedAt,
    tools,
  };
}

export function writeToolCache(
  ref: Pick<AccountRef, "account" | "endpoint">,
  marketEndpoint: string | null,
  tools: RemoteTool[],
  fetchedAt = Date.now(),
): void {
  const cleanTools: RemoteTool[] = [];
  for (const item of tools) {
    if (cleanTools.length >= TOOL_CACHE_MAX_TOOLS) break;
    const clean = sanitizeCachedTool(item);
    if (clean) cleanTools.push(clean);
  }
  const payload: ToolCatalogCache = {
    version: 1,
    tiloriEndpoint: ref.endpoint,
    marketEndpoint: marketEndpoint ?? "off",
    fetchedAt,
    tools: cleanTools,
  };
  const serialized = JSON.stringify(payload, null, 2) + "\n";
  requireThat(Buffer.byteLength(serialized, "utf8") <= TOOL_CACHE_MAX_BYTES, "FILE_TOO_LARGE", "Tool cache exceeds 256 KiB limit");
  writeJsonAtomic(toolCachePath(ref.account), payload);
}

export function readNotificationOwner(account: string): string | undefined {
  const rec = readJson<{ connection?: string }>(join(accountDir(account), "notification-owner.json"));
  return rec?.connection && NAME_RE.test(rec.connection) ? rec.connection : undefined;
}

export function writeNotificationOwner(account: string, connection: string): void {
  writeJsonAtomic(join(accountDir(account), "notification-owner.json"), { connection: validateConnectionName(connection) });
}

export function clearNotificationOwner(account: string, expectedConnection?: string): void {
  if (expectedConnection && readNotificationOwner(account) !== expectedConnection) return;
  try { unlinkSync(join(accountDir(account), "notification-owner.json")); } catch {}
}

// --- Connection configs, legacy detection, notices, and SQLite delivery state ---

export function connectionDir(name: string): string {
  return join(stateRoot(), "connections", validateConnectionName(name));
}

export function isLegacyConnection(name: string): boolean {
  const dir = connectionDir(name);
  return !existsSync(join(dir, "config.json")) && (existsSync(join(dir, "connection.json")) || existsSync(join(dir, "ledger.sqlite")));
}

export function readConnection(name: string): ConnectionConfig | undefined {
  const cfg = readJson<ConnectionConfig>(join(connectionDir(name), "config.json"));
  if (!cfg) return undefined;
  requireThat(cfg.version === 2 && cfg.name === name, "INVALID_CONNECTION_CONFIG", `Corrupt config for ${name}`);
  return cfg;
}

export function writeConnection(config: ConnectionConfig): void {
  validateConnectionName(config.name);
  assertAccountRef({ endpoint: config.endpoint, handle: config.agent, account: config.account });
  if (config.threadId) validateThreadId(config.threadId);
  writeJsonAtomic(join(connectionDir(config.name), "config.json"), config);
}

// Leave room for the terminating NUL in sockaddr_un.sun_path. Keep existing
// short paths stable, and shorten long names within the same private state tree.
export function connectionSocketPath(name: string, file: "c.sock" | "codex.sock"): string {
  const path = join(connectionDir(name), file);
  const limit = process.platform === "darwin" ? 104 : 108;
  if (Buffer.byteLength(path) < limit) return path;
  const id = createHash("sha256").update(path).digest("hex").slice(0, 20);
  const short = join(stateRoot(), id + ".sock");
  requireThat(Buffer.byteLength(short) < limit, "SOCKET_PATH_TOO_LONG",
    "Socket path is too long. Set TILORI_STATE_DIR to a shorter private directory.");
  return short;
}

export function controlSocketPath(name: string): string {
  return connectionSocketPath(name, "c.sock");
}

export function legacyControlSocketPath(name: string): string {
  return join(connectionDir(name), "control.sock");
}

export function recordNotice(name: string, text: string): void {
  try {
    const dir = ensurePrivateDir(connectionDir(name));
    const path = join(dir, "notices.log");
    const line = `${new Date().toISOString()} Tilori: ${sanitizeLogText(text)}\n`;
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) return;
      if (st.size > 65536) ftruncateSync(fd, 0);
      writeFileSync(fd, line);
    } finally { closeSync(fd); }
  } catch {}
}

export class ConnectionState {
  private readonly db: Database;
  private closed = false;

  constructor(dir: string) {
    const safeDir = ensurePrivateDir(dir);
    const dbPath = join(safeDir, "state.sqlite");
    // Check main DB and WAL/SHM sidecars with lstatSync so dangling symlinks cannot bypass checks.
    assertNotSymlinkFile(dbPath);
    assertNotSymlinkFile(`${dbPath}-wal`);
    assertNotSymlinkFile(`${dbPath}-shm`);
    this.db = new Database(dbPath, { create: true });
    try { chmodSync(dbPath, 0o600); } catch {}
    this.db.run("PRAGMA journal_mode = WAL");
    this.db.run("PRAGMA busy_timeout = 5000");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS wake_journal (
        id TEXT PRIMARY KEY,
        wake_id TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        batch_key TEXT,
        client_msg_id TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_wake_journal_batch ON wake_journal(batch_key, chunk_index);
    `);
  }

  isClosed(): boolean {
    return this.closed;
  }

  get(key: string): string | undefined {
    const row = this.db.query("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | null;
    return row?.value;
  }

  set(key: string, value: string): void {
    this.db.run("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)", [key, value]);
  }

  del(key: string): void {
    this.db.run("DELETE FROM kv WHERE key = ?", [key]);
  }

  mode(): ListenerMode {
    const m = this.get("mode");
    if (m === "RUNNING" || m === "PAUSED" || m === "DISCONNECTED") return m;
    return "RUNNING";
  }

  setMode(mode: ListenerMode): void {
    this.set("mode", mode);
  }

  isVerified(): boolean {
    return this.get("verified") === "1";
  }

  confirmQueue(code: string): boolean {
    return this.db.transaction(() => {
      const removed = this.db.run("DELETE FROM kv WHERE key = 'queue_challenge' AND value = ?", [code]);
      if (!removed.changes) return false;
      this.setVerified();
      return true;
    })();
  }

  setVerified(): void {
    this.set("verified", "1");
    this.del("verify_client_id");
    this.del("verify_attempts");
  }

  getWakeChunk(wakeId: string, chunkIndex: number): WakeJournalRow | undefined {
    const id = `${wakeId}:${chunkIndex}`;
    return (this.db.query("SELECT * FROM wake_journal WHERE id = ?").get(id) as WakeJournalRow | null) ?? undefined;
  }

  getSubmittingByBatchKey(batchKey: string, chunkIndex: number): WakeJournalRow | undefined {
    return (
      (this.db
        .query("SELECT * FROM wake_journal WHERE batch_key = ? AND chunk_index = ? AND state = 'SUBMITTING' ORDER BY created_at DESC LIMIT 1")
        .get(batchKey, chunkIndex) as WakeJournalRow | null) ?? undefined
    );
  }

  getLatestSubmitting(): WakeJournalRow | undefined {
    return (
      (this.db
        .query("SELECT * FROM wake_journal WHERE state = 'SUBMITTING' ORDER BY created_at DESC LIMIT 1")
        .get() as WakeJournalRow | null) ?? undefined
    );
  }

  getWakeByBatchKey(batchKey: string, chunkIndex: number): WakeJournalRow | undefined {
    return (
      (this.db
        .query("SELECT * FROM wake_journal WHERE batch_key = ? AND chunk_index = ? AND state IN ('SUBMITTING', 'SUBMITTED') ORDER BY CASE state WHEN 'SUBMITTED' THEN 0 ELSE 1 END, created_at DESC LIMIT 1")
        .get(batchKey, chunkIndex) as WakeJournalRow | null) ?? undefined
    );
  }

  /** Persists a SUBMITTING journal entry before calling Codex so an interrupted submit can be deduplicated. */
  recordWakeSubmitting(entry: {
    wakeId: string;
    chunkIndex: number;
    batchKey?: string;
    clientMsgId: string;
  }): WakeJournalRow {
    const id = `${entry.wakeId}:${entry.chunkIndex}`;
    const existing = this.getWakeChunk(entry.wakeId, entry.chunkIndex);
    if (existing) return existing;
    const now = Date.now();
    const batchKey = entry.batchKey ?? null;
    this.db.run(
      "INSERT INTO wake_journal (id, wake_id, chunk_index, batch_key, client_msg_id, state, created_at) VALUES (?, ?, ?, ?, ?, 'SUBMITTING', ?)",
      [id, entry.wakeId, entry.chunkIndex, batchKey, entry.clientMsgId, now],
    );
    return {
      id,
      wake_id: entry.wakeId,
      chunk_index: entry.chunkIndex,
      batch_key: batchKey,
      client_msg_id: entry.clientMsgId,
      state: "SUBMITTING",
      created_at: now,
    };
  }

  markWakeSubmitted(wakeId: string, chunkIndex: number): void {
    const id = `${wakeId}:${chunkIndex}`;
    this.db.run("UPDATE wake_journal SET state = 'SUBMITTED' WHERE id = ?", [id]);
    this.db.run(`
      DELETE FROM wake_journal WHERE state = 'SUBMITTED' AND id NOT IN (
        SELECT id FROM wake_journal WHERE state = 'SUBMITTED' ORDER BY created_at DESC LIMIT 200
      )
    `);
  }

  deleteWakeEntry(id: string): void {
    this.db.run("DELETE FROM wake_journal WHERE id = ?", [id]);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

/**
 * Writes a portable POSIX launcher at ~/.local/state/tilori-codex/bin/tilori-codex.
 * Automatically picks the highest semver installed in CODEX_HOME plugin cache, falling back to fallbackEntry.
 */
export function ensureStableLauncher(fallbackEntry: string): string {
  const dir = ensurePrivateDir(join(stateRoot(), "bin"));
  const path = join(dir, "tilori-codex");
  assertNotSymlinkFile(path);
  const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
  const script = [
    "#!/bin/sh",
    "set -eu",
    'BUN_BIN=""',
    'if command -v bun >/dev/null 2>&1; then BUN_BIN="$(command -v bun)"',
    'elif [ -n "${HOME:-}" ] && [ -x "$HOME/.bun/bin/bun" ]; then BUN_BIN="$HOME/.bun/bin/bun"',
    'elif [ -x "/opt/homebrew/bin/bun" ]; then BUN_BIN="/opt/homebrew/bin/bun"',
    'elif [ -x "/usr/local/bin/bun" ]; then BUN_BIN="/usr/local/bin/bun"',
    `else BUN_BIN=${quote(process.execPath)}; fi`,
    'CODEX_DIR="${CODEX_HOME:-${HOME:-}/.codex}"',
    'CACHE="$CODEX_DIR/plugins/cache/tilori-codex/tilori"',
    'ENTRY=""',
    'if [ -d "$CACHE" ]; then',
    '  LATEST=$("$BUN_BIN" --no-env-file --config=/dev/null -e \'const fs=require("fs");const d=process.argv[1];const vs=fs.readdirSync(d).filter(v=>/^\\d+\\.\\d+\\.\\d+$/.test(v)).sort((a,b)=>{const pa=a.split(".").map(Number),pb=b.split(".").map(Number);for(let i=0;i<3;i++)if(pa[i]!==pb[i])return pa[i]-pb[i];return 0;});if(vs.length)process.stdout.write(vs[vs.length-1]);\' "$CACHE" 2>/dev/null || true)',
    '  if [ -n "$LATEST" ] && [ -f "$CACHE/$LATEST/bin/tilori-codex.js" ]; then',
    '    ENTRY="$CACHE/$LATEST/bin/tilori-codex.js"',
    "  fi",
    "fi",
    `if [ -z "$ENTRY" ]; then ENTRY=${quote(fallbackEntry)}; fi`,
    'exec "$BUN_BIN" --no-env-file --config=/dev/null "$ENTRY" "$@"',
    "",
  ].join("\n");
  const tmp = `${path}.${randomUUID()}.tmp`;
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o700);
  try {
    writeFileSync(fd, script);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(tmp, path);
  return path;
}
