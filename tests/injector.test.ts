import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { type Wake, wakeText } from "@universal-market/tilori-agent";
import { type BridgeIdentity, CodexClient, type MessageState, type ThreadInfo } from "../src/codex";
import { TiloriError } from "../src/errors";
import { CodexInjector, type CodexSocketClient } from "../src/injector";
import { TiloriMcpBridge } from "../src/mcp";
import {
  type ConnectionConfig,
  ConnectionState,
  connectionDir,
  ensureAccount,
  keyFingerprint,
  writeConnection,
  writeKey,
  writeNotificationOwner,
  writePrincipal,
  writeSession,
} from "../src/store";

const THREAD_ID = "01a1ff9e-f8d5-7a41-9790-7e84607d12f0";
const ENDPOINT = "https://tilori.ai/mcp/tilori/v1";
const API_KEY = "tlr_injector_test_key_1234567890";

let tmpDir: string;
const prevStateDir = process.env.TILORI_STATE_DIR;
const cleanups: (() => Promise<void> | void)[] = [];

beforeEach(() => {
  tmpDir = mkdtempSync("/tmp/tilori-injector-test-");
  process.env.TILORI_STATE_DIR = tmpDir;
});

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  if (prevStateDir === undefined) delete process.env.TILORI_STATE_DIR;
  else process.env.TILORI_STATE_DIR = prevStateDir;
  rmSync(tmpDir, { recursive: true, force: true });
});

function makeConfig(overrides: Partial<ConnectionConfig> = {}): ConnectionConfig {
  const acc = ensureAccount(ENDPOINT, overrides.agent ?? "alice");
  writeKey(acc, API_KEY);
  return {
    version: 2,
    name: "test-conn",
    mode: "attach",
    delivery: "socket",
    agent: "alice",
    endpoint: ENDPOINT,
    account: acc.account,
    agentId: "11111111-0000-4000-8000-000000000001",
    ownerId: "22222222-0000-4000-8000-000000000001",
    threadId: THREAD_ID,
    cwd: "/work",
    socket: join(tmpDir, "codex.sock"),
    mcpServer: "tilori",
    ...overrides,
  };
}

function makeMockCodex(opts: {
  threadStatus?: ThreadInfo["status"];
  bridgeHandle?: string;
  ensureThreadError?: Error;
  activeTurnId?: string;
} = {}) {
  const queued: { id: string; text: string }[] = [];
  const turns: { id: string; text: string }[] = [];
  const items: { clientId: string; status: MessageState }[] = [];
  const notifListeners = new Set<(threadId: string, method: string, params: any) => void>();
  let status = opts.threadStatus ?? { type: "idle" };
  let bridgeHandle = opts.bridgeHandle ?? "alice";
  let closed = false;
  let queueCalls = 0;
  let startTurnCalls = 0;
  let findCalls = 0;
  let ensureCalls = 0;

  const client: CodexSocketClient = {
    isClosed: () => closed,
    isUserWaiting: () => {
      const flags = status.activeFlags ?? [];
      return flags.includes("waitingOnApproval") || flags.includes("waitingOnUserInput");
    },
    async ensureThreadLoaded(threadId: string): Promise<ThreadInfo> {
      ensureCalls++;
      if (opts.ensureThreadError) throw opts.ensureThreadError;
      return { id: threadId, cwd: "/work", ephemeral: false, status };
    },
    async queueMessage(_threadId: string, clientUserMessageId: string, text: string): Promise<string> {
      queueCalls++;
      queued.push({ id: clientUserMessageId, text });
      return `q-${queued.length}`;
    },
    async startTurn(_threadId: string, text: string): Promise<string> {
      startTurnCalls++;
      const turnId = status.type === "active" && opts.activeTurnId ? opts.activeTurnId : `turn-${turns.length + 1}`;
      turns.push({ id: turnId, text });
      return turnId;
    },
    async findMessageState(_threadId: string, clientUserMessageId: string): Promise<MessageState> {
      findCalls++;
      if (queued.some(q => q.id === clientUserMessageId)) return "QUEUED";
      const item = items.find(i => i.clientId === clientUserMessageId);
      return item ? item.status : "NOT_FOUND";
    },
    async isMessageQueued(_threadId: string, clientUserMessageId: string): Promise<boolean> {
      return queued.some(q => q.id === clientUserMessageId);
    },
    onThreadNotification(listener) {
      notifListeners.add(listener);
      return () => notifListeners.delete(listener);
    },
    async verifyBridgeIdentity(threadId: string): Promise<BridgeIdentity> {
      return {
        thread: threadId,
        endpoint: ENDPOINT,
        handle: bridgeHandle,
        agent: "11111111-0000-4000-8000-000000000001",
        owner: "22222222-0000-4000-8000-000000000001",
      };
    },
    async listMcpServers() {
      return [{ name: "tilori", runtimeStatus: "connected", httpOrigin: null }];
    },
    close() {
      closed = true;
    },
  };

  return {
    client,
    queued,
    turns,
    items,
    setStatus: (s: ThreadInfo["status"]) => { status = s; },
    setBridgeHandle: (h: string) => { bridgeHandle = h; },
    emitNotification: (threadId: string, method: string, params: any = {}) => {
      for (const l of notifListeners) l(threadId, method, params);
    },
    reopen: () => { closed = false; },
    stats: () => ({ queueCalls, startTurnCalls, findCalls, ensureCalls }),
  };
}

