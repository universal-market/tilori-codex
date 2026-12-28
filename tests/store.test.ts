import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MARKET_ENDPOINT_PAIR, sameMarketEndpoint } from "@universal-market/tilori-agent";
import { PRODUCTION_MARKET_ENDPOINT, isProductionMarketEndpoint, isSameMarketEndpoint } from "../src/remote";
import {
  ConnectionState, accountDir, accountId, acquireFileLock, connectionDir, connectionSocketPath, ensureAccount,
  ensurePrivateDir, ensureStableLauncher, hasKey, isLegacyConnection, isMarketDisabled, keyPath,
  listSavedAccounts, readAccountMarketEndpoint, readKey, readMarketOverride, readSession, readToolCache,
  recordNotice, sanitizeCachedTool, toolCachePath, writeKey, writeMarketDisabled, writeMarketOverride,
  writeSession, writeToolCache,
} from "../src/store";

let tmpDir: string;
const prevStateDir = process.env.TILORI_STATE_DIR;

beforeEach(() => {
  tmpDir = mkdtempSync("/tmp/tilori-store-test-");
  process.env.TILORI_STATE_DIR = tmpDir;
});

afterEach(() => {
  if (prevStateDir === undefined) delete process.env.TILORI_STATE_DIR;
  else process.env.TILORI_STATE_DIR = prevStateDir;
  rmSync(tmpDir, { recursive: true, force: true });
});

test("account key storage is private (0600), rejects symlinks and loose perms, and never leaks in listSavedAccounts", () => {
  const endpoint = "https://tilori.ai/mcp/tilori/v1";
  const ref = ensureAccount(endpoint, "alice-bot");
  expect(ref.account).toBe(accountId(endpoint, "alice-bot"));
  expect(hasKey(ref)).toBe(false);

  const secret = "tlr_secret_key_1234567890abcdef";
  writeKey(ref, secret);
  expect(hasKey(ref)).toBe(true);
  expect(readKey(ref)).toBe(secret);
  expect(statSync(keyPath(ref)).mode & 0o777).toBe(0o600);

  // Loose file permissions are rejected on readKey
  chmodSync(keyPath(ref), 0o644);
  expect(() => readKey(ref)).toThrow("mode 0600");
  chmodSync(keyPath(ref), 0o600);

  // Symlink key is rejected on readKey
  const outside = join(tmpDir, "external.key");
  writeFileSync(outside, secret + "\n", { mode: 0o600 });
  rmSync(keyPath(ref));
  symlinkSync(outside, keyPath(ref));
  expect(() => readKey(ref)).toThrow("symlink");

  const saved = listSavedAccounts();
  expect(saved).toHaveLength(1);
  expect(JSON.stringify(saved)).not.toContain(secret);

  // Symlinked intermediate parent directory (agents/) is rejected on reads and hasKey
  const altDir = join(tmpDir, "alt-agents");
  mkdirSync(altDir, { mode: 0o700 });
  writeFileSync(join(altDir, "alice-bot.key"), secret + "\n", { mode: 0o600 });
  rmSync(join(accountDir(ref.account), "agents"), { recursive: true, force: true });
  symlinkSync(altDir, join(accountDir(ref.account), "agents"));
  expect(hasKey(ref)).toBe(false);
  expect(() => readKey(ref)).toThrow("symlink");
});

test("acquireFileLock enforces OS-level exclusive locking on a stable inode", async () => {
  const lockDir = join(tmpDir, "locks");
  const lock1 = await acquireFileLock(lockDir, "test.lock", 200);
  await expect(acquireFileLock(lockDir, "test.lock", 100)).rejects.toThrow("currently locked");
  lock1.release();
  const lock2 = await acquireFileLock(lockDir, "test.lock", 200);
  lock2.release();
});

test("per-thread session isolation validates threadId against path traversal", () => {
  const ep = "https://tilori.ai/mcp/tilori/v1";
  const a = ensureAccount(ep, "agent-a");
  const b = ensureAccount(ep, "agent-b");
  writeSession("00000000-0000-4000-8000-000000000001", a);
  writeSession("00000000-0000-4000-8000-000000000002", b);

  expect(readSession("00000000-0000-4000-8000-000000000001")?.handle).toBe("agent-a");
  expect(readSession("00000000-0000-4000-8000-000000000002")?.handle).toBe("agent-b");

  expect(() => readSession("../../etc/passwd")).toThrow("Invalid thread");
  expect(() => writeSession("../escape", a)).toThrow("Invalid thread");
  expect(() => ensurePrivateDir(join(tmpDir, "sym"))).not.toThrow();
  const sym = join(tmpDir, "dir-link");
  symlinkSync(join(tmpDir, "sym"), sym);
  expect(() => ensurePrivateDir(sym)).toThrow("symlink");
});

