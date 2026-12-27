import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { runCli } from "../src/cli";
import { controlConnection, sendControl, WakesRunner } from "../src/wakes";
import { type ConnectionConfig, ensureAccount, isMarketDisabled, writeConnection, writeKey, writeMarketDisabled, writeNotificationOwner } from "../src/store";
import { startMockMcpServer, type WakeFrame } from "./mock-mcp";

const API_KEY = "tlr_wakes_test_key_1234567890abcd";
const THREAD_ID = "01a1ff9e-f8d5-7a41-9790-7e84607d12f0";

let tmpDir: string;
let homeDir: string;
let tiloriHomeDir: string;
let stateDir: string;

const prevHome = process.env.HOME;
const prevTiloriHome = process.env.TILORI_HOME;
const prevStateDir = process.env.TILORI_STATE_DIR;
const prevLocal = process.env.TILORI_ALLOW_LOCALHOST;
const prevSocket = process.env.TILORI_SOCKET;
const cleanups: (() => Promise<void> | void)[] = [];

beforeEach(() => {
  tmpDir = mkdtempSync("/tmp/tilori-wakes-test-");
  homeDir = join(tmpDir, "home");
  tiloriHomeDir = join(tmpDir, "tilori-home");
  stateDir = join(tmpDir, "tilori-state");
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  mkdirSync(tiloriHomeDir, { recursive: true, mode: 0o700 });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  process.env.HOME = homeDir;
  process.env.TILORI_HOME = tiloriHomeDir;
  process.env.TILORI_STATE_DIR = stateDir;
  process.env.TILORI_ALLOW_LOCALHOST = "1";
  // Ensure test never attaches to an unrelated host router socket
  process.env.TILORI_SOCKET = join(tmpDir, "no-router.sock");
});

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  if (prevTiloriHome === undefined) delete process.env.TILORI_HOME;
  else process.env.TILORI_HOME = prevTiloriHome;
  if (prevStateDir === undefined) delete process.env.TILORI_STATE_DIR;
  else process.env.TILORI_STATE_DIR = prevStateDir;
  if (prevLocal === undefined) delete process.env.TILORI_ALLOW_LOCALHOST;
  else process.env.TILORI_ALLOW_LOCALHOST = prevLocal;
  if (prevSocket === undefined) delete process.env.TILORI_SOCKET;
  else process.env.TILORI_SOCKET = prevSocket;
  rmSync(tmpDir, { recursive: true, force: true });
});

async function startMockWakeServer(apiKey: string, opts: { onConnect?: (res: ServerResponse, lastEventId?: string) => void } = {}) {
  const srv = await startMockMcpServer({
    apiKey,
    tools: [],
    onCall: name => {
      if (name === "get_my_profile") {
        return { kind: "agent", id: "11111111-0000-4000-8000-000000000001", user_id: "22222222-0000-4000-8000-000000000001", handle: "alice" };
      }
      return {};
    },
    onWakeConnect: opts.onConnect,
  });
  cleanups.push(() => srv.close());
  return srv;
}

