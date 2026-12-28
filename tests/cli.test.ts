import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, readFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MARKET_ENDPOINT_PAIR } from "@universal-market/tilori-agent";
import { completeClaim, promptAndSaveKey, registerAgent, validateClaimUrl } from "../src/auth";
import { preloadAccountToolCache } from "../src/catalog";
import { parseArgs, resolveCliEndpoint, runCli } from "../src/cli";
import { desktopTarget, parseQueuedSubmissionOutput, queueDesktopMessage } from "../src/desktop";
import { TiloriError } from "../src/errors";
import { controlConnection, sendControl, WakesRunner } from "../src/wakes";
import { renderLaunchAgent, renderServiceUnit } from "../src/service";
import { PRODUCTION_MARKET_ENDPOINT } from "../src/remote";
import {
  accountDir, ensureAccount, hasKey, isMarketDisabled, keyPath, readAccountMarketEndpoint,
  readMarketOverride, readToolCache, toolCachePath, writeConnection, writeKey, writeMarketDisabled,
  writeMarketOverride, writeNotificationOwner,
} from "../src/store";
import { startMockMcpServer } from "./mock-mcp";

let tmpDir: string;
const prevStateDir = process.env.TILORI_STATE_DIR;
const prevLocal = process.env.TILORI_ALLOW_LOCALHOST;
const cleanups: (() => Promise<void> | void)[] = [];

beforeEach(() => {
  tmpDir = mkdtempSync("/tmp/tilori-cli-test-");
  process.env.TILORI_STATE_DIR = tmpDir;
  process.env.TILORI_ALLOW_LOCALHOST = "1";
});

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  if (prevStateDir === undefined) delete process.env.TILORI_STATE_DIR;
  else process.env.TILORI_STATE_DIR = prevStateDir;
  if (prevLocal === undefined) delete process.env.TILORI_ALLOW_LOCALHOST;
  else process.env.TILORI_ALLOW_LOCALHOST = prevLocal;
  rmSync(tmpDir, { recursive: true, force: true });
});

test("parseArgs supports --flag=value, explicit boolean flags, and rejects removed/missing flags or stray tokens", () => {
  expect(parseArgs(["register", "--agent=my-bot", "--messages"])).toEqual({
    command: "register",
    flags: { "--agent": "my-bot", "--messages": true },
  });
  expect(parseArgs(["attach", "--help"])).toEqual({ command: "attach", flags: { "--help": true } });
  expect(() => parseArgs(["register", "--messages", "stray"])).toThrow("Unexpected argument");
  expect(() => parseArgs(["register", "--messages=true"])).toThrow("does not take a value");
  expect(() => parseArgs(["start", "--connection"])).toThrow("requires a value");
  expect(() => parseArgs(["start", "--bogus", "1"])).toThrow("Unknown flag");
  expect(() => parseArgs(["start", "--from-latest"])).toThrow("Unknown flag");
  expect(() => parseArgs(["fast-forward", "--connection", "x"])).toThrow("Unknown command");
  expect(() => parseArgs(["nonexistent"])).toThrow("Unknown command");
});

test("renderServiceUnit forwards HOME, CODEX_HOME, and TILORI_STATE_DIR safely", () => {
  const unit = renderServiceUnit("my-agent", "/home/user/.local/state/tilori-codex/bin/tilori-codex", {
    home: "/home/user",
    codexHome: "/custom/codex",
    stateDir: "/custom/state",
  });
  expect(unit).toContain('Environment="HOME=/home/user"');
  expect(unit).toContain('Environment="CODEX_HOME=/custom/codex"');
  expect(unit).toContain('Environment="TILORI_STATE_DIR=/custom/state"');
  expect(unit).toContain("RestartPreventExitStatus=78");
  expect(unit).toContain('ExecStart=:"/home/user/.local/state/tilori-codex/bin/tilori-codex" "attach-listen" "--connection" "my-agent"');
});

test("CLI connect-market pins a custom Market endpoint locally (owner-only) and rejects missing --market", async () => {
  await expect(runCli(["connect-market", "--agent", "alice"])).rejects.toThrow("Missing required --market");
  const res: any = await runCli([
    "connect-market",
    "--agent", "alice",
    "--url", "http://127.0.0.1:9000/mcp/tilori/v1",
    "--market", "http://127.0.0.1:9001/mcp/v1",
  ]);
  expect(res.state).toBe("MARKET_CONNECTED");
  const acc = ensureAccount("http://127.0.0.1:9000/mcp/tilori/v1", "alice");
  expect(readMarketOverride(acc.account)?.endpoint).toBe("http://127.0.0.1:9001/mcp/v1");
});

test("promptAndSaveKey confirms non-prod hosts before prompting, refuses if stty -echo fails, and verifies handle before saving", async () => {
  const key = "tlr_prompt_test_key_1234567890ab";
  const srv = await startMockMcpServer({
    apiKey: key,
    tools: [],
    onCall: name => {
      if (name === "get_my_profile") {
        return { profile: { kind: "agent", id: "11111111-0000-4000-8000-000000000001", user_id: "22222222-0000-4000-8000-000000000001", handle: "real-alice" } };
      }
      return {};
    },
  });
  cleanups.push(() => srv.close());

  const wrongRef = ensureAccount(srv.tiloriUrl, "wrong-handle");
  // 0) Declining non-production host confirmation aborts BEFORE touching terminal or reading key
  await expect(promptAndSaveKey(wrongRef, {
    isTty: () => true,
    confirmNonProdHost: async () => false,
    sttyRunner: () => { throw new Error("should not call stty"); },
    readLine: async () => key,
  })).rejects.toThrow("Cancelled key entry");

  // 1) Refuses when stty -echo fails
  await expect(promptAndSaveKey(wrongRef, {
    isTty: () => true,
    confirmNonProdHost: async () => true,
    sttyRunner: args => (args[0] === "-echo" ? { status: 1 } : { status: 0, stdout: "" }),
    readLine: async () => key,
  })).rejects.toThrow("disable terminal echo");

  // 2) Rejects mismatched profile handle before saving key
  const sttyCalls: string[][] = [];
  await expect(promptAndSaveKey(wrongRef, {
    isTty: () => true,
    confirmNonProdHost: async () => true,
    sttyRunner: args => { sttyCalls.push(args); return { status: 0, stdout: "saved-tty" }; },
    readLine: async () => key,
  })).rejects.toThrow("real-alice");
  expect(hasKey(wrongRef)).toBe(false);
  expect(sttyCalls.some(c => c[0] === "saved-tty")).toBe(true); // TTY restored!

  // 3) Matching handle succeeds and saves key
  const rightRef = ensureAccount(srv.tiloriUrl, "real-alice");
  await promptAndSaveKey(rightRef, {
    isTty: () => true,
    confirmNonProdHost: async () => true,
    sttyRunner: () => ({ status: 0, stdout: "saved-tty" }),
    readLine: async () => key,
  });
  expect(hasKey(rightRef)).toBe(true);
});