test("ConnectionState tracks mode, verification, dedupe journal, legacy DB compatibility, and rejects symlink SQLite files", () => {
  const dir = connectionDir("test-conn");
  const s1 = new ConnectionState(dir);
  expect(s1.mode()).toBe("RUNNING");
  expect(s1.isVerified()).toBe(false);
  s1.setVerified();
  s1.setMode("PAUSED");
  const row0 = s1.recordWakeSubmitting({
    wakeId: "wake-1",
    chunkIndex: 0,
    batchKey: "bk-1",
    clientMsgId: "wake-1:0",
  });
  const row1 = s1.recordWakeSubmitting({
    wakeId: "wake-1",
    chunkIndex: 1,
    batchKey: "bk-1",
    clientMsgId: "wake-1:1",
  });
  expect(row0.state).toBe("SUBMITTING");
  expect(s1.getSubmittingByBatchKey("bk-1", 0)?.client_msg_id).toBe("wake-1:0");
  // Simulate legacy v0.4.0 kv keys & deliveries table existing alongside wake_journal
  s1.set("wake_timestamps", "[123456]");
  s1.set("fast_forward_tilori", "1");
  s1.close();

  const s2 = new ConnectionState(dir);
  expect(s2.mode()).toBe("PAUSED");
  expect(s2.isVerified()).toBe(true);
  expect(s2.getWakeChunk("wake-1", 0)?.state).toBe("SUBMITTING");
  s2.deleteWakeEntry(row0.id);
  expect(s2.getWakeChunk("wake-1", 0)).toBeUndefined();
  s2.markWakeSubmitted("wake-1", 1);
  expect(s2.getWakeChunk("wake-1", 1)?.state).toBe("SUBMITTED");
  expect(s2.getWakeChunk("wake-1", 1)?.batch_key).toBe("bk-1");
  expect(s2.getSubmittingByBatchKey("bk-1", 1)).toBeUndefined();
  expect(s2.getWakeByBatchKey("bk-1", 1)?.state).toBe("SUBMITTED");
  expect(s2.getWakeByBatchKey("bk-1", 1)?.client_msg_id).toBe("wake-1:1");
  expect(row1.id).toBe("wake-1:1");
  s2.close();
  expect(s2.isClosed()).toBe(true);

  // Migration safety: pre-existing DB with SUBMITTED rows having batch_key = NULL opens cleanly
  const migDir = connectionDir("legacy-journal");
  mkdirSync(migDir, { recursive: true, mode: 0o700 });
  const rawDb = new Database(join(migDir, "state.sqlite"), { create: true });
  rawDb.run(`
    CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE wake_journal (
      id TEXT PRIMARY KEY,
      wake_id TEXT NOT NULL,
      chunk_index INTEGER NOT NULL,
      batch_key TEXT,
      client_msg_id TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    INSERT INTO wake_journal (id, wake_id, chunk_index, batch_key, client_msg_id, state, created_at)
    VALUES ('old-wake:0', 'old-wake', 0, NULL, 'old-wake', 'SUBMITTED', 1000);
  `);
  rawDb.close();
  const sMig = new ConnectionState(migDir);
  expect(sMig.getWakeChunk("old-wake", 0)?.state).toBe("SUBMITTED");
  expect(sMig.getWakeByBatchKey("bk-any", 0)).toBeUndefined();
  sMig.close();

  // Legacy v0.1 detection
  const legacyDir = connectionDir("old-v1");
  mkdirSync(legacyDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(legacyDir, "connection.json"), "{}");
  expect(isLegacyConnection("old-v1")).toBe(true);

  // Dangling symlinks on state.sqlite and state.sqlite-wal MUST be rejected via lstatSync
  const symDir = connectionDir("sym-db");
  mkdirSync(symDir, { recursive: true, mode: 0o700 });
  symlinkSync(join(tmpDir, "does-not-exist.sqlite"), join(symDir, "state.sqlite"));
  expect(() => new ConnectionState(symDir)).toThrow("symlink");

  const walDir = connectionDir("sym-wal");
  mkdirSync(walDir, { recursive: true, mode: 0o700 });
  symlinkSync(join(tmpDir, "does-not-exist.wal"), join(walDir, "state.sqlite-wal"));
  expect(() => new ConnectionState(walDir)).toThrow("symlink");

  // Ancestor symlink inside stateRoot() is rejected by ensurePrivateDir
  const realParent = join(tmpDir, "real-parent");
  mkdirSync(realParent, { recursive: true, mode: 0o700 });
  const linkParent = join(tmpDir, "link-parent");
  symlinkSync(realParent, linkParent);
  expect(() => ensurePrivateDir(join(linkParent, "nested", "leaf"))).toThrow("symlink");
});