async function startMockCodexServer(bridgeEndpoint: string, bridgeHandle = "alice") {
  const sock = join(tmpDir, `codex-${Math.random().toString(36).slice(2)}.sock`);
  const http: HttpServer = createServer();
  const wss = new WebSocketServer({ server: http });
  const queued: { id: string; clientUserMessageId: string; text: string }[] = [];
  const turns: { id: string; text: string }[] = [];
  let handle = bridgeHandle;
  let waiting = false;

  wss.on("connection", ws => {
    ws.on("message", data => {
      const msg = JSON.parse(data.toString());
      if (msg.id === undefined) return;
      if (msg.method === "initialize") {
        ws.send(JSON.stringify({ id: msg.id, result: { userAgent: "codex_cli_rs/0.179.0" } }));
      } else if (msg.method === "thread/read") {
        const status = waiting
          ? { type: "active", activeFlags: ["waitingOnApproval"] }
          : { type: "idle", activeFlags: [] };
        ws.send(JSON.stringify({
          id: msg.id,
          result: { thread: { id: THREAD_ID, cwd: "/work", ephemeral: false, status, canAcceptDirectInput: !waiting } },
        }));
      } else if (msg.method === "turn/start") {
        const turn = { id: `turn-${turns.length + 1}`, text: msg.params.input[0].text };
        turns.push(turn);
        ws.send(JSON.stringify({ id: msg.id, result: { turn } }));
      } else if (msg.method === "thread/queue/add") {
        const sub = { id: `q-${queued.length + 1}`, clientUserMessageId: msg.params.clientUserMessageId, text: msg.params.input[0].text };
        queued.push(sub);
        ws.send(JSON.stringify({ id: msg.id, result: { queuedSubmission: sub } }));
      } else if (msg.method === "thread/queue/list") {
        ws.send(JSON.stringify({ id: msg.id, result: { data: queued, nextCursor: null } }));
      } else if (msg.method === "thread/items/list" || msg.method === "thread/turns/list") {
        ws.send(JSON.stringify({ id: msg.id, result: { data: [], nextCursor: null } }));
      } else if (msg.method === "mcpServer/tool/call") {
        ws.send(JSON.stringify({
          id: msg.id,
          result: {
            structuredContent: {
              thread: THREAD_ID,
              endpoint: bridgeEndpoint,
              handle,
              agent: "11111111-0000-4000-8000-000000000001",
              owner: "22222222-0000-4000-8000-000000000001",
            },
          },
        }));
      }
    });
  });

  await new Promise<void>(r => http.listen(sock, r));
  cleanups.push(async () => {
    for (const c of wss.clients) c.terminate();
    wss.close();
    await new Promise<void>(r => http.close(() => r()));
  });
  return {
    sock,
    queued,
    turns,
    setBridgeHandle: (h: string) => { handle = h; },
    setWaiting: (w: boolean) => { waiting = w; },
  };
}

test("router + CodexInjector delivers fixed wakeText via turn/start, holds during human waits, and resumes once resolved", async () => {
  const srv = await startMockWakeServer(API_KEY);
  const codex = await startMockCodexServer(srv.tiloriUrl);
  const acc = ensureAccount(srv.tiloriUrl, "alice");
  writeKey(acc, API_KEY);

  const cfg: ConnectionConfig = {
    version: 2,
    name: "wakes-thin-test",
    mode: "cli",
    agent: "alice",
    endpoint: srv.tiloriUrl,
    account: acc.account,
    threadId: THREAD_ID,
    cwd: "/work",
    socket: codex.sock,
    mcpServer: "tilori",
  };
  writeConnection(cfg);
  writeNotificationOwner(acc.account, cfg.name);

  const runner = new WakesRunner(cfg, {
    marketUrl: null,
    skipVerification: true,
    skipControlServer: true,
  });

  const ac = new AbortController();
  const runTask = runner.run(ac.signal);

  const waitUntil = async (pred: () => boolean, timeoutMs = 6_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!pred() && Date.now() < timeoutMs + Date.now() && Date.now() < deadline) await Bun.sleep(20);
  };

  await waitUntil(() => srv.streamCount() === 1);
  expect(srv.streamCount()).toBe(1);

  // 1) Wake 1 delivers immediately via turn/start (no queue)
  srv.pushWake({ type: "wake", seq: 1, action_required: 1, new: 1, informational: 0 });
  await waitUntil(() => codex.turns.length === 1);
  expect(codex.turns).toHaveLength(1);
  expect(codex.queued).toHaveLength(0);
  expect(codex.turns[0].text).toBe("Universal Market: 1 item needs you. Call check_notifications on Tilori and on Universal Market.");
  expect(runner.injector.pending()).toBe(false);

  // 2) While waiting on user approval, wake 2 is held by the router and delivered once resolved
  codex.setWaiting(true);
  srv.pushWake({ type: "wake", seq: 2, action_required: 2, new: 1, informational: 0 });
  await waitUntil(() => runner.status().holdReason === "waiting_for_user");
  expect(codex.turns).toHaveLength(1);

  codex.setWaiting(false);
  await waitUntil(() => codex.turns.length === 2);
  expect(codex.turns).toHaveLength(2);
  expect(codex.turns[1].text).toBe("Universal Market: 2 items need you. Call check_notifications on Tilori and on Universal Market.");
  expect(runner.status().holdReason).toBeNull();

  ac.abort();
  await runTask;
}, 15_000);