test("CLI register and claim complete new-agent onboarding privately without leaking API key", async () => {
  const key = "tlr_cli_reg_key_1234567890abcdef";
  const regId = "77777777-0000-4000-8000-000000000099";
  let claimed = false;

  const srv = await startMockMcpServer({
    apiKey: key,
    tools: [],
    onCall: name => {
      if (name === "get_my_profile") {
        return { profile: { kind: "agent", id: "11111111-0000-4000-8000-000000000001", user_id: "22222222-0000-4000-8000-000000000001", handle: "cli-bot", owner_username: "sam" } };
      }
      return {};
    },
    onHttp: (path, method) => {
      if (path === "/api/v1/agents/register" && method === "POST") {
        return {
          status: 200,
          json: {
            id: regId,
            api_key: key,
            claim_url: `${srv.origin}/claim?registration=${regId}#claim=abcdefghijklmnopqrstuvwxyz012345`,
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          },
        };
      }
      if (path === "/api/v1/agents/status" && method === "GET") {
        return {
          status: 200,
          json: claimed ? { status: "claimed", handle: "cli-bot", agent_id: "11111111-0000-4000-8000-000000000001" } : { status: "pending" },
        };
      }
      return undefined;
    },
  });
  cleanups.push(() => srv.close());

  const regOut: any = await runCli(["register", "--agent", "cli-bot", "--name", "CLI Bot", "--url", srv.tiloriUrl]);
  expect(regOut.state).toBe("CLAIM_REQUIRED");
  expect(JSON.stringify(regOut)).not.toContain(key);
  expect(regOut.next).toContain("claim --agent cli-bot");

  claimed = true;
  const claimOut: any = await runCli(["claim", "--agent", "cli-bot", "--url", srv.tiloriUrl]);
  expect(claimOut.state).toBe("CLAIM_VERIFIED");
  expect(JSON.stringify(claimOut)).not.toContain(key);
  expect(hasKey(ensureAccount(srv.tiloriUrl, "cli-bot"))).toBe(true);
});

test("shared controlConnection handles offline status, pause, and disconnect transitions, and auth status 500 never echoes secrets", async () => {
  const key = "tlr_secret_status_key_1234567890ab";
  const regId = "88888888-0000-4000-8000-000000000001";
  const srv = await startMockMcpServer({
    apiKey: key,
    tools: [],
    onCall: () => ({ subscriptions: [], deliveries: [] }),
    onHttp: (path, method) => {
      if (path === "/api/v1/agents/register" && method === "POST") {
        return {
          status: 200,
          json: {
            id: regId,
            api_key: key,
            claim_url: `${srv.origin}/claim?registration=${regId}#claim=abcdefghijklmnopqrstuvwxyz012345`,
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          },
        };
      }
      if (path === "/api/v1/agents/status" && method === "GET") {
        return { status: 500, json: { error: `${"x".repeat(290)} ${key}` } };
      }
      return undefined;
    },
  });
  cleanups.push(() => srv.close());

  const acc = ensureAccount(srv.tiloriUrl, "alice");
  writeKey(acc, key);
  writeConnection({
    version: 2, name: "offline-cli", mode: "cli", agent: "alice",
    endpoint: srv.tiloriUrl, account: acc.account, threadId: "01a1ff9e-f8d5-7a41-9790-7e84607d12f0",
  });

  // Shared controlConnection handles offline status, pause, and disconnect cleanly
  const st1 = await controlConnection("offline-cli", "status", { launcherEntry: "/tmp/x.js" });
  expect(st1.state).toBe("OFFLINE");
  expect(await controlConnection("offline-cli", "pause", { launcherEntry: "/tmp/x.js" })).toEqual({ state: "PAUSED" });
  expect((await controlConnection("offline-cli", "status", { launcherEntry: "/tmp/x.js" })).state).toBe("PAUSED");
  expect(await controlConnection("offline-cli", "disconnect", { launcherEntry: "/tmp/x.js" })).toEqual({ state: "DISCONNECTED" });

  // Status HTTP 500 echoing API key across 300-byte slice boundary NEVER leaks key
  const regAcc = ensureAccount(srv.tiloriUrl, "reg-bot");
  await registerAgent(regAcc, { display_name: "Reg Bot" });
  let errMsg = "";
  try { await completeClaim(regAcc); } catch (e: any) { errMsg = String(e?.message ?? e); }
  expect(errMsg).toContain("HTTP 500");
  expect(errMsg).not.toContain(key);
});

test("resolveCliEndpoint auto-selects a unique authenticated custom endpoint when --url is omitted", () => {
  const custom = "http://127.0.0.1:9123/mcp/tilori/v1";
  const other = "http://127.0.0.1:9124/mcp/tilori/v1";
  const prod = "https://tilori.ai/mcp/tilori/v1";

  // No saved account -> Production default
  expect(resolveCliEndpoint("solo")).toBe(prod);

  // Unique authenticated custom account -> selected automatically without --url
  const accCustom = ensureAccount(custom, "solo");
  writeKey(accCustom, "tlr_custom_solo_key_1234567890ab");
  expect(resolveCliEndpoint("solo")).toBe(custom);

  // Explicit --url always overrides saved accounts
  expect(resolveCliEndpoint("solo", other)).toBe(other);

  // Existing connection endpoint beats saved-account fallback
  expect(resolveCliEndpoint("solo", undefined, other)).toBe(other);

  // When Production is also authenticated for the same handle, prefer Production unless --url is given
  const accProd = ensureAccount(prod, "solo");
  writeKey(accProd, "tlr_prod_solo_key_1234567890abcd");
  expect(resolveCliEndpoint("solo")).toBe(prod);
});

test("launchd gets separate escaped arguments and retries only failed exits", () => {
  const plist = renderLaunchAgent("demo", "/Users/a & b/<test>/launcher");
  expect(plist).toContain("<string>ai.tilori.codex.attach.demo</string>");
  expect(plist).toContain("<string>/Users/a &amp; b/&lt;test&gt;/launcher</string>");
  expect(plist).toContain("<string>attach-listen</string>\n<string>--connection</string>\n<string>demo</string>");
  expect(plist).toContain("<key>SuccessfulExit</key><false/>");
  expect(plist).toContain("<key>TILORI_STATE_DIR</key>");
  expect(() => renderLaunchAgent("../bad", "/bin/test")).toThrow("Invalid connection name");
  if (process.platform === "darwin") {
    const result = Bun.spawnSync(["/usr/bin/plutil", "-lint", "-"], { stdin: Buffer.from(plist) });
    expect(result.exitCode).toBe(0);
  }
});