test("recordNotice writes private notices.log, strips control/bidi chars, and refuses symlinks", () => {
  recordNotice("cli-conn", "Reconnecting\x1b[31m to\u202e Tilori\nautomatically.");
  const logPath = join(connectionDir("cli-conn"), "notices.log");
  const content = readFileSync(logPath, "utf8");
  expect(content).toContain("Tilori: Reconnecting[31m to Tilori automatically.");
  expect(content).not.toContain("\x1b");
  expect(content).not.toContain("\u202e");
  expect(statSync(logPath).mode & 0o777).toBe(0o600);

  const outside = join(tmpDir, "outside.txt");
  writeFileSync(outside, "untouched", { mode: 0o600 });
  rmSync(logPath);
  symlinkSync(outside, logPath);
  recordNotice("cli-conn", "should not write through symlink");
  expect(readFileSync(outside, "utf8")).toBe("untouched");
});

test("ensureStableLauncher writes portable executable launcher script without GNU sort -V or parent-dir probes", () => {
  const launcher = ensureStableLauncher("/opt/tilori/tilori-codex.js");
  expect(statSync(launcher).mode & 0o777).toBe(0o700);
  const content = readFileSync(launcher, "utf8");
  expect(content).toContain("/opt/tilori/tilori-codex.js");
  expect(content).not.toContain("sort -V");
  expect(content).not.toContain("/../.bun/");
});

test("long socket paths are shortened by byte length without collisions", () => {
  expect(connectionSocketPath("demo", "c.sock")).toBe(join(connectionDir("demo"), "c.sock"));
  process.env.TILORI_STATE_DIR = join(tmpDir, "é".repeat(20));
  const paths = ["a", "b"].flatMap(c => [
    connectionSocketPath(c.repeat(32), "c.sock"),
    connectionSocketPath(c.repeat(32), "codex.sock"),
  ]);
  expect(new Set(paths).size).toBe(4);
  for (const path of paths) {
    expect(path.startsWith(process.env.TILORI_STATE_DIR + "/")).toBe(true);
    expect(Buffer.byteLength(path)).toBeLessThan(104);
  }
  process.env.TILORI_STATE_DIR = join(tmpDir, "é".repeat(50));
  expect(() => connectionSocketPath("demo", "c.sock")).toThrow("TILORI_STATE_DIR");
});

test("market override and disabled flag persistence in store", () => {
  const custom = "https://tilori.example/mcp/tilori/v1";
  const prod = "https://tilori.ai/mcp/tilori/v1";
  const acc = ensureAccount(custom, "solo");
  const prodAcc = ensureAccount(prod, "solo");

  // Defaults without market.json
  expect(isMarketDisabled(acc.account, custom)).toBe(false);
  expect(readAccountMarketEndpoint(acc)).toBe("https://tilori.example/mcp/v1");
  expect(PRODUCTION_MARKET_ENDPOINT).toBe(MARKET_ENDPOINT_PAIR.new);
  expect(readAccountMarketEndpoint(prodAcc)).toBe("https://universalmarket.ai/mcp/v1");

  // Disabling Market clears any override and resolves to null
  writeMarketOverride(acc.account, custom, "https://market.example/mcp/v1");
  expect(readAccountMarketEndpoint(acc)).toBe("https://market.example/mcp/v1");
  writeMarketDisabled(acc.account, custom);
  expect(isMarketDisabled(acc.account, custom)).toBe(true);
  expect(readMarketOverride(acc.account)?.endpoint).toBeUndefined();
  expect(readAccountMarketEndpoint(acc)).toBeNull();

  // Overriding Market clears the disabled flag
  writeMarketOverride(acc.account, custom, "https://market.example/mcp/v1");
  expect(isMarketDisabled(acc.account, custom)).toBe(false);
  expect(readAccountMarketEndpoint(acc)).toBe("https://market.example/mcp/v1");
});