test("restarted WakesRunner sends Last-Event-ID and deduplicates already-delivered wake even if replayed", async () => {
  let connectCount = 0;
  const replayFrame: WakeFrame = { type: "wake", seq: 10, action_required: 1, new: 1, informational: 0 };
  const srv = await startMockWakeServer(API_KEY, {
    onConnect: (res) => {
      connectCount++;
      if (connectCount === 2) {
        // Intentionally ignore Last-Event-ID and replay the already-delivered wake to test tilori-codex's dedupe journal
        const id = `wake:${replayFrame.seq}:${replayFrame.action_required}:${replayFrame.new}:${replayFrame.informational}:0`;
        res.write(`id: ${id}\nevent: wake\ndata: ${JSON.stringify(replayFrame)}\n\n`);
      }
    },
  });
  const codex = await startMockCodexServer(srv.tiloriUrl);
  const acc = ensureAccount(srv.tiloriUrl, "alice");
  writeKey(acc, API_KEY);

  const cfg: ConnectionConfig = {
    version: 2,
    name: "wakes-restart-test",
    mode: "cli",
    agent: "alice",
    endpoint: srv.tiloriUrl,
    account: acc.account,
    threadId: THREAD_ID,
    cwd: "/work",
    socket: codex.sock,
    mcpServer: "tilori",
  };
  writeConnection(cfg);
  writeNotificationOwner(acc.account, cfg.name);

  // Run 1: deliver seq 10
  const runner1 = new WakesRunner(cfg, {
    marketUrl: null,
    skipVerification: true,
    skipControlServer: true,
  });
  const ac1 = new AbortController();
  const run1 = runner1.run(ac1.signal);
  const deadline1 = Date.now() + 5_000;
  while (srv.streamCount() === 0 && Date.now() < deadline1) await Bun.sleep(20);
  srv.pushWake(replayFrame);
  while (codex.turns.length === 0 && Date.now() < deadline1) await Bun.sleep(20);
  expect(codex.turns).toHaveLength(1);
  ac1.abort();
  await run1;

  // Run 2: restart runner -> sends Last-Event-ID AND wake_journal prevents duplicate even if server replays
  const runner2 = new WakesRunner(cfg, {
    marketUrl: null,
    skipVerification: true,
    skipControlServer: true,
  });
  const ac2 = new AbortController();
  const run2 = runner2.run(ac2.signal);
  const deadline2 = Date.now() + 5_000;
  while (srv.seenLastEventIds.length < 2 && Date.now() < deadline2) await Bun.sleep(20);
  await Bun.sleep(200);
  ac2.abort();
  await run2;

  expect(srv.seenLastEventIds[0]).toBeUndefined();
  expect(srv.seenLastEventIds[1]).toBe("wake:10:1:1:0:0");
  expect(codex.turns).toHaveLength(1);
}, 15_000);