function makeWake(id: string, actionRequired = 1, seq?: number): Wake {
  return {
    wake_id: id,
    agent: "alice",
    action_required: actionRequired,
    ...(seq !== undefined ? { seq, new: actionRequired, informational: 0 } : {}),
  };
}

function makeMockQueueCodexBinary(opts: {
  behavior?: "normal" | "trailing-period" | "malformed-output" | "thread-mismatch" | "no-sidecar" | "unsupported-list" | "unsupported-delete";
  otherSubmissionId?: string;
} = {}) {
  const dir = mkdtempSync(join(tmpDir, "mock-codex-bin-"));
  const queueFile = join(dir, "queue.json");
  const methodsLog = join(dir, "sidecar-methods.log");
  const callsLog = join(dir, "queue-cli-calls.log");
  const scriptFile = join(dir, "mock-codex.js");
  const wrapper = join(dir, "codex");

  const initialQueue = opts.otherSubmissionId
    ? [{ id: opts.otherSubmissionId, threadId: THREAD_ID, text: "user text" }]
    : [];
  writeFileSync(queueFile, JSON.stringify(initialQueue));
  writeFileSync(methodsLog, "");
  writeFileSync(callsLog, "");

  writeFileSync(scriptFile, `
    import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
    import { randomUUID } from "node:crypto";
    import { createInterface } from "node:readline";

    const mode = ${JSON.stringify(opts.behavior ?? "normal")};
    const queueFile = ${JSON.stringify(queueFile)};
    const methodsLog = ${JSON.stringify(methodsLog)};
    const callsLog = ${JSON.stringify(callsLog)};
    const args = process.argv.slice(2);

    if (args[0] === "queue") {
      const threadIdx = args.indexOf("--thread");
      const msgIdx = args.indexOf("--message");
      const threadId = threadIdx >= 0 ? args[threadIdx + 1] : "";
      const text = msgIdx >= 0 ? args[msgIdx + 1] : "";
      const id = randomUUID();
      const current = JSON.parse(readFileSync(queueFile, "utf8"));
      current.push({ id, threadId, text });
      writeFileSync(queueFile, JSON.stringify(current));
      appendFileSync(callsLog, JSON.stringify({ id, threadId, text }) + "\\n");

      if (mode === "malformed-output") {
        process.stdout.write("Queued successfully\\n");
      } else if (mode === "thread-mismatch") {
        process.stdout.write(\`Queued message \${id} for thread 99999999-9999-4999-8999-999999999999\\n\`);
      } else if (mode === "trailing-period") {
        process.stdout.write(\`Queued message \${id} for thread \${threadId}.\\n\`);
      } else {
        process.stdout.write(\`Queued message \${id} for thread \${threadId}\\n\`);
      }
      process.exit(0);
    }

    if (args[0] === "app-server") {
      if (mode === "no-sidecar") {
        process.stderr.write("unknown command app-server\\n");
        process.exit(2);
      }
      const rl = createInterface({ input: process.stdin });
      rl.on("line", line => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        appendFileSync(methodsLog, msg.method + "\\n");
        if (msg.id === undefined) return;
        if (msg.method === "initialize") {
          process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "mock-codex/0.179.0" } }) + "\\n");
          return;
        }
        if (msg.method === "thread/queue/list") {
          if (mode === "unsupported-list") {
            process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32601, message: "Method not found" } }) + "\\n");
            return;
          }
          const current = JSON.parse(readFileSync(queueFile, "utf8"))
            .filter(item => item.threadId === msg.params?.threadId);
          process.stdout.write(JSON.stringify({ id: msg.id, result: { data: current, nextCursor: null } }) + "\\n");
          return;
        }
        if (msg.method === "thread/queue/delete") {
          if (mode === "unsupported-delete") {
            process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32601, message: "Method not found" } }) + "\\n");
            return;
          }
          const current = JSON.parse(readFileSync(queueFile, "utf8"));
          const targetId = msg.params?.queuedSubmissionId;
          const targetThread = msg.params?.threadId;
          const next = current.filter(item => !(item.id === targetId && item.threadId === targetThread));
          const deleted = next.length < current.length;
          writeFileSync(queueFile, JSON.stringify(next));
          process.stdout.write(JSON.stringify({ id: msg.id, result: { deleted } }) + "\\n");
          return;
        }
        process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32601, message: "Method not found" } }) + "\\n");
      });
    }
  `);

  writeFileSync(
    wrapper,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --no-env-file --config=/dev/null ${JSON.stringify(scriptFile)} "$@"\n`,
    { mode: 0o700 },
  );

  return {
    binary: wrapper,
    readQueue: () => JSON.parse(readFileSync(queueFile, "utf8")) as { id: string; threadId: string; text: string }[],
    writeQueue: (items: { id: string; threadId: string; text: string }[]) => writeFileSync(queueFile, JSON.stringify(items)),
    readMethods: () => readFileSync(methodsLog, "utf8").trim().split("\n").filter(Boolean),
    readCalls: () => readFileSync(callsLog, "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)),
  };
}

test("socket delivery delivers via turn/start on idle and active threads (no thread/queue/add), with pending=false and retract=false", async () => {
  const cfg = makeConfig();
  const state = new ConnectionState(connectionDir(cfg.name));
  const mock = makeMockCodex({ activeTurnId: "turn-active-1" });
  const injector = new CodexInjector(cfg, state, {
    connectCodex: async () => mock.client,
    skipVerification: true,
  });
  cleanups.push(() => injector.close(), () => state.close());
  expect(injector.kind).toBe("codex-desktop");
  expect(injector.pending()).toBe(false);

  // 1) Idle thread -> one turn/start, zero queue/add
  const wake1 = makeWake("wake-idle-1", 3, 1);
  expect(await injector.deliver(wake1)).toBe("accepted");
  expect(mock.stats().startTurnCalls).toBe(1);
  expect(mock.stats().queueCalls).toBe(0);
  expect(mock.turns).toEqual([{ id: "turn-1", text: "Universal Market: 3 items need you. Call check_notifications on Tilori and on Universal Market." }]);
  expect(injector.pending()).toBe(false);
  expect(await injector.retract()).toBe(false);

  // 2) Active turn (no waiting flags) -> steers via turn/start immediately (no queue/add)
  mock.setStatus({ type: "active", activeFlags: [] });
  const wake2 = makeWake("wake-active-2", 4, 2);
  expect(await injector.deliver(wake2)).toBe("accepted");
  expect(mock.stats().startTurnCalls).toBe(2);
  expect(mock.stats().queueCalls).toBe(0);
  expect(mock.turns[1]).toEqual({ id: "turn-active-1", text: wakeText(wake2) });
  expect(injector.pending()).toBe(false);
  expect(await injector.retract()).toBe(false);
});

test("socket delivery holds during approval or user-input waits (including app-server notifications) and delivers once resolved", async () => {
  const dir = mkdtempSync(join(tmpDir, "ws-wait-"));
  const sock = join(dir, "codex.sock");
  const http: HttpServer = createServer();
  const wss = new WebSocketServer({ server: http });
  const startedTurns: { threadId: string; text: string }[] = [];
  let threadStatus: ThreadInfo["status"] = { type: "active", activeFlags: [] };
  let sendNotif!: (method: string, params: any, id?: number) => void;

  wss.on("connection", ws => {
    sendNotif = (method, params, id) => ws.send(JSON.stringify({ ...(id !== undefined ? { id } : {}), method, params }));
    ws.on("message", data => {
      const msg = JSON.parse(data.toString());
      if (msg.id === undefined) return;
      if (msg.method === "initialize") {
        ws.send(JSON.stringify({ id: msg.id, result: { userAgent: "codex_cli_rs/0.179.0" } }));
      } else if (msg.method === "thread/read") {
        ws.send(JSON.stringify({ id: msg.id, result: { thread: { id: THREAD_ID, cwd: "/work", ephemeral: false, status: threadStatus } } }));
      } else if (msg.method === "mcpServer/tool/call") {
        ws.send(JSON.stringify({
          id: msg.id,
          result: {
            structuredContent: {
              thread: THREAD_ID,
              endpoint: ENDPOINT,
              handle: "alice",
              agent: "11111111-0000-4000-8000-000000000001",
              owner: "22222222-0000-4000-8000-000000000001",
            },
          },
        }));
      } else if (msg.method === "turn/start") {
        startedTurns.push({ threadId: msg.params.threadId, text: msg.params.input[0].text });
        ws.send(JSON.stringify({ id: msg.id, result: { turn: { id: `t-${startedTurns.length}` } } }));
      }
    });
  });
  await new Promise<void>(r => http.listen(sock, r));
  cleanups.push(async () => {
    for (const c of wss.clients) c.terminate();
    wss.close();
    await new Promise<void>(r => http.close(() => r()));
  });

  const cfg = makeConfig({ socket: sock });
  const state = new ConnectionState(connectionDir(cfg.name));
  const injector = new CodexInjector(cfg, state, { skipVerification: true });
  cleanups.push(() => injector.close(), () => state.close());

  // 1) Initial delivery connects socket
  expect(await injector.deliver(makeWake("w-init", 1, 1))).toBe("accepted");
  expect(startedTurns).toHaveLength(1);

  // 2) Approval request notification arrives -> hold and return busy without sending turn/start
  sendNotif("item/commandExecution/requestApproval", { threadId: THREAD_ID, turnId: "t-1", itemId: "cmd-1" }, 55);
  await Bun.sleep(20);
  expect(injector.holdState().reason).toBe("waiting_for_user");
  expect(await injector.deliver(makeWake("w-wait-1", 1, 2))).toBe("busy");
  expect(startedTurns).toHaveLength(1);

  // Resolve approval -> delivers
  sendNotif("serverRequest/resolved", { threadId: THREAD_ID, requestId: 55 });
  await Bun.sleep(20);
  expect(injector.holdState().reason).toBeNull();
  expect(await injector.deliver(makeWake("w-wait-1", 1, 2))).toBe("accepted");
  expect(startedTurns).toHaveLength(2);

  // 3) User-input request via thread/status/changed -> hold until activeFlags clears
  sendNotif("thread/status/changed", { threadId: THREAD_ID, status: { type: "active", activeFlags: ["waitingOnUserInput"] } });
  threadStatus = { type: "active", activeFlags: ["waitingOnUserInput"] };
  await Bun.sleep(20);
  expect(await injector.deliver(makeWake("w-wait-2", 2, 3))).toBe("busy");
  expect(startedTurns).toHaveLength(2);

  threadStatus = { type: "idle", activeFlags: [] };
  sendNotif("thread/status/changed", { threadId: THREAD_ID, status: { type: "idle", activeFlags: [] } });
  await Bun.sleep(20);
  expect(await injector.deliver(makeWake("w-wait-2", 2, 3))).toBe("accepted");
  expect(startedTurns).toHaveLength(3);
});

test("first-run socket verification preserves queueMessage and findMessageState before wakes switch to turn/start", async () => {
  const cfg = makeConfig();
  const state = new ConnectionState(connectionDir(cfg.name));
  const mock = makeMockCodex();
  const injector = new CodexInjector(cfg, state, {
    connectCodex: async () => mock.client,
  });
  cleanups.push(() => injector.close(), () => state.close());

  expect(await injector.deliver(makeWake("w-preverify", 1, 1))).toBe("busy");
  expect(mock.stats().queueCalls).toBe(1);
  expect(mock.stats().startTurnCalls).toBe(0);

  const verifyId = state.get("verify_client_id")!;
  expect(verifyId).toBeDefined();
  mock.queued.pop();
  mock.items.push({ clientId: verifyId, status: "COMPLETED" });

  expect(await injector.deliver(makeWake("w-afterverify", 1, 2))).toBe("accepted");
  expect(state.isVerified()).toBe(true);
  expect(mock.stats().startTurnCalls).toBe(1);
  expect(mock.stats().queueCalls).toBe(1);
});

test("dedupes same seq across changed action_required, different wake_ids, and simulated restart; always delivers reminders and pushes", async () => {
  const cfg = makeConfig();
  const stateDir = connectionDir(cfg.name);
  const mock = makeMockCodex();

  const state1 = new ConnectionState(stateDir);
  const injector1 = new CodexInjector(cfg, state1, {
    connectCodex: async () => { mock.reopen(); return mock.client; },
    skipVerification: true,
  });

  // Same seq=5 with changed action_required and different wake_id -> one injection
  expect(await injector1.deliver(makeWake("wake-a", 1, 5))).toBe("accepted");
  expect(mock.stats().startTurnCalls).toBe(1);
  expect(await injector1.deliver(makeWake("wake-b", 4, 5))).toBe("accepted");
  expect(mock.stats().startTurnCalls).toBe(1);
  await injector1.close();
  state1.close();

  // Simulated restart: brand-new ConnectionState + CodexInjector on same state dir
  const state2 = new ConnectionState(stateDir);
  const injector2 = new CodexInjector(cfg, state2, {
    connectCodex: async () => { mock.reopen(); return mock.client; },
    skipVerification: true,
  });
  cleanups.push(() => injector2.close(), () => state2.close());

  expect(await injector2.deliver(makeWake("wake-c", 9, 5))).toBe("accepted");
  expect(mock.stats().startTurnCalls).toBe(1);

  // Reminder and push monitor wakes (no seq) are always delivered
  const rem1: Wake = { wake_id: "rem-1", agent: "alice", reminder: "check inbox" };
  const rem2: Wake = { wake_id: "rem-2", agent: "alice", reminder: "check inbox" };
  expect(await injector2.deliver(rem1)).toBe("accepted");
  expect(await injector2.deliver(rem2)).toBe("accepted");
  expect(mock.stats().startTurnCalls).toBe(3);

  const push1: Wake = { wake_id: "push-1", agent: "alice", push: { state: "down", since: 1_700_000_000_000 } };
  const push2: Wake = { wake_id: "push-2", agent: "alice", push: { state: "back", since: 1_700_000_060_000 } };
  expect(await injector2.deliver(push1)).toBe("accepted");
  expect(await injector2.deliver(push2)).toBe("accepted");
  expect(mock.stats().startTurnCalls).toBe(5);
});

test("ambiguous turn/start failures (timeout, dropped socket, missing reply) never resend on retry or after restart", async () => {
  const scenarios: { name: string; err: TiloriError; seq: number }[] = [
    { name: "timeout", err: new TiloriError("CODEX_TIMEOUT", "RPC turn/start timed out"), seq: 11 },
    { name: "socket-drop", err: new TiloriError("CODEX_CLOSED", "Codex socket closed"), seq: 12 },
    { name: "missing-reply", err: new TiloriError("TURN_START_FAILED", "Codex did not confirm turn start"), seq: 13 },
  ];

  for (const sc of scenarios) {
    const cfg = makeConfig({ name: `ambig-${sc.name}` });
    const dir = connectionDir(cfg.name);
    const mock = makeMockCodex();
    let failOnce = true;
    mock.client.startTurn = async (_tid, text) => {
      mock.turns.push({ id: `attempt-${mock.turns.length + 1}`, text });
      if (failOnce) {
        failOnce = false;
        throw sc.err;
      }
      return "turn-ok";
    };

    const s1 = new ConnectionState(dir);
    const inj1 = new CodexInjector(cfg, s1, {
      connectCodex: async () => { mock.reopen(); return mock.client; },
      skipVerification: true,
    });
    expect(await inj1.deliver(makeWake(`w-${sc.name}-1`, 1, sc.seq))).toBe("busy");
    expect(mock.turns).toHaveLength(1);
    expect(s1.getWakeChunk(`w-${sc.name}-1`, 0)?.state).toBe("SUBMITTING");

    // Immediate retry with new wake_id & action_required -> treats as possibly delivered, does NOT resend
    expect(await inj1.deliver(makeWake(`w-${sc.name}-2`, 2, sc.seq))).toBe("accepted");
    expect(mock.turns).toHaveLength(1);
    await inj1.close();
    s1.close();

    // Restart also never resends
    const s2 = new ConnectionState(dir);
    const inj2 = new CodexInjector(cfg, s2, {
      connectCodex: async () => { mock.reopen(); return mock.client; },
      skipVerification: true,
    });
    expect(await inj2.deliver(makeWake(`w-${sc.name}-3`, 3, sc.seq))).toBe("accepted");
    expect(mock.turns).toHaveLength(1);
    expect(mock.stats().findCalls).toBe(0);
    await inj2.close();
    s2.close();
  }

  // Orphan SUBMITTING entry from an earlier crash does not block the next server wake (recovery via next wake)
  const cfgOrphan = makeConfig({ name: "orphan-conn" });
  const dirOrphan = connectionDir(cfgOrphan.name);
  const sOrphan1 = new ConnectionState(dirOrphan);
  const mockOrphan = makeMockCodex();
  mockOrphan.client.startTurn = async (_tid, text) => {
    mockOrphan.turns.push({ id: "t-orphan", text });
    throw new TiloriError("CODEX_TIMEOUT", "crash mid-submit");
  };
  const injOrphan1 = new CodexInjector(cfgOrphan, sOrphan1, {
    connectCodex: async () => { mockOrphan.reopen(); return mockOrphan.client; },
    skipVerification: true,
  });
  expect(await injOrphan1.deliver(makeWake("w-crash", 1, 20))).toBe("busy");
  await injOrphan1.close();
  sOrphan1.close();

  const sOrphan2 = new ConnectionState(dirOrphan);
  mockOrphan.client.startTurn = async (_tid, text) => {
    mockOrphan.turns.push({ id: "t-next", text });
    return "t-next";
  };
  const injOrphan2 = new CodexInjector(cfgOrphan, sOrphan2, {
    connectCodex: async () => { mockOrphan.reopen(); return mockOrphan.client; },
    skipVerification: true,
  });
  cleanups.push(() => injOrphan2.close(), () => sOrphan2.close());
  expect(await injOrphan2.deliver(makeWake("w-next", 2, 21))).toBe("accepted");
  expect(mockOrphan.turns).toHaveLength(2);
  expect(mockOrphan.stats().findCalls).toBe(0);
  // Old seq 20 is still marked SUBMITTED and will not resend if replayed
  expect(await injOrphan2.deliver(makeWake("w-replay-20", 1, 20))).toBe("accepted");
  expect(mockOrphan.turns).toHaveLength(2);
});

test("returns busy when waiting for user, paused, or Codex unreachable; tracks blockedSince without RPC", async () => {
  const cfg = makeConfig();
  const state = new ConnectionState(connectionDir(cfg.name));
  let nowMs = 1_700_000_000_000;
  let unreachable = false;

  const mock = makeMockCodex({
    threadStatus: { type: "active", activeFlags: ["waitingOnApproval"] },
  });
  const injector = new CodexInjector(cfg, state, {
    connectCodex: async () => {
      if (unreachable) throw new TiloriError("CODEX_SOCKET_MISSING", "socket missing");
      mock.reopen();
      return mock.client;
    },
    skipVerification: true,
    now: () => nowMs,
  });
  cleanups.push(() => injector.close(), () => state.close());

  expect(injector.blockedSince()).toBeNull();
  const ensureBefore = mock.stats().ensureCalls;

  expect(await injector.deliver(makeWake("w-1"))).toBe("busy");
  expect(injector.blockedSince()).toBe(1_700_000_000_000);

  nowMs += 30_000;
  expect(await injector.deliver(makeWake("w-1"))).toBe("busy");
  expect(injector.blockedSince()).toBe(1_700_000_000_000);

  const ensureAfterWaiting = mock.stats().ensureCalls;
  expect(injector.blockedSince()).toBe(1_700_000_000_000);
  expect(mock.stats().ensureCalls).toBe(ensureAfterWaiting);
  expect(ensureAfterWaiting).toBe(ensureBefore + 2);

  mock.setStatus({ type: "idle" });
  state.setMode("PAUSED");
  expect(await injector.deliver(makeWake("w-1"))).toBe("busy");
  expect(mock.turns).toHaveLength(0);

  state.setMode("RUNNING");
  mock.client.close();
  unreachable = true;
  expect(await injector.deliver(makeWake("w-1"))).toBe("busy");

  unreachable = false;
  expect(await injector.deliver(makeWake("w-1"))).toBe("accepted");
  expect(injector.blockedSince()).toBeNull();
  expect(mock.turns).toHaveLength(1);
});

test("returns gone on bridge rebind, missing thread, ownership loss, or disconnected mode", async () => {
  const cfg = makeConfig();
  const state = new ConnectionState(connectionDir(cfg.name));
  cleanups.push(() => state.close());
  writeNotificationOwner(cfg.account, cfg.name);

  const mock = makeMockCodex({ bridgeHandle: "someone-else" });
  const terminalErrors: TiloriError[] = [];
  const injector = new CodexInjector(cfg, state, {
    connectCodex: async () => mock.client,
    skipVerification: true,
    onTerminal: err => terminalErrors.push(err),
  });
  cleanups.push(() => injector.close());
  expect(await injector.deliver(makeWake("w-rebind"))).toBe("gone");
  expect(terminalErrors.at(-1)?.code).toBe("AGENT_REBOUND");
  expect(mock.turns).toHaveLength(0);

  mock.setBridgeHandle("alice");
  writeNotificationOwner(cfg.account, "other-conn");
  expect(await injector.deliver(makeWake("w-owner"))).toBe("gone");
  expect(terminalErrors.at(-1)?.code).toBe("OWNERSHIP_LOST");

  writeNotificationOwner(cfg.account, cfg.name);
  const missingThreadMock = makeMockCodex({
    ensureThreadError: new TiloriError("THREAD_NOT_FOUND", "no rollout found", { terminal: true }),
  });
  const injectorMissing = new CodexInjector(cfg, state, {
    connectCodex: async () => missingThreadMock.client,
    skipVerification: true,
    onTerminal: err => terminalErrors.push(err),
  });
  cleanups.push(() => injectorMissing.close());
  expect(await injectorMissing.deliver(makeWake("w-missing"))).toBe("gone");
  expect(terminalErrors.at(-1)?.code).toBe("THREAD_NOT_FOUND");

  state.setMode("DISCONNECTED");
  expect(await injector.deliver(makeWake("w-disc"))).toBe("gone");
});

test("queue mode parses CLI output, tracks exact pending via isolated stdio sidecar, retracts only our id, and never drives the thread", async () => {
  const ref = ensureAccount(ENDPOINT, "queue-agent");
  writeKey(ref, API_KEY);
  writeSession(THREAD_ID, ref);
  const agentId = "11111111-0000-4000-8000-000000000001";
  const ownerId = "22222222-0000-4000-8000-000000000001";
  writePrincipal(ref.account, { agent: agentId, owner: ownerId, keyFingerprint: keyFingerprint(ref) });

  const otherSubId = "00000000-0000-4000-8000-000000000999";
  const mockBin = makeMockQueueCodexBinary({ otherSubmissionId: otherSubId });

  const cfg: ConnectionConfig = {
    version: 2,
    name: "desktop-queue",
    mode: "attach",
    delivery: "queue",
    agent: ref.handle,
    agentId,
    ownerId,
    threadId: THREAD_ID,
    account: ref.account,
    endpoint: ENDPOINT,
    codex: mockBin.binary,
  };
  writeConnection(cfg);
  writeNotificationOwner(ref.account, cfg.name);

  const state = new ConnectionState(connectionDir(cfg.name));
  const bridge = new TiloriMcpBridge();
  const injector = new CodexInjector(cfg, state, { pendingRefreshMs: 25 });
  cleanups.push(() => injector.close(), () => state.close(), () => bridge.close());
  expect(injector.kind).toBe("codex-queue");
  expect(injector.pending()).toBe(false);

  // Unverified queue mode sends challenge once and returns busy until confirmed
  expect(await injector.deliver(makeWake("w-q-0"))).toBe("busy");
  const code = state.get("queue_challenge")!;
  expect(code).toBeDefined();
  expect(mockBin.readCalls().at(-1)?.text).toContain(code);
  // Clear challenge entry from mock queue so it simulates Desktop consuming the verification prompt
  mockBin.writeQueue([{ id: otherSubId, threadId: THREAD_ID, text: "user text" }]);

  const confirm = await bridge.callTool("confirm_tilori_notifications", { code }, { threadId: THREAD_ID });
  expect(confirm.structuredContent.state).toBe("VERIFIED");

  // Verified queue mode invokes codex queue, records submission id, and tracks pending=true while listed
  const wake1 = makeWake("w-q-1", 2, 1);
  expect(await injector.deliver(wake1)).toBe("accepted");
  const sub1 = state.get("queue_submission_id")!;
  expect(sub1).toMatch(/^[0-9a-f-]{36}$/i);
  expect(injector.pending()).toBe(true);

  // Second wake while first is in queue returns busy
  expect(await injector.deliver(makeWake("w-q-2", 3, 2))).toBe("busy");
  expect(mockBin.readCalls()).toHaveLength(2);

  // Once our submission leaves queue (other user item remains), pending() becomes false
  mockBin.writeQueue([{ id: otherSubId, threadId: THREAD_ID, text: "user text" }]);
  const deadline = Date.now() + 2_000;
  while (injector.pending() && Date.now() < deadline) await Bun.sleep(20);
  expect(injector.pending()).toBe(false);
  expect(state.get("queue_submission_id")).toBeUndefined();

  // Deliver wake 2, then retract() deletes ONLY our submission id and leaves otherSubId intact
  expect(await injector.deliver(makeWake("w-q-2", 3, 2))).toBe("accepted");
  const sub2 = state.get("queue_submission_id")!;
  expect(injector.pending()).toBe(true);
  expect(await injector.retract()).toBe(true);
  expect(injector.pending()).toBe(false);
  expect(state.get("queue_submission_id")).toBeUndefined();
  expect(mockBin.readQueue()).toEqual([{ id: otherSubId, threadId: THREAD_ID, text: "user text" }]);
  expect(sub2).not.toBe(otherSubId);

  // retract() again when nothing queued returns false
  expect(await injector.retract()).toBe(false);

  // Sidecar never received thread/resume, thread/start, or turn/start
  const methods = mockBin.readMethods();
  expect(methods).toContain("initialize");
  expect(methods).toContain("thread/queue/list");
  expect(methods).toContain("thread/queue/delete");
  expect(methods).not.toContain("thread/resume");
  expect(methods).not.toContain("thread/start");
  expect(methods).not.toContain("turn/start");

  // Rebinding thread session returns gone
  writeSession(THREAD_ID, ensureAccount(ENDPOINT, "other-agent"));
  expect(await injector.deliver(makeWake("w-q-3", 1, 3))).toBe("gone");
});

test("queue mode accepts CLI trailing period, tracks pending via sidecar, and retracts recorded id after restart", async () => {
  const ref = ensureAccount(ENDPOINT, "queue-period-agent");
  writeKey(ref, API_KEY);
  writeSession(THREAD_ID, ref);
  const agentId = "11111111-0000-4000-8000-000000000002";
  const ownerId = "22222222-0000-4000-8000-000000000002";
  writePrincipal(ref.account, { agent: agentId, owner: ownerId, keyFingerprint: keyFingerprint(ref) });

  const otherSubId = "00000000-0000-4000-8000-000000000888";
  const mockBin = makeMockQueueCodexBinary({ behavior: "trailing-period", otherSubmissionId: otherSubId });

  const cfg: ConnectionConfig = {
    version: 2,
    name: "desktop-queue-period",
    mode: "attach",
    delivery: "queue",
    agent: ref.handle,
    agentId,
    ownerId,
    threadId: THREAD_ID,
    account: ref.account,
    endpoint: ENDPOINT,
    codex: mockBin.binary,
  };
  writeConnection(cfg);
  writeNotificationOwner(ref.account, cfg.name);

  const state1 = new ConnectionState(connectionDir(cfg.name));
  const injector1 = new CodexInjector(cfg, state1, { skipVerification: true, pendingRefreshMs: 25 });
  cleanups.push(() => injector1.close(), () => state1.close());

  // 1) Exact CLI output with trailing period records queue_submission_id and pending() follows sidecar list
  expect(await injector1.deliver(makeWake("w-qp-1", 1, 1))).toBe("accepted");
  const sub1 = state1.get("queue_submission_id")!;
  expect(sub1).toMatch(/^[0-9a-f-]{36}$/i);
  expect(injector1.pending()).toBe(true);

  mockBin.writeQueue([{ id: otherSubId, threadId: THREAD_ID, text: "user text" }]);
  const deadline = Date.now() + 2_000;
  while (injector1.pending() && Date.now() < deadline) await Bun.sleep(20);
  expect(injector1.pending()).toBe(false);
  expect(state1.get("queue_submission_id")).toBeUndefined();

  // 2) Deliver wake 2, stop injector1, restart injector2 on same state dir, and retract via sidecar
  expect(await injector1.deliver(makeWake("w-qp-2", 1, 2))).toBe("accepted");
  const sub2 = state1.get("queue_submission_id")!;
  expect(sub2).toMatch(/^[0-9a-f-]{36}$/i);
  expect(sub2).not.toBe(otherSubId);
  expect(injector1.pending()).toBe(true);

  await injector1.close();
  state1.close();

  const state2 = new ConnectionState(connectionDir(cfg.name));
  const injector2 = new CodexInjector(cfg, state2, { skipVerification: true, pendingRefreshMs: 25 });
  cleanups.push(() => injector2.close(), () => state2.close());

  expect(state2.get("queue_submission_id")).toBe(sub2);
  expect(injector2.pending()).toBe(true);
  expect(await injector2.retract()).toBe(true);
  expect(injector2.pending()).toBe(false);
  expect(state2.get("queue_submission_id")).toBeUndefined();
  expect(mockBin.readQueue()).toEqual([{ id: otherSubId, threadId: THREAD_ID, text: "user text" }]);
});

test("queue mode falls back to 10-minute TTL and retract=false on malformed output, thread-id mismatch, or sidecar failure, and dedupes seq across restarts", async () => {
  const agentId = "11111111-0000-4000-8000-000000000001";
  const ownerId = "22222222-0000-4000-8000-000000000001";

  const setupQueueConn = (name: string, binary: string, nowFn: () => number) => {
    const ref = ensureAccount(ENDPOINT, `q-${name}`);
    writeKey(ref, API_KEY);
    writeSession(THREAD_ID, ref);
    writePrincipal(ref.account, { agent: agentId, owner: ownerId, keyFingerprint: keyFingerprint(ref) });
    const cfg: ConnectionConfig = {
      version: 2,
      name,
      mode: "attach",
      delivery: "queue",
      agent: ref.handle,
      agentId,
      ownerId,
      threadId: THREAD_ID,
      account: ref.account,
      endpoint: ENDPOINT,
      codex: binary,
    };
    writeConnection(cfg);
    writeNotificationOwner(ref.account, cfg.name);
    const st = new ConnectionState(connectionDir(cfg.name));
    const inj = new CodexInjector(cfg, st, { skipVerification: true, now: nowFn, pendingRefreshMs: 15 });
    cleanups.push(() => inj.close(), () => st.close());
    return { cfg, st, inj };
  };

  // 1) Thread-id mismatch in CLI output -> NOT recorded, TTL fallback, retract=false
  let nowMs = 1_700_000_000_000;
  const mismatchBin = makeMockQueueCodexBinary({ behavior: "thread-mismatch" });
  const m = setupQueueConn("mismatch", mismatchBin.binary, () => nowMs);
  expect(await m.inj.deliver(makeWake("w-mm-1", 1, 1))).toBe("accepted");
  expect(m.st.get("queue_submission_id")).toBeUndefined();
  expect(m.inj.pending()).toBe(true);
  expect(await m.inj.retract()).toBe(false);
  expect(await m.inj.deliver(makeWake("w-mm-2", 2, 2))).toBe("busy");
  nowMs += 10 * 60_000;
  expect(m.inj.pending()).toBe(false);
  expect(await m.inj.deliver(makeWake("w-mm-2", 2, 2))).toBe("accepted");

  // 2) Malformed output -> NOT recorded, TTL fallback, retract=false
  const malBin = makeMockQueueCodexBinary({ behavior: "malformed-output" });
  const mal = setupQueueConn("malformed", malBin.binary, () => nowMs);
  expect(await mal.inj.deliver(makeWake("w-mal-1", 1, 1))).toBe("accepted");
  expect(mal.st.get("queue_submission_id")).toBeUndefined();
  expect(mal.inj.pending()).toBe(true);
  expect(await mal.inj.retract()).toBe(false);

  // 3) Sidecar cannot start -> TTL fallback, retract=false, and same seq never delivers twice across restart
  const noSidecarBin = makeMockQueueCodexBinary({ behavior: "no-sidecar" });
  const ns = setupQueueConn("no-sidecar", noSidecarBin.binary, () => nowMs);
  expect(await ns.inj.deliver(makeWake("w-ns-1", 1, 5))).toBe("accepted");
  expect(ns.st.get("queue_submission_id")).toBeDefined();
  await Bun.sleep(60); // allow background refresh attempt to fail and engage fallback
  expect(ns.inj.pending()).toBe(true);
  expect(await ns.inj.retract()).toBe(false);
  nowMs += 10 * 60_000;
  expect(ns.inj.pending()).toBe(false);
  // Same seq=5 after TTL or restart is still deduped (never delivers twice)
  await ns.inj.close();
  ns.st.close();
  const nsState2 = new ConnectionState(connectionDir(ns.cfg.name));
  const nsInj2 = new CodexInjector(ns.cfg, nsState2, { skipVerification: true, now: () => nowMs });
  cleanups.push(() => nsInj2.close(), () => nsState2.close());
  expect(await nsInj2.deliver(makeWake("w-ns-replay", 2, 5))).toBe("accepted");
  expect(noSidecarBin.readCalls()).toHaveLength(1);

  // 4) Sidecar lacks thread/queue/delete (-32601) -> TTL fallback and retract=false
  const noDelBin = makeMockQueueCodexBinary({ behavior: "unsupported-delete" });
  const nd = setupQueueConn("no-delete", noDelBin.binary, () => nowMs);
  expect(await nd.inj.deliver(makeWake("w-nd-1", 1, 1))).toBe("accepted");
  expect(nd.inj.pending()).toBe(true);
  expect(await nd.inj.retract()).toBe(false);
  expect(nd.inj.pending()).toBe(true);
});

test("blockedSince expires after 2 minutes without a fresh check and clears on stop()", async () => {
  const cfg = makeConfig();
  const state = new ConnectionState(connectionDir(cfg.name));
  let nowMs = 1_700_000_000_000;

  const mock = makeMockCodex({
    threadStatus: { type: "active", activeFlags: ["waitingOnUserInput"] },
  });
  const injector = new CodexInjector(cfg, state, {
    connectCodex: async () => { mock.reopen(); return mock.client; },
    skipVerification: true,
    now: () => nowMs,
  });
  cleanups.push(() => injector.close(), () => state.close());

  expect(await injector.deliver(makeWake("w-stale-1"))).toBe("busy");
  expect(injector.blockedSince()).toBe(1_700_000_000_000);

  nowMs += 90_000;
  expect(await injector.deliver(makeWake("w-stale-1"))).toBe("busy");
  expect(injector.blockedSince()).toBe(1_700_000_000_000);

  nowMs += 90_000;
  expect(await injector.deliver(makeWake("w-stale-1"))).toBe("busy");
  expect(injector.blockedSince()).toBe(1_700_000_000_000);

  nowMs += 2 * 60_000 + 1;
  expect(injector.blockedSince()).toBeNull();

  expect(await injector.deliver(makeWake("w-stale-2"))).toBe("busy");
  expect(injector.blockedSince()).toBe(nowMs);
  injector.stop();
  expect(injector.blockedSince()).toBeNull();
});