test("cached tool metadata limits cap description/title at 4096 chars, strip unsafe control/bidi chars, cap at 200 tools, and refuse >256 KiB writes", () => {
  const endpoint = "https://tilori.ai/mcp/tilori/v1";
  const acc = ensureAccount(endpoint, "limits-bot");

  // 1) description and annotations.title capped at 4096, preserving \n and \t while stripping C0/C1 & bidi overrides
  const rawDesc = "a\x00b\x07c\td\ne\rf\x1b[31mg\x7fh\x80i\x9fj\u200ek\u200fl\u202am\u202en\u2066o\u2069" + "x".repeat(5000);
  const rawTitle = "T\x01i\tt\nl\re\x1b\u200e\u200f\u202e!" + "y".repeat(5000);
  const cleaned = sanitizeCachedTool({
    name: "get_post",
    description: rawDesc,
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, title: rawTitle },
  });
  expect(cleaned).toBeDefined();
  expect(cleaned!.description!.length).toBe(4096);
  expect(cleaned!.description!.startsWith("abc\td\nef[31mghijklmno")).toBe(true);
  expect(cleaned!.description!.includes("\u200e")).toBe(false);
  expect(cleaned!.description!.includes("\u200f")).toBe(false);
  expect(cleaned!.annotations!.title!.length).toBe(4096);
  expect(cleaned!.annotations!.title!.startsWith("Ti\tt\nle!")).toBe(true);
  expect(cleaned!.annotations!.title!.includes("\r")).toBe(false);
  expect(cleaned!.annotations!.title!.includes("\x01")).toBe(false);
  expect(cleaned!.annotations!.title!.includes("\u200e")).toBe(false);
  expect(cleaned!.annotations!.title!.includes("\u200f")).toBe(false);
  expect(cleaned!.annotations!.title!.includes("\u202e")).toBe(false);

  // 2) Tool count capped at 200 on both writeToolCache and readToolCache
  const manyTools = Array.from({ length: 250 }, (_, i) => ({
    name: `tool_${i}`,
    description: `Desc ${i}`,
    inputSchema: { type: "object", properties: {} },
  }));
  writeToolCache(acc, null, manyTools, 12345);
  const written = readToolCache(acc, null);
  expect(written?.tools).toHaveLength(200);
  expect(written?.tools[0].name).toBe("tool_0");
  expect(written?.tools[199].name).toBe("tool_199");

  // Also verify readToolCache caps at 200 even if a file on disk has >200 entries
  writeFileSync(toolCachePath(acc.account), JSON.stringify({
    version: 1,
    tiloriEndpoint: endpoint,
    marketEndpoint: "off",
    fetchedAt: 12345,
    tools: manyTools,
  }), { mode: 0o600 });
  expect(readToolCache(acc, null)?.tools).toHaveLength(200);

  // 3) Cache > 256 KiB is refused and keeps the old cache intact
  writeToolCache(acc, null, [{ name: "get_post", description: "keep me", inputSchema: { type: "object", properties: {} } }], 999);
  const hugeTools = Array.from({ length: 100 }, (_, i) => ({
    name: `huge_${i}`,
    description: "z".repeat(4000),
    inputSchema: { type: "object", properties: {} },
  }));
  expect(() => writeToolCache(acc, null, hugeTools, 2000)).toThrow("256 KiB");
  const kept = readToolCache(acc, null);
  expect(kept?.fetchedAt).toBe(999);
  expect(kept?.tools.map(t => t.name)).toEqual(["get_post"]);
});