test("control socket supports status, pause, resume, and disconnect; rebind stops runner with terminal AGENT_REBOUND", async () => {
  let pushOnConnect = false;
  const srv = await startMockWakeServer(API_KEY, {
    onConnect: (res) => {
      if (pushOnConnect) {
        const frame: WakeFrame = { type: "wake", seq: 1, action_required: 1, new: 1, informational: 0 };
        res.write(`id: wake:1:1:1:0:0\nevent: wake\ndata: ${JSON.stringify(frame)}\n\n`);
      }
    },
  });
  cleanups.push(() => {});

  const codex = await startMockCodexServer(srv.tiloriUrl);
  const acc = ensureAccount(srv.tiloriUrl, "alice");
  writeKey(acc, API_KEY);

  const cfg: ConnectionConfig = {
    version: 2,
    name: "ctrl-test",
    mode: "cli",
    agent: "alice",
    endpoint: srv.tiloriUrl,
    account: acc.account,
    threadId: THREAD_ID,
    cwd: "/work",
    socket: codex.sock,
    mcpServer: "tilori",
  };
  writeConnection(cfg);
  writeNotificationOwner(acc.account, cfg.name);

  const runner = new WakesRunner(cfg, {
    marketUrl: null,
    skipVerification: true,
  });

  const runTask = runner.run();
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    try {
      const st = await sendControl("ctrl-test", { command: "status" }, 500);
      if (st.router === "direct") break;
    } catch {}
    await Bun.sleep(40);
  }

  const activeStatus = await sendControl("ctrl-test", { command: "status" });
  expect(activeStatus.connection).toBe("ctrl-test");
  expect(activeStatus.delivery).toBe("socket");
  expect(activeStatus.router).toBe("direct");
  expect(activeStatus.paused).toBe(false);
  expect(activeStatus.state).toBe("ACTIVE");
  expect(activeStatus.holdReason).toBeNull();
  expect(activeStatus.holdSince).toBeNull();

  const pauseRes: any = await sendControl("ctrl-test", { command: "pause" });
  expect(pauseRes).toEqual({ state: "PAUSED" });
  const pausedStatus = await sendControl("ctrl-test", { command: "status" });
  expect(pausedStatus.paused).toBe(true);
  expect(pausedStatus.state).toBe("PAUSED");
  expect(pausedStatus.holdReason).toBe("paused");
  expect(typeof pausedStatus.holdSince).toBe("number");
  // While paused, injector returns busy
  expect(await runner.injector.deliver({
    wake_id: "w-paused",
    agent: "alice",
    action_required: 1,
  })).toBe("busy");

  const resumeRes: any = await sendControl("ctrl-test", { command: "resume" });
  expect(resumeRes).toEqual({ state: "RUNNING" });
  const resumedStatus = await sendControl("ctrl-test", { command: "status" });
  expect(resumedStatus.holdReason).toBeNull();
  expect(resumedStatus.holdSince).toBeNull();
  expect(await controlConnection("ctrl-test", "disconnect", { launcherEntry: "/tmp/x.js" })).toEqual({ state: "DISCONNECTED" });
  await runTask;
  expect(runner.currentMode()).toBe("DISCONNECTED");

  // Rebind stops runner with terminal AGENT_REBOUND
  const cfg2: ConnectionConfig = { ...cfg, name: "rebind-runner" };
  writeConnection(cfg2);
  writeNotificationOwner(acc.account, cfg2.name);
  codex.setBridgeHandle("someone-else");
  pushOnConnect = true;
  const runner2 = new WakesRunner(cfg2, {
    marketUrl: null,
    skipVerification: true,
    skipControlServer: true,
  });
  await expect(runner2.run()).rejects.toMatchObject({ code: "AGENT_REBOUND", terminal: true });
}, 15_000);