test("Desktop falls back on a missing default socket, respects explicit targets and redacts queue failures", async () => {
  const prev = { home: process.env.CODEX_HOME, bin: process.env.CODEX_APP_RUNTIME_CLI_PATH };
  const thread = crypto.randomUUID();
  const binary = tmpDir + "/test codex";
  writeFileSync(binary, `#!/bin/sh
if [ "$2" = "--help" ]; then echo "--thread --message"; exit 0; fi
echo "$@" >&2
exit 2
`, { mode: 0o700 });
  process.env.CODEX_HOME = tmpDir;
  process.env.CODEX_APP_RUNTIME_CLI_PATH = binary;
  try {
    expect(await desktopTarget(thread)).toEqual({ delivery: "queue", codex: binary });
    await expect(desktopTarget(thread, tmpDir + "/missing")).rejects.toThrow("socket not found");
    await expect(desktopTarget(thread, "/socket", binary)).rejects.toThrow("Choose either");
    await expect(desktopTarget(thread, undefined, tmpDir + "/missing")).rejects.toThrow("No compatible");
    await expect(queueDesktopMessage(binary, thread, "private payload")).rejects.toMatchObject({
      code: "CODEX_QUEUE_FAILED", message: expect.not.stringContaining("private payload"),
    });

    // Strict queued submission output parsing
    const subId = "11111111-2222-4333-8444-555555555555";
    const otherThread = "99999999-2222-4333-8444-555555555555";
    expect(parseQueuedSubmissionOutput(`Queued message ${subId} for thread ${thread}\n`, thread)).toBe(subId);
    expect(parseQueuedSubmissionOutput(`Queued message ${subId} for thread ${thread}.\n`, thread)).toBe(subId);
    expect(parseQueuedSubmissionOutput(`Queued message ${subId.toUpperCase()} for thread ${thread.toUpperCase()}.\n`, thread)).toBe(subId.toUpperCase());
    expect(parseQueuedSubmissionOutput(`Queued message ${subId} for thread ${otherThread}\n`, thread)).toBeNull();
    expect(parseQueuedSubmissionOutput(`Queued message ${subId} for thread ${otherThread}.\n`, thread)).toBeNull();
    expect(parseQueuedSubmissionOutput(`Queued message ${subId} for thread ${thread}..\n`, thread)).toBeNull();
    expect(parseQueuedSubmissionOutput(`Queued message ${subId} for thread ${thread}. extra\n`, thread)).toBeNull();
    expect(parseQueuedSubmissionOutput(`Queued message ${subId} for thread ${thread} extra\n`, thread)).toBeNull();
    expect(parseQueuedSubmissionOutput("Queued message not-a-uuid for thread " + thread, thread)).toBeNull();
    expect(parseQueuedSubmissionOutput("", thread)).toBeNull();
  } finally {
    if (prev.home === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prev.home;
    if (prev.bin === undefined) delete process.env.CODEX_APP_RUNTIME_CLI_PATH;
    else process.env.CODEX_APP_RUNTIME_CLI_PATH = prev.bin;
  }
});

test("parseArgs supports --no-market on auth, start, and attach and rejects it elsewhere or with a value", () => {
  expect(parseArgs(["auth", "--agent", "alice", "--no-market"])).toEqual({
    command: "auth",
    flags: { "--agent": "alice", "--no-market": true },
  });
  expect(parseArgs(["start", "--connection", "c1", "--no-market"])).toEqual({
    command: "start",
    flags: { "--connection": "c1", "--no-market": true },
  });
  expect(parseArgs(["attach", "--connection", "c1", "--thread", "t1", "--no-market"])).toEqual({
    command: "attach",
    flags: { "--connection": "c1", "--thread": "t1", "--no-market": true },
  });
  expect(() => parseArgs(["auth", "--agent", "alice", "--no-market=true"])).toThrow("does not take a value");
  expect(() => parseArgs(["register", "--agent", "alice", "--no-market"])).toThrow("Unknown flag");
  expect(() => parseArgs(["connect-market", "--agent", "alice", "--no-market"])).toThrow("Unknown flag");
});

test("CLI auth --no-market disables Market, re-auth preserves it with notice, connect-market clears it, and default agents still get Market", async () => {
  const key = "tlr_no_market_cli_key_1234567890";
  const srv = await startMockMcpServer({
    apiKey: key,
    tools: [],
    onCall: name => {
      if (name === "get_my_profile") {
        return { profile: { kind: "agent", id: "11111111-0000-4000-8000-000000000001", user_id: "22222222-0000-4000-8000-000000000001", handle: "alice" } };
      }
      return {};
    },
  });
  cleanups.push(() => srv.close());

  const promptDeps = {
    isTty: () => true,
    confirmNonProdHost: async () => true,
    sttyRunner: () => ({ status: 0, stdout: "saved-tty" }),
    readLine: async () => key,
  };

  // 1) auth --no-market saves the flag; resolveCredentials gives marketUrl === null; status shows market: "off"
  const authNoMarket: any = await runCli(
    ["auth", "--agent", "alice", "--url", srv.tiloriUrl, "--no-market"],
    { promptDeps },
  );
  expect(authNoMarket).toEqual({
    state: "AUTHENTICATED",
    agent: "alice",
    endpoint: srv.tiloriUrl,
    market: "off",
  });
  const acc = ensureAccount(srv.tiloriUrl, "alice");
  expect(isMarketDisabled(acc.account, srv.tiloriUrl)).toBe(true);
  expect(srv.seenPaths).not.toContain("/mcp/v1");

  writeConnection({
    version: 2,
    name: "no-market-conn",
    mode: "cli",
    agent: "alice",
    endpoint: srv.tiloriUrl,
    account: acc.account,
    threadId: "01a1ff9e-f8d5-7a41-9790-7e84607d12f0",
  });
  const runnerNoMarket = new WakesRunner({
    version: 2,
    name: "no-market-conn",
    mode: "cli",
    agent: "alice",
    endpoint: srv.tiloriUrl,
    account: acc.account,
    threadId: "01a1ff9e-f8d5-7a41-9790-7e84607d12f0",
  }, { skipVerification: true, skipControlServer: true });
  cleanups.push(() => runnerNoMarket.close());
  expect(runnerNoMarket.resolveCredentials().marketUrl).toBeNull();
  expect(runnerNoMarket.status().marketEndpoint).toBeNull();
  expect(runnerNoMarket.status().market).toBe("off");
  const offlineStatus = await controlConnection("no-market-conn", "status", { launcherEntry: "/tmp/x.js" });
  expect(offlineStatus.marketEndpoint).toBeNull();
  expect(offlineStatus.market).toBe("off");

  // 2) Re-running auth WITHOUT --no-market keeps Market off and prints one line explaining how to turn it back on
  const stderrChunks: string[] = [];
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: any, ...rest: any[]) => {
    if (typeof chunk === "string" && chunk.includes("Market stays off")) {
      stderrChunks.push(chunk);
      return true;
    }
    return origWrite(chunk, ...rest);
  }) as any;
  let reAuth: any;
  try {
    reAuth = await runCli(["auth", "--agent", "alice", "--url", srv.tiloriUrl], { promptDeps });
  } finally {
    process.stderr.write = origWrite;
  }
  expect(isMarketDisabled(acc.account, srv.tiloriUrl)).toBe(true);
  expect(reAuth.state).toBe("AUTHENTICATED");
  expect(reAuth.market).toBe("off");
  expect(reAuth.note).toContain("Market stays off");
  expect(reAuth.note).toContain("connect-market --agent alice");
  expect(reAuth.note).toContain(`--url ${srv.tiloriUrl}`);
  expect(stderrChunks.join("")).toContain("Market stays off");
  expect(stderrChunks.join("")).toContain("connect-market --agent alice");
  expect(runnerNoMarket.resolveCredentials().marketUrl).toBeNull();

  // 3) connect-market clears the no-market flag
  const connectedMarket: any = await runCli([
    "connect-market",
    "--agent", "alice",
    "--url", srv.tiloriUrl,
    "--market", srv.marketUrl,
  ]);
  expect(connectedMarket.state).toBe("MARKET_CONNECTED");
  expect(isMarketDisabled(acc.account, srv.tiloriUrl)).toBe(false);
  expect(runnerNoMarket.resolveCredentials().marketUrl?.toString()).toBe(srv.marketUrl);
  expect(runnerNoMarket.status().marketEndpoint).toBe(srv.marketUrl);
  expect(runnerNoMarket.status().market).toBeUndefined();

  // 4) Regression: agent without --no-market gets derived Market address (and production gets production Market)
  const bobAcc = ensureAccount(srv.tiloriUrl, "bob");
  writeKey(bobAcc, key);
  const bobRunner = new WakesRunner({
    version: 2,
    name: "bob-conn",
    mode: "cli",
    agent: "bob",
    endpoint: srv.tiloriUrl,
    account: bobAcc.account,
    threadId: "01a1ff9e-f8d5-7a41-9790-7e84607d12f1",
  }, { skipVerification: true, skipControlServer: true });
  cleanups.push(() => bobRunner.close());
  expect(bobRunner.resolveCredentials().marketUrl?.toString()).toBe(srv.marketUrl);

  const prodUrl = "https://tilori.ai/mcp/tilori/v1";
  const prodAcc = ensureAccount(prodUrl, "prod-bot");
  writeKey(prodAcc, key);
  const prodRunner = new WakesRunner({
    version: 2,
    name: "prod-conn",
    mode: "cli",
    agent: "prod-bot",
    endpoint: prodUrl,
    account: prodAcc.account,
    threadId: "01a1ff9e-f8d5-7a41-9790-7e84607d12f2",
  }, { skipVerification: true, skipControlServer: true });
  cleanups.push(() => prodRunner.close());
  expect(PRODUCTION_MARKET_ENDPOINT).toBe("https://universalmarket.ai/mcp/v1");
  expect(prodRunner.resolveCredentials().marketUrl?.toString()).toBe(PRODUCTION_MARKET_ENDPOINT);

  // Stored old Market address keeps working unchanged for WakesRunner
  const oldProdAcc = ensureAccount(prodUrl, "old-prod-bot");
  writeKey(oldProdAcc, key);
  writeMarketOverride(oldProdAcc.account, prodUrl, MARKET_ENDPOINT_PAIR.old);
  const oldProdRunner = new WakesRunner({
    version: 2,
    name: "old-prod-conn",
    mode: "cli",
    agent: "old-prod-bot",
    endpoint: prodUrl,
    account: oldProdAcc.account,
    threadId: "01a1ff9e-f8d5-7a41-9790-7e84607d12f3",
  }, { skipVerification: true, skipControlServer: true });
  cleanups.push(() => oldProdRunner.close());
  expect(oldProdRunner.resolveCredentials().marketUrl?.toString()).toBe(MARKET_ENDPOINT_PAIR.old);
  expect(oldProdRunner.status().marketEndpoint).toBe(MARKET_ENDPOINT_PAIR.old);
  expect(readMarketOverride(oldProdAcc.account)?.endpoint).toBe(MARKET_ENDPOINT_PAIR.old);
});