test("Market endpoint pair: fresh install uses new address, stored old address is unchanged and matched, unrelated/credentialed URLs never match", () => {
  const prod = "https://tilori.ai/mcp/tilori/v1";
  const freshAcc = ensureAccount(prod, "fresh-bot");
  const legacyAcc = ensureAccount(prod, "legacy-bot");

  // Fresh install defaults to the new Market address without market.json
  expect(readMarketOverride(freshAcc.account)).toBeUndefined();
  expect(readAccountMarketEndpoint(freshAcc)).toBe(MARKET_ENDPOINT_PAIR.new);
  expect(MARKET_ENDPOINT_PAIR.new).toBe("https://universalmarket.ai/mcp/v1");
  expect(MARKET_ENDPOINT_PAIR.old).toBe("https://healthy-clownfish-904.convex.site/mcp/v1");

  // Stored old address is read back verbatim and market.json is not rewritten
  writeMarketOverride(legacyAcc.account, prod, MARKET_ENDPOINT_PAIR.old);
  const marketJsonPath = join(accountDir(legacyAcc.account), "market.json");
  const rawBefore = readFileSync(marketJsonPath, "utf8");
  expect(readAccountMarketEndpoint(legacyAcc)).toBe(MARKET_ENDPOINT_PAIR.old);
  expect(readFileSync(marketJsonPath, "utf8")).toBe(rawBefore);

  // Old and new addresses are treated as the same Market and both count as production Market
  expect(isProductionMarketEndpoint(MARKET_ENDPOINT_PAIR.old)).toBe(true);
  expect(isProductionMarketEndpoint(MARKET_ENDPOINT_PAIR.new)).toBe(true);
  expect(isSameMarketEndpoint(MARKET_ENDPOINT_PAIR.old, MARKET_ENDPOINT_PAIR.new)).toBe(true);
  expect(isSameMarketEndpoint(MARKET_ENDPOINT_PAIR.new, MARKET_ENDPOINT_PAIR.old)).toBe(true);
  expect(sameMarketEndpoint(new URL(MARKET_ENDPOINT_PAIR.old), new URL(MARKET_ENDPOINT_PAIR.new))).toBe(true);

  // Tool cache written under the old address matches the new default and vice versa
  writeToolCache(legacyAcc, MARKET_ENDPOINT_PAIR.old, [
    { name: "market_search_listings", inputSchema: { type: "object", properties: {} } },
  ], 1000);
  expect(readToolCache(legacyAcc, MARKET_ENDPOINT_PAIR.new)?.tools.map(t => t.name)).toEqual(["market_search_listings"]);
  writeToolCache(freshAcc, MARKET_ENDPOINT_PAIR.new, [
    { name: "market_search_listings", inputSchema: { type: "object", properties: {} } },
  ], 1000);
  expect(readToolCache(freshAcc, MARKET_ENDPOINT_PAIR.old)?.tools.map(t => t.name)).toEqual(["market_search_listings"]);
  expect(readFileSync(marketJsonPath, "utf8")).toBe(rawBefore);

  // Unrelated HTTPS Market URLs are NOT treated as the same Market
  for (const unrelated of [
    "https://other-market.example/mcp/v1",
    "https://sub.universalmarket.ai/mcp/v1",
    "https://universalmarket.ai.evil/mcp/v1",
    "https://tilori.ai/mcp/v1",
  ]) {
    expect(isProductionMarketEndpoint(unrelated)).toBe(false);
    expect(isSameMarketEndpoint(unrelated, MARKET_ENDPOINT_PAIR.new)).toBe(false);
    expect(isSameMarketEndpoint(unrelated, MARKET_ENDPOINT_PAIR.old)).toBe(false);
    expect(sameMarketEndpoint(new URL(unrelated), new URL(MARKET_ENDPOINT_PAIR.new))).toBe(false);
    expect(readToolCache(legacyAcc, unrelated)).toBeUndefined();
  }

  // URLs containing user/password are never treated as equal
  for (const withCreds of [
    "https://user:pass@universalmarket.ai/mcp/v1",
    "https://user@universalmarket.ai/mcp/v1",
    "https://user:pass@healthy-clownfish-904.convex.site/mcp/v1",
    "https://user@healthy-clownfish-904.convex.site/mcp/v1",
    "https://user:pass@market.example/mcp/v1",
  ]) {
    expect(isSameMarketEndpoint(withCreds, MARKET_ENDPOINT_PAIR.new)).toBe(false);
    expect(isSameMarketEndpoint(withCreds, MARKET_ENDPOINT_PAIR.old)).toBe(false);
    expect(isSameMarketEndpoint(withCreds, withCreds)).toBe(false);
    expect(sameMarketEndpoint(new URL(withCreds), new URL(MARKET_ENDPOINT_PAIR.new))).toBe(false);
    expect(sameMarketEndpoint(new URL(withCreds), new URL(withCreds))).toBe(false);
    expect(readToolCache(legacyAcc, withCreds)).toBeUndefined();
  }
});