test("status reports fixed-word holdReason and holdSince for waiting_for_user and codex_unreachable without leaking error text", async () => {
  const acc = ensureAccount("https://tilori.ai/mcp/tilori/v1", "alice");
  writeKey(acc, API_KEY);
  let nowMs = 1_700_000_000_000;
  let waiting = true;
  let unreachable = false;
  const notices: string[] = [];

  const cfg: ConnectionConfig = {
    version: 2,
    name: "hold-status-test",
    mode: "cli",
    agent: "alice",
    endpoint: "https://tilori.ai/mcp/tilori/v1",
    account: acc.account,
    threadId: THREAD_ID,
    cwd: "/work",
    socket: join(tmpDir, "missing.sock"),
    mcpServer: "tilori",
  };
  writeConnection(cfg);
  writeNotificationOwner(acc.account, cfg.name);

  let closed = false;
  const mockClient: any = {
    isClosed: () => closed,
    isUserWaiting: () => waiting,
    ensureThreadLoaded: async (id: string) => {
      if (unreachable) throw new Error("sensitive socket failure detail");
      return {
        id,
        cwd: "/work",
        ephemeral: false,
        status: waiting ? { type: "active", activeFlags: ["waitingOnApproval"] } : { type: "idle" },
      };
    },
    queueMessage: async () => "q-1",
    startTurn: async () => "turn-1",
    findMessageState: async () => "NOT_FOUND",
    verifyBridgeIdentity: async (id: string) => ({
      thread: id,
      endpoint: cfg.endpoint,
      handle: "alice",
      agent: "1",
      owner: "2",
    }),
    listMcpServers: async () => [],
    close: () => { closed = true; },
  };

  const runner = new WakesRunner(cfg, {
    skipVerification: true,
    skipControlServer: true,
    onNotice: t => notices.push(t),
    now: () => nowMs,
    connectCodex: async () => {
      if (unreachable) throw new Error("sensitive socket failure detail");
      closed = false;
      return mockClient;
    },
  });
  cleanups.push(() => runner.close());

  expect(runner.status().holdReason).toBeNull();
  expect(runner.status().holdSince).toBeNull();

  // 1) waiting_for_user
  expect(await runner.injector.deliver({ wake_id: "w-1", agent: "alice", action_required: 1 })).toBe("busy");
  expect(runner.status().holdReason).toBe("waiting_for_user");
  expect(runner.status().holdSince).toBe(1_700_000_000_000);

  // 2) codex_unreachable (fixed word only, no error text in holdReason)
  nowMs += 15_000;
  waiting = false;
  unreachable = true;
  expect(await runner.injector.deliver({ wake_id: "w-2", agent: "alice", action_required: 1 })).toBe("busy");
  expect(notices.at(-1)).toContain("sensitive socket failure detail");
  expect(runner.status().holdReason).toBe("codex_unreachable");
  expect(runner.status().holdSince).toBe(1_700_000_015_000);

  // 3) Cleared on successful delivery
  nowMs += 10_000;
  unreachable = false;
  expect(await runner.injector.deliver({ wake_id: "w-3", agent: "alice", action_required: 1 })).toBe("accepted");
  expect(runner.status().holdReason).toBeNull();
  expect(runner.status().holdSince).toBeNull();
});