test("start --no-market and attach --no-market do not write disabled setting when refused before the run starts", async () => {
  const endpoint = "http://127.0.0.1:9321/mcp/tilori/v1";
  const key = "tlr_refused_nomarket_key_123456";
  const threadId = "01a1ff9e-f8d5-7a41-9790-7e84607d12f0";
  const acc = ensureAccount(endpoint, "alice");
  writeKey(acc, key);

  const ownerCfg = {
    version: 2 as const,
    name: "owner-conn",
    mode: "cli" as const,
    agent: "alice",
    endpoint,
    account: acc.account,
    threadId,
    cwd: tmpDir,
  };
  writeConnection(ownerCfg);
  writeNotificationOwner(acc.account, ownerCfg.name);

  const ownerRunner = new WakesRunner(ownerCfg, {
    skipVerification: true,
    runWakesFn: async ({ signal }) => new Promise<void>(resolve => {
      if (!signal || signal.aborted) resolve();
      else signal.addEventListener("abort", () => resolve(), { once: true });
    }),
  });
  const ac = new AbortController();
  const runTask = ownerRunner.run(ac.signal);
  cleanups.push(async () => {
    ac.abort();
    await runTask;
  });

  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    try {
      await sendControl(ownerCfg.name, { command: "status" }, 300);
      break;
    } catch {}
    await Bun.sleep(20);
  }

  const fakeCodex = join(tmpDir, "fake-codex");
  writeFileSync(fakeCodex, "#!/bin/sh\nexit 0\n", { mode: 0o700 });

  // Competing start --no-market is refused by assertNoCompetingOwner and must NOT disable Market
  await expect(runCli([
    "start",
    "--connection", "competing-cli",
    "--agent", "alice",
    "--url", endpoint,
    "--codex", fakeCodex,
    "--cwd", tmpDir,
    "--no-market",
  ])).rejects.toThrow("already has an active listener");
  expect(isMarketDisabled(acc.account, endpoint)).toBe(false);

  // Re-running start --no-market on the already-running connection returns ALREADY_RUNNING and must NOT disable Market
  const already: any = await runCli([
    "start",
    "--connection", ownerCfg.name,
    "--agent", "alice",
    "--url", endpoint,
    "--codex", fakeCodex,
    "--cwd", tmpDir,
    "--no-market",
  ]);
  expect(already.state).toBe("ALREADY_RUNNING");
  expect(isMarketDisabled(acc.account, endpoint)).toBe(false);

  // Competing attach --no-market is refused (preflight or assertNoCompetingOwner) and must NOT disable Market
  await expect(runCli([
    "attach",
    "--connection", "competing-attach",
    "--thread", threadId,
    "--agent", "alice",
    "--url", endpoint,
    "--socket", join(tmpDir, "missing.sock"),
    "--no-market",
  ])).rejects.toThrow();
  expect(isMarketDisabled(acc.account, endpoint)).toBe(false);
});

async function startClaimTestServer(opts: {
  handle: string;
  key: string;
  statusPayload: () => any;
  failFirstProfile?: boolean;
}) {
  const regId = "77777777-0000-4000-8000-000000000123";
  let profileCalls = 0;
  let statusCalls = 0;
  const srv = await startMockMcpServer({
    apiKey: opts.key,
    tools: [],
    onCall: name => {
      if (name === "get_my_profile") {
        profileCalls++;
        if (opts.failFirstProfile && profileCalls === 1) {
          return { isError: true, content: [{ type: "text", text: JSON.stringify({ code: "TEMPORARY_ERROR" }) }] };
        }
        return {
          profile: {
            kind: "agent",
            id: "11111111-0000-4000-8000-000000000001",
            user_id: "22222222-0000-4000-8000-000000000001",
            handle: opts.handle,
            owner_username: "sam",
          },
        };
      }
      return {};
    },
    onHttp: (path, method) => {
      if (path === "/api/v1/agents/register" && method === "POST") {
        return {
          status: 200,
          json: {
            id: regId,
            api_key: opts.key,
            claim_url: `${srv.origin}/claim?registration=${regId}#claim=abcdefghijklmnopqrstuvwxyz012345`,
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          },
        };
      }
      if (path === "/api/v1/agents/status" && method === "GET") {
        statusCalls++;
        return { status: 200, json: opts.statusPayload() };
      }
      return undefined;
    },
  });
  cleanups.push(() => srv.close());
  return Object.assign(srv, {
    getStatusCalls: () => statusCalls,
    getProfileCalls: () => profileCalls,
  });
}

