import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { BRIDGE_IDENTITY_TOOL, CodexClient, StdioQueueClient, parseThreadId } from "../src/codex";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function startMockCodex(handler: (method: string, params: any, sendNotif: (m: string, p: any) => void) => any) {
  const dir = mkdtempSync("/tmp/tilori-codex-rpc-");
  const sock = join(dir, "codex.sock");
  const http: HttpServer = createServer();
  const wss = new WebSocketServer({ server: http });

  wss.on("connection", ws => {
    const sendNotif = (method: string, params: any) => ws.send(JSON.stringify({ method, params }));
    ws.on("message", data => {
      const msg = JSON.parse(data.toString());
      if (msg.id === undefined) return;
      if (msg.method === "initialize") {
        ws.send(JSON.stringify({ id: msg.id, result: { userAgent: "codex_cli_rs/0.171.0" } }));
        return;
      }
      try {
        const res = handler(msg.method, msg.params ?? {}, sendNotif);
        if (res && res.__error) ws.send(JSON.stringify({ id: msg.id, error: res.__error }));
        else ws.send(JSON.stringify({ id: msg.id, result: res }));
      } catch (e: any) {
        ws.send(JSON.stringify({ id: msg.id, error: { code: -32000, message: e.message } }));
      }
    });
  });

  await new Promise<void>(r => http.listen(sock, r));
  cleanups.push(async () => {
    for (const c of wss.clients) c.terminate();
    wss.close();
    await new Promise<void>(r => http.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });
  return sock;
}

test("parseThreadId accepts raw UUIDs and codex://threads/<uuid> links and rejects traversal, queries, and extra slashes", () => {
  const id = "01a1ff9e-f8d5-7a41-9790-7e84607d12f0";
  expect(parseThreadId(id)).toBe(id);
  expect(parseThreadId(`codex://threads/${id}`)).toBe(id);
  expect(() => parseThreadId("not-a-uuid")).toThrow();
  expect(() => parseThreadId(`codex://threads/../${id}`)).toThrow();
  expect(() => parseThreadId(`codex://threads/${id}?foo=bar`)).toThrow();
  expect(() => parseThreadId(`codex://threads//${id}`)).toThrow();
});

test("ensureThreadLoaded auto-resumes notLoaded Desktop threads with excludeTurns:true", async () => {
  const threadId = "01a1ff9e-f8d5-7a41-9790-7e84607d12f0";
  let loaded = false;
  let resumeParams: any;

  const sock = await startMockCodex((method, params) => {
    if (method === "thread/read") {
      return {
        thread: {
          id: threadId,
          cwd: "/workspace",
          ephemeral: false,
          status: { type: loaded ? "idle" : "notLoaded" },
          canAcceptDirectInput: loaded ? true : null,
        },
      };
    }
    if (method === "thread/resume") {
      resumeParams = params;
      loaded = true;
      return {
        thread: { id: threadId, cwd: "/workspace", ephemeral: false, status: { type: "idle" }, canAcceptDirectInput: true },
      };
    }
    throw new Error(`unexpected ${method}`);
  });

  const client = await CodexClient.connect(sock);
  cleanups.push(() => client.close());
  const thread = await client.ensureThreadLoaded(threadId);
  expect(thread.status.type).toBe("idle");
  expect(resumeParams).toEqual({ threadId, cwd: "/workspace", excludeTurns: true });
});

test("ensureThreadLoaded recovers from THREAD_NOT_LOADED RPC error even without a known cwd", async () => {
  const threadId = "01a1ff9e-f8d5-7a41-9790-7e84607d12f0";
  let resumeParams: any;
  const sock = await startMockCodex((method, params) => {
    if (method === "thread/read") {
      return { __error: { code: -32600, message: "thread not loaded" } };
    }
    if (method === "thread/resume") {
      resumeParams = params;
      return { thread: { id: threadId, cwd: "/restored-cwd", ephemeral: false, status: { type: "idle" } } };
    }
    throw new Error(`unexpected ${method}`);
  });
  const client = await CodexClient.connect(sock);
  cleanups.push(() => client.close());
  const thread = await client.ensureThreadLoaded(threadId);
  expect(thread.cwd).toBe("/restored-cwd");
  expect(resumeParams).toEqual({ threadId, excludeTurns: true });
});

test("readThread syncs userWaitingThreads from authoritative status so missed notifications cannot latch waiting", async () => {
  const threadId = "01a1ff9e-f8d5-7a41-9790-7e84607d12f0";
  let pushed = false;
  const sock = await startMockCodex((method, _params, sendNotif) => {
    if (method === "thread/read") {
      if (!pushed) {
        pushed = true;
        sendNotif("thread/status/changed", { threadId, status: { type: "active", activeFlags: ["waitingOnApproval"] } });
        return { thread: { id: threadId, cwd: "/work", ephemeral: false, status: { type: "active", activeFlags: ["waitingOnApproval"] } } };
      }
      return { thread: { id: threadId, cwd: "/work", ephemeral: false, status: { type: "idle" } } };
    }
    throw new Error(`unexpected ${method}`);
  });
  const client = await CodexClient.connect(sock);
  cleanups.push(() => client.close());
  await client.readThread(threadId);
  expect(client.isUserWaiting(threadId)).toBe(true);
  await client.readThread(threadId);
  expect(client.isUserWaiting(threadId)).toBe(false);
});

test("discoverBridgeServer recognizes notStarted stdio bridges and verifyBridgeIdentity reads live binding", async () => {
  const threadId = "01a1ff9e-f8d5-7a41-9790-7e84607d12f0";
  const sock = await startMockCodex(method => {
    if (method === "mcpServerStatus/list") {
      return {
        data: [
          { name: "other", runtimeStatus: "connected", httpOrigin: "https://example.com", tools: {} },
          { name: "tilori", runtimeStatus: "notStarted", httpOrigin: null, tools: { [BRIDGE_IDENTITY_TOOL]: {} } },
        ],
        nextCursor: null,
      };
    }
    if (method === "mcpServer/tool/call") {
      return { structuredContent: { thread: threadId, endpoint: "https://tilori.ai/mcp/tilori/v1", handle: "alice", agent: "a1", owner: "o1" } };
    }
    throw new Error(`unexpected ${method}`);
  });

  const client = await CodexClient.connect(sock);
  cleanups.push(() => client.close());
  expect(await client.discoverBridgeServer(threadId)).toBe("tilori");
  const id = await client.verifyBridgeIdentity(threadId, "tilori");
  expect(id.handle).toBe("alice");
});

test("findMessageState returns UNKNOWN on truncated pagination instead of false NOT_FOUND", async () => {
  const threadId = "01a1ff9e-f8d5-7a41-9790-7e84607d12f0";
  let pageNum = 0;

  const sock = await startMockCodex(method => {
    if (method === "thread/queue/list") return { data: [], nextCursor: null };
    if (method === "thread/items/list") {
      pageNum++;
      return { data: [{ turnId: `t-${pageNum}`, item: { id: `i-${pageNum}`, type: "userMessage", clientId: "other" } }], nextCursor: `cursor-${pageNum}` };
    }
    throw new Error(`unexpected ${method}`);
  });

  const client = await CodexClient.connect(sock);
  cleanups.push(() => client.close());
  expect(await client.findMessageState(threadId, "missing-but-truncated")).toBe("UNKNOWN");
});

test("queueMessage, countQueued, and findMessageState track QUEUED, COMPLETED, and NOT_FOUND cleanly", async () => {
  const threadId = "01a1ff9e-f8d5-7a41-9790-7e84607d12f0";
  let queued: { id: string; clientUserMessageId: string }[] = [];
  let items: any[] = [];
  let turns: any[] = [];

  const sock = await startMockCodex((method, params) => {
    if (method === "thread/queue/add") {
      const sub = { id: "q-1", clientUserMessageId: params.clientUserMessageId };
      queued.push(sub);
      return { queuedSubmission: sub };
    }
    if (method === "thread/queue/list") return { data: queued, nextCursor: null };
    if (method === "thread/items/list") return { data: items, nextCursor: null };
    if (method === "thread/turns/list") return { data: turns, nextCursor: null };
    throw new Error(`unexpected ${method}`);
  });

  const client = await CodexClient.connect(sock);
  cleanups.push(() => client.close());

  expect(await client.findMessageState(threadId, "msg-1")).toBe("NOT_FOUND");
  expect(await client.queueMessage(threadId, "msg-1", "hello")).toBe("q-1");
  expect(await client.countQueued(threadId)).toBe(1);
  expect(await client.findMessageState(threadId, "msg-1")).toBe("QUEUED");

  queued = [];
  items = [{ turnId: "t-1", item: { id: "i-1", type: "userMessage", clientId: "msg-1" } }];
  turns = [{ id: "t-1", status: "completed" }];
  expect(await client.findMessageState(threadId, "msg-1")).toBe("COMPLETED");
});

test("dequeued messages can become visible in history after the first lookup", async () => {
  let reads = 0;
  const sock = await startMockCodex(method => {
    if (method === "thread/queue/list") return { data: [] };
    if (method === "thread/items/list") return { data: ++reads === 1 ? [] : [
      { turnId: "turn", item: { type: "userMessage", clientId: "wake" } },
    ] };
    if (method === "thread/turns/list") return { data: [{ id: "turn", status: "completed" }] };
    throw new Error(`unexpected ${method}`);
  });
  const client = await CodexClient.connect(sock);
  cleanups.push(() => client.close());
  expect(await client.findMessageState("thread", "wake")).toBe("COMPLETED");
  expect(reads).toBe(2);
});

test("isMessageQueued checks thread/queue/list across pages and onThreadNotification observes status and turn events", async () => {
  const threadId = "01a1ff9e-f8d5-7a41-9790-7e84607d12f0";
  let queued = [{ id: "q-1", clientUserMessageId: "other-msg" }];
  let emitNotif!: (m: string, p: any) => void;

  const sock = await startMockCodex((method, params, sendNotif) => {
    emitNotif = sendNotif;
    if (method === "thread/queue/list") {
      if (!params.cursor) return { data: queued, nextCursor: "page-2" };
      return { data: [{ id: "q-2", clientUserMessageId: "target-msg" }], nextCursor: null };
    }
    throw new Error(`unexpected ${method}`);
  });

  const client = await CodexClient.connect(sock);
  cleanups.push(() => client.close());

  expect(await client.isMessageQueued(threadId, "target-msg")).toBe(true);
  expect(await client.isMessageQueued(threadId, "missing-msg")).toBe(false);

  const seen: { threadId: string; method: string }[] = [];
  const unsub = client.onThreadNotification((tid, method) => seen.push({ threadId: tid, method }));
  emitNotif("thread/status/changed", { threadId, status: { type: "active" } });
  emitNotif("turn/started", { threadId, turn: { id: "t-1" } });
  await Bun.sleep(20);
  expect(seen).toEqual([
    { threadId, method: "thread/status/changed" },
    { threadId, method: "turn/started" },
  ]);
  unsub();
});

test("startTurn sends turn/start and validates turn.id", async () => {
  const threadId = "01a1ff9e-f8d5-7a41-9790-7e84607d12f0";
  let seenParams: any;
  let omitId = false;

  const sock = await startMockCodex((method, params) => {
    if (method === "turn/start") {
      seenParams = params;
      return omitId ? {} : { turn: { id: "turn-42", status: "inProgress" } };
    }
    throw new Error(`unexpected ${method}`);
  });

  const client = await CodexClient.connect(sock);
  cleanups.push(() => client.close());
  expect(await client.startTurn(threadId, "hello wake")).toBe("turn-42");
  expect(seenParams).toEqual({ threadId, input: [{ type: "text", text: "hello wake" }] });

  omitId = true;
  await expect(client.startTurn(threadId, "missing id")).rejects.toMatchObject({ code: "TURN_START_FAILED" });
});

test("CodexClient tracks approval and user-input server requests until serverRequest/resolved, turn/completed, or status clear", async () => {
  const threadId = "01a1ff9e-f8d5-7a41-9790-7e84607d12f0";
  let emitNotif!: (m: string, p: any, id?: number) => void;

  const dir = mkdtempSync("/tmp/tilori-codex-wait-");
  const sock = join(dir, "codex.sock");
  const http: HttpServer = createServer();
  const wss = new WebSocketServer({ server: http });
  wss.on("connection", ws => {
    emitNotif = (method, params, id) => ws.send(JSON.stringify({ ...(id !== undefined ? { id } : {}), method, params }));
    ws.on("message", data => {
      const msg = JSON.parse(data.toString());
      if (msg.id === undefined) return;
      if (msg.method === "initialize") {
        ws.send(JSON.stringify({ id: msg.id, result: { userAgent: "codex_cli_rs/0.179.0" } }));
      } else if (msg.method === "thread/read") {
        ws.send(JSON.stringify({ id: msg.id, result: { thread: { id: threadId, cwd: "/work", ephemeral: false, status: { type: "active" } } } }));
      }
    });
  });
  await new Promise<void>(r => http.listen(sock, r));
  cleanups.push(async () => {
    for (const c of wss.clients) c.terminate();
    wss.close();
    await new Promise<void>(r => http.close(() => r()));
    rmSync(dir, { recursive: true, force: true });
  });

  const client = await CodexClient.connect(sock);
  cleanups.push(() => client.close());
  expect(client.isUserWaiting(threadId)).toBe(false);

  emitNotif("item/commandExecution/requestApproval", { threadId, turnId: "t-1", itemId: "i-1" }, 101);
  emitNotif("item/tool/requestUserInput", { threadId, turnId: "t-1", itemId: "i-2" }, 102);
  await Bun.sleep(20);
  expect(client.isUserWaiting(threadId)).toBe(true);

  // Resolving one leaves the other active
  emitNotif("serverRequest/resolved", { threadId, requestId: 101 });
  await Bun.sleep(20);
  expect(client.isUserWaiting(threadId)).toBe(true);

  // readThread with activeFlags undefined does not drop active request tracking
  await client.readThread(threadId);
  expect(client.isUserWaiting(threadId)).toBe(true);

  // Resolving second clears wait
  emitNotif("serverRequest/resolved", { threadId, requestId: 102 });
  await Bun.sleep(20);
  expect(client.isUserWaiting(threadId)).toBe(false);

  // turn/completed and thread/status/changed also clear wait
  emitNotif("item/fileChange/requestApproval", { threadId, turnId: "t-2", itemId: "i-3" }, 103);
  await Bun.sleep(20);
  expect(client.isUserWaiting(threadId)).toBe(true);
  emitNotif("turn/completed", { threadId, turn: { id: "t-2" } });
  await Bun.sleep(20);
  expect(client.isUserWaiting(threadId)).toBe(false);
});

test("StdioQueueClient uses only initialize, thread/queue/list, and thread/queue/delete without shell or thread loading", async () => {
  const threadId = "01a1ff9e-f8d5-7a41-9790-7e84607d12f0";
  const subId = "aaaaaaaa-1111-4000-8000-000000000001";
  const dir = mkdtempSync("/tmp/tilori-stdio-sidecar-");
  const methodsLog = join(dir, "methods.log");
  const serverScript = join(dir, "mock-app-server.js");
  const wrapper = join(dir, "codex");
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

  writeFileSync(serverScript, `
    import { appendFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    let queued = [{ id: ${JSON.stringify(subId)} }];
    const rl = createInterface({ input: process.stdin });
    rl.on("line", line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      appendFileSync(${JSON.stringify(methodsLog)}, msg.method + "\\n");
      if (msg.id === undefined) return;
      if (msg.method === "initialize") {
        process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "mock/0.179.0" } }) + "\\n");
      } else if (msg.method === "thread/queue/list") {
        process.stdout.write(JSON.stringify({ id: msg.id, result: { data: queued, nextCursor: null } }) + "\\n");
      } else if (msg.method === "thread/queue/delete") {
        const before = queued.length;
        queued = queued.filter(q => q.id !== msg.params.queuedSubmissionId);
        process.stdout.write(JSON.stringify({ id: msg.id, result: { deleted: queued.length < before } }) + "\\n");
      } else {
        process.stdout.write(JSON.stringify({ id: msg.id, error: { code: -32601, message: "method not found" } }) + "\\n");
      }
    });
  `);
  writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --no-env-file --config=/dev/null ${JSON.stringify(serverScript)} "$@"\n`, { mode: 0o700 });

  const sidecar = await StdioQueueClient.connect(wrapper);
  cleanups.push(() => sidecar.close());
  expect(await sidecar.isSubmissionQueued(threadId, subId)).toBe(true);
  expect(await sidecar.deleteQueuedSubmission(threadId, subId)).toBe(true);
  expect(await sidecar.isSubmissionQueued(threadId, subId)).toBe(false);
  sidecar.close();

  const methods = (await Bun.file(methodsLog).text()).trim().split("\n");
  expect(methods).toContain("initialize");
  expect(methods).toContain("initialized");
  expect(methods).toContain("thread/queue/list");
  expect(methods).toContain("thread/queue/delete");
  expect(methods).not.toContain("thread/resume");
  expect(methods).not.toContain("thread/start");
  expect(methods).not.toContain("turn/start");
});