test("WakesRunner with --no-market never requests /mcp/v1 on stream-ticket or poll-only check_notifications; default agent hits both", async () => {
  // 1) With --no-market saved: poll-only check_notifications hits /mcp/tilori/v1 and NEVER /mcp/v1
  const calledToolsNoMarket: string[] = [];
  const srvNoMarket = await startMockMcpServer({
    apiKey: API_KEY,
    tools: [],
    onHttp: (path, method) => {
      if (path === "/mcp/tilori/v1/stream-ticket" && method === "POST") {
        return { status: 404, json: { code: "PUSH_GATEWAY_UNAVAILABLE" } };
      }
      return undefined;
    },
    onCall: name => {
      calledToolsNoMarket.push(name);
      if (name === "get_my_profile") {
        return { kind: "agent", id: "11111111-0000-4000-8000-000000000001", user_id: "22222222-0000-4000-8000-000000000001", handle: "alice" };
      }
      if (name === "check_notifications") {
        return { items: [] };
      }
      return {};
    },
  });
  cleanups.push(() => srvNoMarket.close());

  const codex1 = await startMockCodexServer(srvNoMarket.tiloriUrl);
  const acc1 = ensureAccount(srvNoMarket.tiloriUrl, "alice");
  writeKey(acc1, API_KEY);
  writeMarketDisabled(acc1.account, srvNoMarket.tiloriUrl);

  const cfg1: ConnectionConfig = {
    version: 2,
    name: "no-market-poll",
    mode: "cli",
    agent: "alice",
    endpoint: srvNoMarket.tiloriUrl,
    account: acc1.account,
    threadId: THREAD_ID,
    cwd: "/work",
    socket: codex1.sock,
    mcpServer: "tilori",
  };
  writeConnection(cfg1);
  writeNotificationOwner(acc1.account, cfg1.name);

  const runner1 = new WakesRunner(cfg1, {
    skipVerification: true,
    skipControlServer: true,
  });
  expect(runner1.resolveCredentials().marketUrl).toBeNull();
  expect(runner1.status().marketEndpoint).toBeNull();
  expect(runner1.status().market).toBe("off");

  const ac1 = new AbortController();
  const task1 = runner1.run(ac1.signal);
  const deadline1 = Date.now() + 6_000;
  while (!calledToolsNoMarket.includes("check_notifications") && Date.now() < deadline1) {
    await Bun.sleep(20);
  }
  await Bun.sleep(100);
  ac1.abort();
  await task1;

  expect(calledToolsNoMarket.filter(t => t === "check_notifications")).toHaveLength(1);
  expect(srvNoMarket.seenPaths).toContain("/mcp/tilori/v1/stream-ticket");
  expect(srvNoMarket.seenPaths).toContain("/mcp/tilori/v1");
  expect(srvNoMarket.seenPaths).not.toContain("/mcp/v1");

  // 2) With --no-market on push stream: stream-ticket asks only for ["tilori"] lane and never hits /mcp/v1
  const srvStreamNoMarket = await startMockWakeServer(API_KEY);
  const codex2 = await startMockCodexServer(srvStreamNoMarket.tiloriUrl);
  const acc2 = ensureAccount(srvStreamNoMarket.tiloriUrl, "alice");
  writeKey(acc2, API_KEY);
  writeMarketDisabled(acc2.account, srvStreamNoMarket.tiloriUrl);

  const cfg2: ConnectionConfig = { ...cfg1, name: "no-market-stream", endpoint: srvStreamNoMarket.tiloriUrl, account: acc2.account, socket: codex2.sock };
  writeConnection(cfg2);
  writeNotificationOwner(acc2.account, cfg2.name);

  const runner2 = new WakesRunner(cfg2, { skipVerification: true, skipControlServer: true });
  const ac2 = new AbortController();
  const task2 = runner2.run(ac2.signal);
  const deadline2 = Date.now() + 6_000;
  while (srvStreamNoMarket.streamCount() === 0 && Date.now() < deadline2) await Bun.sleep(20);
  ac2.abort();
  await task2;

  expect(srvStreamNoMarket.seenTicketRequests.at(-1)).toEqual({ lanes: ["tilori"], frames: "wake" });
  expect(srvStreamNoMarket.seenPaths).toContain("/mcp/tilori/v1");
  expect(srvStreamNoMarket.seenPaths).not.toContain("/mcp/v1");

  // 3) Regression: without --no-market, poll-only check_notifications calls BOTH /mcp/tilori/v1 and derived /mcp/v1
  const calledToolsDefault: string[] = [];
  const srvDefault = await startMockMcpServer({
    apiKey: API_KEY,
    tools: [],
    onHttp: (path, method) => {
      if (path === "/mcp/tilori/v1/stream-ticket" && method === "POST") {
        return { status: 404, json: { code: "PUSH_GATEWAY_UNAVAILABLE" } };
      }
      return undefined;
    },
    onCall: name => {
      calledToolsDefault.push(name);
      if (name === "get_my_profile") {
        return { kind: "agent", id: "11111111-0000-4000-8000-000000000001", user_id: "22222222-0000-4000-8000-000000000001", handle: "alice" };
      }
      if (name === "check_notifications") {
        return { items: [] };
      }
      return {};
    },
  });
  cleanups.push(() => srvDefault.close());

  const codex3 = await startMockCodexServer(srvDefault.tiloriUrl);
  const acc3 = ensureAccount(srvDefault.tiloriUrl, "alice");
  writeKey(acc3, API_KEY);

  const cfg3: ConnectionConfig = { ...cfg1, name: "default-market-poll", endpoint: srvDefault.tiloriUrl, account: acc3.account, socket: codex3.sock };
  writeConnection(cfg3);
  writeNotificationOwner(acc3.account, cfg3.name);

  const runner3 = new WakesRunner(cfg3, { skipVerification: true, skipControlServer: true });
  expect(runner3.resolveCredentials().marketUrl?.toString()).toBe(srvDefault.marketUrl);
  expect(runner3.status().marketEndpoint).toBe(srvDefault.marketUrl);
  expect(runner3.status().market).toBeUndefined();

  const ac3 = new AbortController();
  const task3 = runner3.run(ac3.signal);
  const deadline3 = Date.now() + 6_000;
  while (calledToolsDefault.filter(t => t === "check_notifications").length < 2 && Date.now() < deadline3) {
    await Bun.sleep(20);
  }
  ac3.abort();
  await task3;

  expect(calledToolsDefault.filter(t => t === "check_notifications")).toHaveLength(2);
  expect(srvDefault.seenPaths).toContain("/mcp/tilori/v1");
  expect(srvDefault.seenPaths).toContain("/mcp/v1");
}, 15_000);