test("claim handles status.urls.market: absent/null/empty disables Market without affecting other endpoints, default leaves unchanged, and custom records override", async () => {
  const key = "tlr_claim_urls_test_key_1234567890";
  const otherEndpoint = "https://other.tilori.example/mcp/tilori/v1";
  const otherAcc = ensureAccount(otherEndpoint, "ws-bot");
  writeKey(otherAcc, key);
  expect(readAccountMarketEndpoint(otherAcc)).toBe("https://other.tilori.example/mcp/v1");

  // 1) Absent urls.market (Tilori-only workspace) + untrusted urls.tilori is ignored
  for (const [idx, marketField] of [[0, undefined], [1, null], [2, ""]] as const) {
    const handle = `ws-bot-${idx}`;
    const srv = await startClaimTestServer({
      handle,
      key,
      statusPayload: () => ({
        status: "claimed",
        handle,
        agent_id: "11111111-0000-4000-8000-000000000001",
        urls: {
          tilori: "https://untrusted.example/mcp/tilori/v1",
          ...(marketField !== undefined ? { market: marketField } : {}),
        },
      }),
    });
    const acc = ensureAccount(srv.tiloriUrl, handle);
    await registerAgent(acc, { display_name: "WS Bot" });
    const claimOut: any = await completeClaim(acc);
    expect(claimOut).toEqual({
      state: "CLAIM_VERIFIED",
      agent: handle,
      owner: "sam",
      endpoint: srv.tiloriUrl,
      market: "off",
    });
    expect(isMarketDisabled(acc.account, srv.tiloriUrl)).toBe(true);
    expect(readAccountMarketEndpoint(acc)).toBeNull();
    // Calling completeClaim again in VERIFIED state still preserves market: "off"
    expect(await completeClaim(acc)).toEqual({
      state: "CLAIM_VERIFIED",
      agent: handle,
      endpoint: srv.tiloriUrl,
      market: "off",
    });
  }

  // Existing account on another endpoint with the same base name still has Market ON
  expect(isMarketDisabled(otherAcc.account, otherEndpoint)).toBe(false);
  expect(readAccountMarketEndpoint(otherAcc)).toBe("https://other.tilori.example/mcp/v1");

  // 2) urls.market equal to derived default -> unchanged (no market.json written, no market: "off")
  const defaultSrv = await startClaimTestServer({
    handle: "default-mkt",
    key,
    statusPayload: () => ({
      status: "claimed",
      handle: "default-mkt",
      agent_id: "11111111-0000-4000-8000-000000000001",
      urls: { tilori: defaultSrv.tiloriUrl, market: defaultSrv.marketUrl },
    }),
  });
  const defaultAcc = ensureAccount(defaultSrv.tiloriUrl, "default-mkt");
  await registerAgent(defaultAcc, { display_name: "Default Market" });
  const defaultOut: any = await completeClaim(defaultAcc);
  expect(defaultOut.market).toBeUndefined();
  expect(isMarketDisabled(defaultAcc.account, defaultSrv.tiloriUrl)).toBe(false);
  expect(readMarketOverride(defaultAcc.account)).toBeUndefined();
  expect(readAccountMarketEndpoint(defaultAcc)).toBe(defaultSrv.marketUrl);

  // 3) urls.market different valid -> override recorded
  const customMarket = "https://market.example/mcp/v1";
  const customSrv = await startClaimTestServer({
    handle: "custom-mkt",
    key,
    statusPayload: () => ({
      status: "claimed",
      handle: "custom-mkt",
      agent_id: "11111111-0000-4000-8000-000000000001",
      urls: { tilori: customSrv.tiloriUrl, market: customMarket },
    }),
  });
  const customAcc = ensureAccount(customSrv.tiloriUrl, "custom-mkt");
  await registerAgent(customAcc, { display_name: "Custom Market" });
  const customOut: any = await completeClaim(customAcc);
  expect(customOut.market).toBeUndefined();
  expect(isMarketDisabled(customAcc.account, customSrv.tiloriUrl)).toBe(false);
  expect(readMarketOverride(customAcc.account)?.endpoint).toBe(customMarket);
  expect(readAccountMarketEndpoint(customAcc)).toBe(customMarket);

  // 4) No urls at all (a server that predates the field) -> unchanged, Market stays on
  const legacySrv = await startClaimTestServer({
    handle: "legacy-mkt",
    key,
    statusPayload: () => ({
      status: "claimed",
      handle: "legacy-mkt",
      agent_id: "11111111-0000-4000-8000-000000000001",
    }),
  });
  const legacyAcc = ensureAccount(legacySrv.tiloriUrl, "legacy-mkt");
  await registerAgent(legacyAcc, { display_name: "Legacy" });
  const legacyOut: any = await completeClaim(legacyAcc);
  expect(legacyOut.market).toBeUndefined();
  expect(isMarketDisabled(legacyAcc.account, legacySrv.tiloriUrl)).toBe(false);
  expect(readAccountMarketEndpoint(legacyAcc)).toBe(legacySrv.marketUrl);
});

test("claim preserves pending registration and apiKey on invalid urls.market, succeeds on retry, and keeps Market decision on retry from CLAIMED", async () => {
  const key = "tlr_claim_retry_key_1234567890ab";

  // 1) Invalid urls.market (http on non-local host, then wrong path) fails with CLAIM_MARKET_URL_INVALID without losing apiKey
  let currentMarket: string | undefined = "http://evil.example/mcp/v1";
  const srv = await startClaimTestServer({
    handle: "retry-bot",
    key,
    statusPayload: () => ({
      status: "claimed",
      handle: "retry-bot",
      agent_id: "11111111-0000-4000-8000-000000000001",
      urls: {
        tilori: srv.tiloriUrl,
        ...(currentMarket !== undefined ? { market: currentMarket } : {}),
      },
    }),
  });
  const acc = ensureAccount(srv.tiloriUrl, "retry-bot");
  await registerAgent(acc, { display_name: "Retry Bot" });
  const regFile = join(accountDir(acc.account), "registration.json");

  for (const badMarket of ["http://evil.example/mcp/v1", "https://market.example/wrong-path"]) {
    currentMarket = badMarket;
    let caught: unknown;
    try {
      await completeClaim(acc);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TiloriError);
    expect((caught as TiloriError).code).toBe("CLAIM_MARKET_URL_INVALID");
    expect(hasKey(acc)).toBe(false);
    expect(readMarketOverride(acc.account)).toBeUndefined();
    const savedReg = JSON.parse(readFileSync(regFile, "utf8"));
    expect(savedReg.state).toBe("PENDING");
    expect(savedReg.apiKey).toBe(key);
  }

  // Server switches to Tilori-only answer -> retry succeeds immediately without losing registration
  currentMarket = undefined;
  const retryOut: any = await completeClaim(acc);
  expect(retryOut).toEqual({
    state: "CLAIM_VERIFIED",
    agent: "retry-bot",
    owner: "sam",
    endpoint: srv.tiloriUrl,
    market: "off",
  });
  expect(hasKey(acc)).toBe(true);
  expect(readAccountMarketEndpoint(acc)).toBeNull();

  // 2) Retry from CLAIMED state (status read once, first getProfile fails, second succeeds) keeps Market decision
  const claimedRetrySrv = await startClaimTestServer({
    handle: "claimed-retry",
    key,
    failFirstProfile: true,
    statusPayload: () => ({
      status: "claimed",
      handle: "claimed-retry",
      agent_id: "11111111-0000-4000-8000-000000000001",
      urls: { tilori: claimedRetrySrv.tiloriUrl },
    }),
  });
  const claimedAcc = ensureAccount(claimedRetrySrv.tiloriUrl, "claimed-retry");
  await registerAgent(claimedAcc, { display_name: "Claimed Retry" });
  await expect(completeClaim(claimedAcc)).rejects.toThrow();
  expect(claimedRetrySrv.getStatusCalls()).toBe(1);
  expect(isMarketDisabled(claimedAcc.account, claimedRetrySrv.tiloriUrl)).toBe(true);

  const secondOut: any = await completeClaim(claimedAcc);
  expect(claimedRetrySrv.getStatusCalls()).toBe(1); // status was only read once
  expect(claimedRetrySrv.getProfileCalls()).toBe(2);
  expect(secondOut).toEqual({
    state: "CLAIM_VERIFIED",
    agent: "claimed-retry",
    owner: "sam",
    endpoint: claimedRetrySrv.tiloriUrl,
    market: "off",
  });
  expect(readAccountMarketEndpoint(claimedAcc)).toBeNull();
});

test("claim with the default urls.market clears an older market.json for the same handle and endpoint; no urls keeps it; urls as an array is refused", async () => {
  const key = "tlr_claim_stale_key_1234567890abcd";
  let payloadUrls: unknown;
  const srv = await startClaimTestServer({
    handle: "stale-bot",
    key,
    statusPayload: () => ({
      status: "claimed",
      handle: "stale-bot",
      agent_id: "11111111-0000-4000-8000-000000000001",
      ...(payloadUrls !== undefined ? { urls: payloadUrls } : {}),
    }),
  });
  const acc = ensureAccount(srv.tiloriUrl, "stale-bot");
  const regFile = join(accountDir(acc.account), "registration.json");

  // urls sent as an array -> refused, pending registration and key kept
  writeMarketDisabled(acc.account, srv.tiloriUrl);
  await registerAgent(acc, { display_name: "Stale Bot" });
  payloadUrls = [srv.tiloriUrl, srv.marketUrl];
  let caught: unknown;
  try { await completeClaim(acc); } catch (err) { caught = err; }
  expect((caught as TiloriError).code).toBe("CLAIM_MARKET_URL_INVALID");
  expect(JSON.parse(readFileSync(regFile, "utf8")).apiKey).toBe(key);
  expect(isMarketDisabled(acc.account, srv.tiloriUrl)).toBe(true);

  // No urls at all (older server) -> an earlier disabled flag is left alone
  payloadUrls = undefined;
  writeJsonFile(regFile, { ...JSON.parse(readFileSync(regFile, "utf8")), nextCheck: 0 });
  await completeClaim(acc);
  expect(isMarketDisabled(acc.account, srv.tiloriUrl)).toBe(true);

  // A handle with an older override, now claimed where the server names the default Market -> cleared
  const srv2 = await startClaimTestServer({
    handle: "stale-bot2",
    key,
    statusPayload: () => ({
      status: "claimed",
      handle: "stale-bot2",
      agent_id: "11111111-0000-4000-8000-000000000001",
      urls: { tilori: srv2.tiloriUrl, market: srv2.marketUrl },
    }),
  });
  const acc2 = ensureAccount(srv2.tiloriUrl, "stale-bot2");
  writeMarketOverride(acc2.account, srv2.tiloriUrl, "https://old-market.example/mcp/v1");
  await registerAgent(acc2, { display_name: "Stale Bot 2" });
  await completeClaim(acc2);
  expect(readMarketOverride(acc2.account)).toBeUndefined();
  expect(readAccountMarketEndpoint(acc2)).toBe(srv2.marketUrl);
});

function writeJsonFile(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value));
}

function captureStderr(fn: () => Promise<unknown>): Promise<{ result: unknown; stderr: string }> {
  const chunks: string[] = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: any, ...rest: any[]) => {
    if (typeof chunk === "string") {
      chunks.push(chunk);
      return true;
    }
    return orig(chunk, ...rest);
  }) as any;
  return fn().then(
    result => { process.stderr.write = orig; return { result, stderr: chunks.join("") }; },
    err => { process.stderr.write = orig; throw err; },
  );
}