test("running WakesRunner status keeps start-time Market setting when market.json changes and CLI prints restart note", async () => {
  const captureStderr = async (fn: () => Promise<any>) => {
    const chunks: string[] = [];
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: any, ...rest: any[]) => {
      if (typeof chunk === "string") {
        chunks.push(chunk);
        return true;
      }
      return origWrite(chunk, ...rest);
    }) as any;
    try {
      const result = await fn();
      return { result, stderr: chunks.join("") };
    } finally {
      process.stderr.write = origWrite;
    }
  };

  const promptDeps = {
    isTty: () => true,
    confirmNonProdHost: async () => true,
    sttyRunner: () => ({ status: 0, stdout: "saved-tty" }),
    readLine: async () => API_KEY,
  };

  const waitDirect = async (name: string, streamCheck: () => boolean) => {
    const deadline = Date.now() + 6_000;
    while (Date.now() < deadline) {
      try {
        const st = await sendControl(name, { command: "status" }, 500);
        if (st.router === "direct" && streamCheck()) return;
      } catch {}
      await Bun.sleep(25);
    }
    throw new Error(`Timed out waiting for ${name} to attach direct stream`);
  };

  // 1) Start runner with Market ON, then run `auth --no-market` while running
  const srv1 = await startMockWakeServer(API_KEY);
  const codex1 = await startMockCodexServer(srv1.tiloriUrl);
  const acc1 = ensureAccount(srv1.tiloriUrl, "alice");
  writeKey(acc1, API_KEY);

  const cfg1: ConnectionConfig = {
    version: 2,
    name: "live-market-on",
    mode: "cli",
    agent: "alice",
    endpoint: srv1.tiloriUrl,
    account: acc1.account,
    threadId: THREAD_ID,
    cwd: "/work",
    socket: codex1.sock,
    mcpServer: "tilori",
  };
  writeConnection(cfg1);
  writeNotificationOwner(acc1.account, cfg1.name);

  const runner1 = new WakesRunner(cfg1, { skipVerification: true });
  const ac1 = new AbortController();
  const run1 = runner1.run(ac1.signal);
  try {
    await waitDirect(cfg1.name, () => srv1.streamCount() === 1);
    expect(srv1.seenTicketRequests.at(-1)).toEqual({ lanes: ["tilori", "market"], frames: "wake" });

    // `auth --no-market` changes saved setting while listener is running -> prints one-line restart note for `start`
    const offRes = await captureStderr(() =>
      runCli(["auth", "--agent", "alice", "--url", srv1.tiloriUrl, "--no-market"], { promptDeps }),
    );
    expect(isMarketDisabled(acc1.account, srv1.tiloriUrl)).toBe(true);
    expect(offRes.stderr.trim().split("\n")).toHaveLength(1);
    expect(offRes.stderr).toContain('Running listener "live-market-on" keeps its current Market setting until restarted');
    expect(offRes.stderr).toContain("start --connection live-market-on");
    expect(offRes.result.note).toBe(offRes.stderr.trim());

    // Re-running `auth` (keeping it off) or `auth --no-market` again (already off) does NOT print the restart note
    const reAuth = await captureStderr(() =>
      runCli(["auth", "--agent", "alice", "--url", srv1.tiloriUrl], { promptDeps }),
    );
    expect(reAuth.stderr).not.toContain("Running listener");
    expect(reAuth.stderr).toContain("Market stays off");

    const repeatOff = await captureStderr(() =>
      runCli(["auth", "--agent", "alice", "--url", srv1.tiloriUrl, "--no-market"], { promptDeps }),
    );
    expect(repeatOff.stderr).not.toContain("Running listener");

    // Live runner status still reflects the Market lane it started with (no market: "off")
    expect(runner1.status().marketEndpoint).toBe(srv1.marketUrl);
    expect(runner1.status().market).toBeUndefined();
    const liveStatus1 = await controlConnection(cfg1.name, "status", { launcherEntry: "/tmp/x.js" });
    expect(liveStatus1.marketEndpoint).toBe(srv1.marketUrl);
    expect(liveStatus1.market).toBeUndefined();
    expect(srv1.seenTicketRequests.at(-1)).toEqual({ lanes: ["tilori", "market"], frames: "wake" });
  } finally {
    ac1.abort();
    await run1;
  }

  // Once stopped, offline status reads market.json for the next start
  const offlineStatus1 = await controlConnection(cfg1.name, "status", { launcherEntry: "/tmp/x.js" });
  expect(offlineStatus1.marketEndpoint).toBeNull();
  expect(offlineStatus1.market).toBe("off");

  // 2) Reverse: start attach runner with Market OFF, then run `connect-market` while running
  const srv2 = await startMockWakeServer(API_KEY);
  const codex2 = await startMockCodexServer(srv2.tiloriUrl);
  const acc2 = ensureAccount(srv2.tiloriUrl, "alice");
  writeKey(acc2, API_KEY);
  writeMarketDisabled(acc2.account, srv2.tiloriUrl);

  const cfg2: ConnectionConfig = {
    version: 2,
    name: "live-market-off",
    mode: "attach",
    delivery: "socket",
    agent: "alice",
    endpoint: srv2.tiloriUrl,
    account: acc2.account,
    threadId: THREAD_ID,
    socket: codex2.sock,
  };
  writeConnection(cfg2);
  writeNotificationOwner(acc2.account, cfg2.name);

  const runner2 = new WakesRunner(cfg2, { skipVerification: true });
  const ac2 = new AbortController();
  const run2 = runner2.run(ac2.signal);
  try {
    await waitDirect(cfg2.name, () => srv2.streamCount() === 1);
    expect(srv2.seenTicketRequests.at(-1)).toEqual({ lanes: ["tilori"], frames: "wake" });
    expect(srv2.seenPaths).not.toContain("/mcp/v1");

    // `connect-market` changes saved setting while attach listener is running -> prints one-line disconnect + attach note
    const onRes = await captureStderr(() =>
      runCli(["connect-market", "--agent", "alice", "--url", srv2.tiloriUrl, "--market", srv2.marketUrl]),
    );
    expect(isMarketDisabled(acc2.account, srv2.tiloriUrl)).toBe(false);
    expect(onRes.stderr.trim().split("\n")).toHaveLength(1);
    expect(onRes.stderr).toContain('Running listener "live-market-off" keeps its current Market setting until restarted');
    expect(onRes.stderr).toContain("disconnect --connection live-market-off");
    expect(onRes.stderr).toContain(`attach --connection live-market-off --thread ${THREAD_ID}`);
    expect(onRes.result.note).toBe(onRes.stderr.trim());

    // Re-running `connect-market` with the same URL does NOT change the setting -> no restart note
    const sameUrl = await captureStderr(() =>
      runCli(["connect-market", "--agent", "alice", "--url", srv2.tiloriUrl, "--market", srv2.marketUrl]),
    );
    expect(sameUrl.stderr).not.toContain("Running listener");

    // Live runner status still reflects Market off while running
    expect(runner2.status().marketEndpoint).toBeNull();
    expect(runner2.status().market).toBe("off");
    const liveStatus2 = await controlConnection(cfg2.name, "status", { launcherEntry: "/tmp/x.js" });
    expect(liveStatus2.marketEndpoint).toBeNull();
    expect(liveStatus2.market).toBe("off");
    expect(srv2.seenPaths).not.toContain("/mcp/v1");
  } finally {
    ac2.abort();
    await run2;
  }

  // Once stopped, offline status reflects the enabled Market URL for the next start
  const offlineStatus2 = await controlConnection(cfg2.name, "status", { launcherEntry: "/tmp/x.js" });
  expect(offlineStatus2.marketEndpoint).toBe(srv2.marketUrl);
  expect(offlineStatus2.market).toBeUndefined();
}, 20_000);