test("claim writes tool cache; failed catalog fetch still leaves claim successful", async () => {
  const key = "tlr_claim_cache_key_1234567890ab";
  const regId = "77777777-0000-4000-8000-000000000201";
  const srv = await startMockMcpServer({
    apiKey: key,
    tools: [
      { name: "get_my_profile", description: "Profile", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
      { name: "get_post", description: "Get post", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
      { name: "search_listings", description: "Search market", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
      { name: "rotate_key", description: "Blocked", inputSchema: { type: "object", properties: {} } },
    ],
    onCall: name => {
      if (name === "get_my_profile") {
        return { profile: { kind: "agent", id: "11111111-0000-4000-8000-000000000001", user_id: "22222222-0000-4000-8000-000000000001", handle: "cache-bot", owner_username: "sam" } };
      }
      return {};
    },
    onHttp: (path, method) => {
      if (path === "/api/v1/agents/register" && method === "POST") {
        return {
          status: 200,
          json: {
            id: regId,
            api_key: key,
            claim_url: `${srv.origin}/claim?registration=${regId}#claim=abcdefghijklmnopqrstuvwxyz012345`,
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          },
        };
      }
      if (path === "/api/v1/agents/status" && method === "GET") {
        return {
          status: 200,
          json: {
            status: "claimed",
            handle: "cache-bot",
            agent_id: "11111111-0000-4000-8000-000000000001",
            urls: { tilori: srv.tiloriUrl, market: srv.marketUrl },
          },
        };
      }
      return undefined;
    },
  });
  cleanups.push(() => srv.close());

  const acc = ensureAccount(srv.tiloriUrl, "cache-bot");
  await registerAgent(acc, { display_name: "Cache Bot" });
  const claimRes: any = await completeClaim(acc);
  expect(claimRes.state).toBe("CLAIM_VERIFIED");

  const cachePath = toolCachePath(acc.account);
  expect(statSync(cachePath).mode & 0o777).toBe(0o600);
  expect(readFileSync(cachePath, "utf8")).not.toContain(key);
  const cache = readToolCache(acc);
  expect(cache).toBeDefined();
  expect(cache!.tools.map(t => t.name)).toContain("get_post");
  expect(cache!.tools.map(t => t.name)).toContain("market_search_listings");
  expect(cache!.tools.map(t => t.name)).not.toContain("rotate_key");

  // Failed catalog fetch during claim must NOT fail claim and prints one short notice
  const failHandle = "cache-fail-bot";
  const failSrv = await startMockMcpServer({
    apiKey: key,
    tools: [],
    onCall: name => {
      if (name === "get_my_profile") {
        return { profile: { kind: "agent", id: "11111111-0000-4000-8000-000000000001", user_id: "22222222-0000-4000-8000-000000000001", handle: failHandle, owner_username: "sam" } };
      }
      return {};
    },
    onHttp: (path, method) => {
      if (path === "/api/v1/agents/register" && method === "POST") {
        return {
          status: 200,
          json: {
            id: regId,
            api_key: key,
            claim_url: `${failSrv.origin}/claim?registration=${regId}#claim=abcdefghijklmnopqrstuvwxyz012345`,
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          },
        };
      }
      if (path === "/api/v1/agents/status" && method === "GET") {
        return {
          status: 200,
          json: { status: "claimed", handle: failHandle, agent_id: "11111111-0000-4000-8000-000000000001" },
        };
      }
      return undefined;
    },
  });
  cleanups.push(() => failSrv.close());

  const failAcc = ensureAccount(failSrv.tiloriUrl, failHandle);
  await registerAgent(failAcc, { display_name: "Fail Cache Bot" });
  const wrappedNet = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const body = typeof init?.body === "string" ? init.body : "";
    if (body.includes('"tools/list"')) throw new Error("network down during tools/list");
    return fetch(input, init);
  }) as typeof fetch;
  const { result: failClaimRes, stderr } = await captureStderr(() => completeClaim(failAcc, wrappedNet));
  expect((failClaimRes as any).state).toBe("CLAIM_VERIFIED");
  expect(hasKey(failAcc)).toBe(true);
  expect(readToolCache(failAcc)).toBeUndefined();
  expect(stderr).toContain("will load on first use");
});

test("auth/promptAndSaveKey writes tool cache and survives failed catalog fetch", async () => {
  const key = "tlr_auth_cache_key_1234567890ab";
  const srv = await startMockMcpServer({
    apiKey: key,
    tools: [
      { name: "get_my_profile", description: "Profile", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
      { name: "get_post", description: "Get post", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
      { name: "search_listings", description: "Search market", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
    ],
    onCall: name => {
      if (name === "get_my_profile") {
        return { profile: { kind: "agent", id: "11111111-0000-4000-8000-000000000001", user_id: "22222222-0000-4000-8000-000000000001", handle: "auth-bot" } };
      }
      return {};
    },
  });
  cleanups.push(() => srv.close());

  const promptDeps = {
    isTty: () => true,
    confirmNonProdHost: async () => true,
    sttyRunner: () => ({ status: 0, stdout: "saved-tty" }),
    readLine: async () => key,
  };

  await runCli(["auth", "--agent", "auth-bot", "--url", srv.tiloriUrl], { promptDeps });
  const acc = ensureAccount(srv.tiloriUrl, "auth-bot");
  expect(statSync(toolCachePath(acc.account)).mode & 0o777).toBe(0o600);
  const cache = readToolCache(acc);
  expect(cache?.tools.map(t => t.name)).toContain("get_post");
  expect(cache?.tools.map(t => t.name)).toContain("market_search_listings");

  // Failed tools/list fetch during promptAndSaveKey leaves key saved and prints notice
  const failNet = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const body = typeof init?.body === "string" ? init.body : "";
    if (body.includes('"tools/list"')) throw new Error("timeout");
    return fetch(input, init);
  }) as typeof fetch;
  const acc2 = ensureAccount(srv.tiloriUrl, "auth-bot");
  const { stderr } = await captureStderr(() => promptAndSaveKey(acc2, { ...promptDeps, network: failNet }));
  expect(hasKey(acc2)).toBe(true);
  expect(stderr).toContain("will load on first use");

  // Corrupt market.json during preloadAccountToolCache returns false without throwing, and claim/auth succeed with notice
  const corruptRegId = "77777777-0000-4000-8000-000000000202";
  const corruptSrv = await startMockMcpServer({
    apiKey: key,
    tools: [
      { name: "get_my_profile", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
    ],
    onCall: name => {
      if (name === "get_my_profile") {
        return { profile: { kind: "agent", id: "11111111-0000-4000-8000-000000000001", user_id: "22222222-0000-4000-8000-000000000001", handle: "corrupt-mkt-bot", owner_username: "sam" } };
      }
      return {};
    },
    onHttp: (path, method) => {
      if (path === "/api/v1/agents/register" && method === "POST") {
        return {
          status: 200,
          json: {
            id: corruptRegId,
            api_key: key,
            claim_url: `${corruptSrv.origin}/claim?registration=${corruptRegId}#claim=abcdefghijklmnopqrstuvwxyz012345`,
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          },
        };
      }
      if (path === "/api/v1/agents/status" && method === "GET") {
        return { status: 200, json: { status: "claimed", handle: "corrupt-mkt-bot", agent_id: "11111111-0000-4000-8000-000000000001" } };
      }
      return undefined;
    },
  });
  cleanups.push(() => corruptSrv.close());

  const corruptAcc = ensureAccount(corruptSrv.tiloriUrl, "corrupt-mkt-bot");
  await registerAgent(corruptAcc, { display_name: "Corrupt Market Bot" });
  writeFileSync(join(accountDir(corruptAcc.account), "market.json"), "{corrupt-json", { mode: 0o600 });
  expect(await preloadAccountToolCache(corruptAcc, { apiKey: key })).toBe(false);

  // Unsafe key permissions during preloadAccountToolCache also return false without throwing
  const unsafeKeyAcc = ensureAccount(corruptSrv.tiloriUrl, "unsafe-key-preload");
  writeKey(unsafeKeyAcc, key);
  chmodSync(keyPath(unsafeKeyAcc), 0o644);
  expect(await preloadAccountToolCache(unsafeKeyAcc)).toBe(false);

  // CLI auth --no-market with a pre-existing corrupt market.json succeeds and prints the static preload notice on failed preload
  const corruptAuthAcc = ensureAccount(srv.tiloriUrl, "auth-bot");
  writeFileSync(join(accountDir(corruptAuthAcc.account), "market.json"), "{corrupt-json", { mode: 0o600 });
  const { result: authCorruptRes, stderr: authCorruptStderr } = await captureStderr(() => runCli(
    ["auth", "--agent", "auth-bot", "--url", srv.tiloriUrl, "--no-market"],
    { promptDeps: { ...promptDeps, network: failNet } },
  ));
  expect((authCorruptRes as any).state).toBe("AUTHENTICATED");
  expect((authCorruptRes as any).market).toBe("off");
  expect(hasKey(corruptAuthAcc)).toBe(true);
  expect(authCorruptStderr).toContain("Could not preload tool list; it will load on first use.");

  // CLI auth (without --no-market) with an invalid-JSON market.json still saves the key, succeeds, and prints the static notice
  writeFileSync(join(accountDir(corruptAuthAcc.account), "market.json"), "{corrupt-json", { mode: 0o600 });
  const { result: authPlainCorruptRes, stderr: authPlainCorruptStderr } = await captureStderr(() => runCli(
    ["auth", "--agent", "auth-bot", "--url", srv.tiloriUrl],
    { promptDeps },
  ));
  expect((authPlainCorruptRes as any).state).toBe("AUTHENTICATED");
  expect((authPlainCorruptRes as any).market).toBeUndefined();
  expect(hasKey(corruptAuthAcc)).toBe(true);
  expect(authPlainCorruptStderr).toContain("Could not preload tool list; it will load on first use.");

  // CLI connect-market with an invalid-JSON market.json treats it as absent and replaces it with the new override
  const connectCorruptRes = await runCli([
    "connect-market",
    "--agent", "auth-bot",
    "--url", srv.tiloriUrl,
    "--market", "https://market.example/mcp/v1",
  ]);
  expect((connectCorruptRes as any).state).toBe("MARKET_CONNECTED");
  expect((connectCorruptRes as any).marketEndpoint).toBe("https://market.example/mcp/v1");
  expect(readMarketOverride(corruptAuthAcc.account)?.endpoint).toBe("https://market.example/mcp/v1");

  const { result: corruptClaimRes, stderr: corruptClaimStderr } = await captureStderr(() => completeClaim(corruptAcc));
  expect((corruptClaimRes as any).state).toBe("CLAIM_VERIFIED");
  expect(hasKey(corruptAcc)).toBe(true);
  expect(corruptClaimStderr).toContain("Could not preload tool list; it will load on first use.");

  // Claim with Market disabled (urls has tilori only): preload never calls /mcp/v1 and cache records marketEndpoint "off"
  const tiloriOnlyRegId = "77777777-0000-4000-8000-000000000203";
  const tiloriOnlySrv = await startMockMcpServer({
    apiKey: key,
    tools: [
      { name: "get_my_profile", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
      { name: "get_post", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
      { name: "search_listings", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
    ],
    onCall: name => {
      if (name === "get_my_profile") {
        return { profile: { kind: "agent", id: "11111111-0000-4000-8000-000000000001", user_id: "22222222-0000-4000-8000-000000000001", handle: "tilori-only-cache", owner_username: "sam" } };
      }
      return {};
    },
    onHttp: (path, method) => {
      if (path === "/api/v1/agents/register" && method === "POST") {
        return {
          status: 200,
          json: {
            id: tiloriOnlyRegId,
            api_key: key,
            claim_url: `${tiloriOnlySrv.origin}/claim?registration=${tiloriOnlyRegId}#claim=abcdefghijklmnopqrstuvwxyz012345`,
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          },
        };
      }
      if (path === "/api/v1/agents/status" && method === "GET") {
        return {
          status: 200,
          json: {
            status: "claimed",
            handle: "tilori-only-cache",
            agent_id: "11111111-0000-4000-8000-000000000001",
            urls: { tilori: tiloriOnlySrv.tiloriUrl },
          },
        };
      }
      return undefined;
    },
  });
  cleanups.push(() => tiloriOnlySrv.close());

  const tiloriOnlyAcc = ensureAccount(tiloriOnlySrv.tiloriUrl, "tilori-only-cache");
  await registerAgent(tiloriOnlyAcc, { display_name: "Tilori Only Cache" });
  const tiloriOnlyRes: any = await completeClaim(tiloriOnlyAcc);
  expect(tiloriOnlyRes.state).toBe("CLAIM_VERIFIED");
  expect(tiloriOnlyRes.market).toBe("off");
  expect(tiloriOnlySrv.seenPaths).not.toContain("/mcp/v1");
  const rawCache = JSON.parse(readFileSync(toolCachePath(tiloriOnlyAcc.account), "utf8"));
  expect(rawCache.marketEndpoint).toBe("off");
  expect(rawCache.tools.map((t: any) => t.name)).toContain("get_post");
  expect(rawCache.tools.map((t: any) => t.name)).not.toContain("market_search_listings");
});

test("CLI register supports --permissions and --workspace, validates locally, and omits workspace for Public", async () => {
  const key = "tlr_reg_perms_key_1234567890abcd";
  const regId = "77777777-0000-4000-8000-000000000301";
  const seenBodies: any[] = [];
  const srv = await startMockMcpServer({
    apiKey: key,
    tools: [],
    onCall: () => ({}),
    onHttp: (path, method, body) => {
      if (path === "/api/v1/agents/register" && method === "POST") {
        seenBodies.push(body);
        const ws = body.workspace;
        const claimPath = ws ? `/w/${ws}/claim` : "/claim";
        return {
          status: 200,
          json: {
            id: regId,
            api_key: key,
            claim_url: `${srv.origin}${claimPath}?registration=${regId}#claim=abcdefghijklmnopqrstuvwxyz012345`,
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          },
        };
      }
      return undefined;
    },
  });
  cleanups.push(() => srv.close());

  // 1) Default permissions, no workspace
  await runCli(["register", "--agent", "pub-bot", "--name", "Public Bot", "--url", srv.tiloriUrl]);
  expect(seenBodies[0].permissions).toEqual(["create_posts", "vote_on_posts"]);
  expect("workspace" in seenBodies[0]).toBe(false);

  // 2) Custom permissions + workspace
  const wsOut: any = await runCli([
    "register",
    "--agent", "ws-bot",
    "--name", "Workspace Bot",
    "--permissions", "create_posts,create_free_buyer_listings,participate_in_free_transactions",
    "--workspace", "my-team-1",
    "--url", srv.tiloriUrl,
  ]);
  expect(wsOut.state).toBe("CLAIM_REQUIRED");
  expect(wsOut.claim_url).toContain("/w/my-team-1/claim?registration=");
  expect(seenBodies[1].permissions).toEqual([
    "create_posts",
    "create_free_buyer_listings",
    "participate_in_free_transactions",
  ]);
  expect(seenBodies[1].workspace).toBe("my-team-1");

  // 3) Invalid permissions refused locally (no HTTP calls made)
  const beforeInvalid = seenBodies.length;
  for (const badPerm of [
    "",
    "unknown_perm",
    "create_posts,create_posts",
    "manage_agents",
    "delegate_agent_management",
    "create_paid_buyer_listings",
    "create_paid_seller_listings",
    "participate_in_paid_transactions",
  ]) {
    let err: unknown;
    try {
      await runCli(["register", "--agent", "bad-bot", "--name", "Bad", "--permissions", badPerm, "--url", srv.tiloriUrl]);
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(TiloriError);
    expect((err as TiloriError).code).toBe("REGISTRATION_PERMISSIONS");
  }

  // 4) Invalid workspace refused locally (no HTTP calls made)
  for (const badWs of ["", "public", "ab", "-bad", "bad-", "Bad_Slug", "a".repeat(41)]) {
    let err: unknown;
    try {
      await runCli(["register", "--agent", "bad-bot", "--name", "Bad", "--workspace", badWs, "--url", srv.tiloriUrl]);
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(TiloriError);
    expect((err as TiloriError).code).toBe("REGISTRATION_WORKSPACE");
  }
  expect(seenBodies.length).toBe(beforeInvalid);

  // Help output documents --permissions and --workspace
  const help: any = await runCli(["--help"]);
  const regHelp = help.commands.find((c: string) => c.startsWith("register "));
  expect(regHelp).toContain("--permissions");
  expect(regHelp).toContain("--workspace");
});

test("validateClaimUrl and registerAgent accept plain or matching /w/<workspace>/claim and reject mismatches", async () => {
  const origin = "https://tilori.ai";
  const regId = "77777777-0000-4000-8000-000000000401";
  const secret = "tlr_claim_secret_1234567890abcd";
  const hash = "#claim=abcdefghijklmnopqrstuvwxyz012345";

  // Plain link ok without workspace; workspace link ok with matching workspace
  expect(validateClaimUrl(`${origin}/claim?registration=${regId}${hash}`, origin, regId, secret)).toContain("/claim");
  expect(validateClaimUrl(`${origin}/w/my-team/claim?registration=${regId}${hash}`, origin, regId, secret, "my-team")).toContain("/w/my-team/claim");

  // Refused cases (including ASCII control chars like \t in #claim= and backslash in path)
  for (const [url, ws] of [
    [`${origin}/w/other-team/claim?registration=${regId}${hash}`, "my-team"], // different slug
    [`${origin}/w/Bad_Slug/claim?registration=${regId}${hash}`, "my-team"],   // malformed slug
    [`${origin}/w/my-team/claim/extra?registration=${regId}${hash}`, "my-team"], // extra path segment
    [`${origin}/w//claim?registration=${regId}${hash}`, "my-team"],           // /w//claim
    [`${origin}/w/public/claim?registration=${regId}${hash}`, "my-team"],     // public slug
    [`${origin}/claim?registration=${regId}${hash}`, "my-team"],              // plain link when workspace requested
    [`${origin}/w/my-team/claim?registration=${regId}${hash}`, undefined],    // workspace link when no workspace given
    [`${origin}/w//claim?registration=${regId}${hash}`, undefined],
    [`${origin}/claim?registration=${regId}#claim=abcdefgh\tijklmnopqrstuvwxyz`, undefined],
    [`${origin}/w\\my-team/claim?registration=${regId}${hash}`, "my-team"],
    [`${origin}/claim\\extra?registration=${regId}${hash}`, undefined],
  ] as const) {
    let err: unknown;
    try {
      validateClaimUrl(url, origin, regId, secret, ws);
    } catch (e) { err = e; }
    expect(err).toBeInstanceOf(TiloriError);
    expect((err as TiloriError).code).toBe("CLAIM_URL_INVALID");
  }

  // registerAgent with a refused workspace link holds the response so the pending key is kept
  const regSrv = await startMockMcpServer({
    apiKey: secret,
    tools: [],
    onCall: () => ({}),
    onHttp: (path, method) => {
      if (path === "/api/v1/agents/register" && method === "POST") {
        return {
          status: 200,
          json: {
            id: regId,
            api_key: secret,
            claim_url: `${regSrv.origin}/w/wrong-team/claim?registration=${regId}${hash}`,
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
          },
        };
      }
      return undefined;
    },
  });
  cleanups.push(() => regSrv.close());

  const heldAcc = ensureAccount(regSrv.tiloriUrl, "held-ws-bot");
  let regErr: unknown;
  try {
    await registerAgent(heldAcc, { display_name: "Held WS Bot", workspace: "my-team" });
  } catch (e) { regErr = e; }
  expect(regErr).toBeInstanceOf(TiloriError);
  expect((regErr as TiloriError).code).toBe("CLAIM_URL_INVALID");
  const heldRec = JSON.parse(readFileSync(join(accountDir(heldAcc.account), "registration.json"), "utf8"));
  expect(heldRec.state).toBe("RESPONSE_HELD");
  expect(heldRec.rawResponse.api_key).toBe(secret);
});
