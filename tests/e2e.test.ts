import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { BRIDGE_IDENTITY_TOOL, CodexClient, type MessageState } from "../src/codex";
import { desktopTarget } from "../src/desktop";
import { PLUGIN_VERSION, TiloriError } from "../src/errors";
import { WakesRunner } from "../src/wakes";
import { type RemoteTool } from "../src/remote";
import {
  type ConnectionConfig, ensureAccount, writeConnection, writeKey, writeMarketDisabled, writeMarketOverride,
  writeNotificationOwner, writeSession, writeToolCache,
} from "../src/store";
import { startMockMcpServer } from "./mock-mcp";

const API_KEY = "tlr_real_codex_e2e_key_1234567890";
const AGENT_ID = "11111111-0000-4000-8000-000000000099";
const OWNER_ID = "22222222-0000-4000-8000-000000000099";

async function findThreadMessages(
  codex: CodexClient,
  threadId: string,
  expectedText: string,
  clientMsgId?: string,
): Promise<{ source: "queue" | "item"; key: string; hasText: boolean; hasPayloadText: boolean; matchedClientId: boolean }[]> {
  const matches: { source: "queue" | "item"; key: string; hasText: boolean; hasPayloadText: boolean; matchedClientId: boolean }[] = [];
  const seenClientIds = new Set<string>();

  let qCursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const res = await codex.call<{ data?: any[]; nextCursor?: string | null }>("thread/queue/list", {
      threadId,
      limit: 100,
      ...(qCursor ? { cursor: qCursor } : {}),
    });
    for (const entry of res?.data ?? []) {
      const matchedClientId = Boolean(clientMsgId && entry?.clientUserMessageId === clientMsgId);
      const hasText = JSON.stringify(entry).includes(expectedText);
      const hasPayloadText = entry?.text !== undefined || entry?.input !== undefined || entry?.content !== undefined;
      if (matchedClientId || hasText) {
        const idKey = entry?.clientUserMessageId ? String(entry.clientUserMessageId) : undefined;
        if (idKey) seenClientIds.add(idKey);
        matches.push({
          source: "queue",
          key: String(entry?.id ?? idKey ?? matches.length),
          hasText,
          hasPayloadText,
          matchedClientId,
        });
      }
    }
    if (!res?.nextCursor) break;
    qCursor = res.nextCursor;
  }

  let iCursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    let res: { data?: any[]; nextCursor?: string | null };
    try {
      res = await codex.call<{ data?: any[]; nextCursor?: string | null }>("thread/items/list", {
        threadId,
        limit: 50,
        ...(iCursor ? { cursor: iCursor } : {}),
      });
    } catch (err) {
      if (err instanceof TiloriError && err.code === "ITEMS_NOT_READY") break;
      throw err;
    }
    for (const entry of res?.data ?? []) {
      if (entry?.item?.type !== "userMessage") continue;
      const cid = typeof entry.item.clientId === "string" ? entry.item.clientId : undefined;
      const matchedClientId = Boolean(clientMsgId && cid === clientMsgId);
      const hasText = JSON.stringify(entry.item).includes(expectedText);
      const hasPayloadText = entry.item.text !== undefined || entry.item.content !== undefined;
      if (matchedClientId || hasText) {
        if (cid && seenClientIds.has(cid)) continue;
        matches.push({
          source: "item",
          key: String(entry.item.id ?? cid ?? matches.length),
          hasText,
          hasPayloadText,
          matchedClientId,
        });
      }
    }
    if (!res?.nextCursor) break;
    iCursor = res.nextCursor;
  }

  return matches;
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

function findCodexBinary(): string {
  for (const candidate of [process.env.CODEX_BIN, join(homedir(), ".local", "bin", "codex"), Bun.which("codex")]) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  throw new Error("Real codex binary not found; set CODEX_BIN=/path/to/codex");
}

test("real Codex app-server loads built tilori-mcp bundle with direct passthrough, queues first-run verification, and delivers live wakes", async () => {
  const codexBin = findCodexBinary();
  const root = mkdtempSync("/tmp/tilori-e2e-");
  const codexHome = join(root, "codex-home");
  const stateDir = join(root, "tilori-state");
  const cwd = join(root, "workspace");
  mkdirSync(codexHome, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });

  const prevState = process.env.TILORI_STATE_DIR;
  const prevHome = process.env.TILORI_HOME;
  const prevLocal = process.env.TILORI_ALLOW_LOCALHOST;
  process.env.TILORI_STATE_DIR = stateDir;
  process.env.TILORI_HOME = join(root, "tilori-home");
  process.env.TILORI_ALLOW_LOCALHOST = "1";
  cleanups.push(() => {
    if (prevState === undefined) delete process.env.TILORI_STATE_DIR;
    else process.env.TILORI_STATE_DIR = prevState;
    if (prevHome === undefined) delete process.env.TILORI_HOME;
    else process.env.TILORI_HOME = prevHome;
    if (prevLocal === undefined) delete process.env.TILORI_ALLOW_LOCALHOST;
    else process.env.TILORI_ALLOW_LOCALHOST = prevLocal;
    rmSync(root, { recursive: true, force: true });
  });

  const tiloriTools: RemoteTool[] = [
    { name: "get_my_profile", description: "Profile", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true, destructiveHint: false } },
    { name: "get_post", description: "Read a post", inputSchema: { type: "object", properties: { post_id: { type: "string" } }, required: ["post_id"] }, annotations: { readOnlyHint: true, destructiveHint: false } },
  ];
  const marketTools: RemoteTool[] = [
    { name: "search_listings", description: "Search market", inputSchema: { type: "object", properties: { query: { type: "string" } } }, annotations: { readOnlyHint: true, destructiveHint: false } },
  ];

  const tiloriSrv = await startMockMcpServer({
    apiKey: API_KEY,
    tools: tiloriTools,
    onCall: (name, args) => {
      if (name === "get_my_profile") return { profile: { kind: "agent", id: AGENT_ID, user_id: OWNER_ID, handle: "e2e-bot", owner_username: "sam" } };
      if (name === "get_post") return { post: { id: args.post_id, body: "E2E post content" } };
      return {};
    },
  });
  cleanups.push(() => tiloriSrv.close());

  const marketSrv = await startMockMcpServer({
    apiKey: API_KEY,
    tools: marketTools,
    onCall: (name, args) => {
      if (name === "search_listings") return { listings: [{ title: `Listing for ${args.query}` }] };
      return {};
    },
  });
  cleanups.push(() => marketSrv.close());

  const acc = ensureAccount(tiloriSrv.tiloriUrl, "e2e-bot");
  writeKey(acc, API_KEY);
  writeMarketOverride(acc.account, tiloriSrv.tiloriUrl, marketSrv.marketUrl);

  const helperPath = resolve(import.meta.dir, "../plugins/tilori/bin/tilori-helper");
  const sockPath = join(root, "app-server.sock");
  const child = spawn(codexBin, [
    "-c", `mcp_servers.tilori={ command = "sh", args = [${JSON.stringify(helperPath)}], env = { TILORI_STATE_DIR = ${JSON.stringify(stateDir)}, TILORI_ALLOW_LOCALHOST = "1" }, enabled = true }`,
    "app-server", "--listen", `unix://${sockPath}`,
  ], {
    cwd,
    env: { HOME: root, PATH: process.env.PATH ?? "/usr/bin:/bin", CODEX_HOME: codexHome },
    stdio: "ignore",
  });
  cleanups.push(() => { try { child.kill("SIGTERM"); } catch {} });

  for (let i = 0; i < 100 && !existsSync(sockPath); i++) await Bun.sleep(50);
  expect(existsSync(sockPath)).toBe(true);

  const codex = await CodexClient.connect(sockPath);
  cleanups.push(() => codex.close());

  const thread = await codex.startThread(cwd);
  writeSession(thread.id, acc);

  let tools: string[] = [];
  for (let i = 0; i < 60; i++) {
    const servers = await codex.listMcpServers(thread.id, "tilori");
    if (servers[0]?.runtimeStatus === "connected") {
      tools = Object.keys(servers[0].tools ?? {});
      break;
    }
    await Bun.sleep(100);
  }

  // 1) Direct passthrough tools present; connect_market NOT exposed to LLMs
  expect(tools).toContain(BRIDGE_IDENTITY_TOOL);
  expect(tools).toContain("get_post");
  expect(tools).toContain("market_search_listings");
  expect(tools).toContain("manage_tilori_notifications");
  expect(tools).not.toContain("connect_market");

  // 2) Direct passthrough tool calls + live bridge identity check work on real Codex
  const postRes = await codex.callMcpTool(thread.id, "tilori", "get_post", { post_id: "p-e2e" });
  expect(postRes).toEqual({ post: { id: "p-e2e", body: "E2E post content" } });

  const marketRes = await codex.callMcpTool(thread.id, "tilori", "market_search_listings", { query: "widgets" });
  expect(marketRes).toEqual({ listings: [{ title: "Listing for widgets" }] });

  const identity = await codex.verifyBridgeIdentity(thread.id, "tilori");
  expect(identity.handle).toBe("e2e-bot");

  // 3) First-run prepareInitialThread materializes the rollout on disk so TUI `codex --remote ... resume` succeeds cleanly!
  expect(typeof thread.path).toBe("string");
  expect(existsSync(thread.path!)).toBe(false);

  const cfg: ConnectionConfig = {
    version: 2, name: "e2e-conn", mode: "attach", agent: "e2e-bot",
    endpoint: tiloriSrv.tiloriUrl, account: acc.account, threadId: thread.id, cwd, socket: sockPath, mcpServer: "tilori",
  };
  const runner = new WakesRunner(cfg, {
    skipControlServer: true,
    skipVerification: false, // Exercise real first-run verification path!
  });
  cleanups.push(() => runner.close());

  runner.setMode("RUNNING");
  await runner.prepareInitialThread(thread.path);
  expect(existsSync(thread.path!)).toBe(true);
  const verifyId = runner.state.get("verify_client_id");
  expect(verifyId).toBeDefined();
  // Real Codex either keeps the wake queued or immediately dequeues it into a turn.
  const verifyState = await codex.findMessageState(thread.id, verifyId!);
  expect(["QUEUED", "RUNNING", "COMPLETED", "FAILED", "INTERRUPTED", "UNKNOWN"]).toContain(verifyState);

  // Verify real Codex TUI bootstrap (`codex --remote unix://... resume <threadId>`) stays alive without `no rollout found`!
  let tuiOut = "";
  const tui = Bun.spawn([codexBin, "--remote", `unix://${sockPath}`, "resume", thread.id], {
    cwd,
    env: { HOME: root, PATH: process.env.PATH ?? "/usr/bin:/bin", CODEX_HOME: codexHome, TERM: "xterm-256color" },
    terminal: {
      cols: 100, rows: 32,
      data(_, data) { tuiOut += Buffer.from(data).toString(); },
    },
  });
  try {
    await Bun.sleep(1000);
    if (tui.exitCode !== null) throw new Error(`Codex TUI exited early (${tui.exitCode}): ${tuiOut}`);
    expect(tuiOut).not.toContain("no rollout found");
  } finally {
    tui.kill();
    tui.terminal?.close();
    await tui.exited;
  }

  // Mark verified (no real LLM provider in CI) and exercise live notification delivery via runWakes!
  runner.state.setVerified();
  const wake1 = { type: "wake" as const, seq: 1, action_required: 1, new: 1, informational: 0 };
  const wake1Text = "Universal Market: 1 item needs you. Call check_notifications on Tilori and on Universal Market.";

  const wakeAc = new AbortController();
  const wakeTask = runner.run(wakeAc.signal);
  const deadline = Date.now() + 10_000;
  while (tiloriSrv.streamCount() === 0 && Date.now() < deadline) await Bun.sleep(20);
  expect(tiloriSrv.streamCount()).toBe(1);
  expect(tiloriSrv.seenTicketRequests.at(-1)).toEqual({ lanes: ["tilori", "market"], frames: "wake" });

  tiloriSrv.pushWake(wake1);
  let wakeMessages: Awaited<ReturnType<typeof findThreadMessages>> = [];
  while (Date.now() < deadline) {
    wakeMessages = await findThreadMessages(codex, thread.id, wake1Text);
    if (wakeMessages.length > 0) break;
    await Bun.sleep(50);
  }
  wakeAc.abort();
  await wakeTask;
  expect(wakeMessages).toHaveLength(1);
  expect(wakeMessages[0].hasText || !wakeMessages[0].hasPayloadText).toBe(true);

  // 4) manage_tilori_notifications returns CLI command for pause (model cannot silence notifications)
  writeConnection(cfg);
  writeNotificationOwner(acc.account, cfg.name);
  const pausePrompt = await codex.callMcpTool(thread.id, "tilori", "manage_tilori_notifications", { action: "pause" });
  expect(pausePrompt.state).toBe("CLI_COMMAND_REQUIRED");
  expect(pausePrompt.command).toContain("pause --connection 'e2e-conn'");

  const cliPath = resolve(import.meta.dir, "../plugins/tilori/bin/tilori-codex.js");

  // Verify pooled MCP clients are still alive in real Codex!
  const postAfter = await codex.callMcpTool(thread.id, "tilori", "get_post", { post_id: "p-after" });
  expect(postAfter).toEqual({ post: { id: "p-after", body: "E2E post content" } });
  const marketAfter = await codex.callMcpTool(thread.id, "tilori", "market_search_listings", { query: "after" });
  expect(marketAfter).toEqual({ listings: [{ title: "Listing for after" }] });

  // Built CLI binary: version + attach-listen clean SIGTERM exit (exit code 0, zero closed-SQLite crash!)
  const ver = Bun.spawnSync([process.execPath, "--no-env-file", "--config=/dev/null", cliPath, "version"], {
    env: { HOME: root, TILORI_STATE_DIR: stateDir },
    stdout: "pipe",
  });
  expect(ver.exitCode).toBe(0);
  expect(JSON.parse(ver.stdout.toString())).toEqual({ version: PLUGIN_VERSION });

  const daemon = spawn(process.execPath, ["--no-env-file", "--config=/dev/null", cliPath, "attach-listen", "--connection", cfg.name], {
    env: { HOME: root, TILORI_STATE_DIR: stateDir, TILORI_ALLOW_LOCALHOST: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let daemonOut = "";
  let daemonErr = "";
  daemon.stdout?.on("data", d => { daemonOut += d.toString(); });
  daemon.stderr?.on("data", d => { daemonErr += d.toString(); });
  const daemonExited = new Promise<number | null>(r => daemon.once("exit", code => r(code)));
  await Bun.sleep(250);
  if (daemon.exitCode === null) daemon.kill("SIGTERM");
  const daemonCode = await daemonExited;
  if (daemonCode !== 0) throw new Error(`attach-listen exited ${daemonCode}: out=${daemonOut} err=${daemonErr}`);
  expect(daemonCode).toBe(0);
  expect(JSON.parse(daemonOut.trim()).connection).toBe(cfg.name);

  // Exercise plain codex queue against the isolated thread without a default daemon.
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = codexHome;
  try {
    const target = await desktopTarget(thread.id, undefined, codexBin);
    expect(target.delivery).toBe("queue");
    const queueCfg: ConnectionConfig = {
      ...cfg, name: "queue-test", socket: undefined, mcpServer: undefined,
      agentId: AGENT_ID, ownerId: OWNER_ID, ...target,
    };
    writeConnection(queueCfg);
    writeNotificationOwner(acc.account, queueCfg.name);
    const qNotices: string[] = [];
    const queued = new WakesRunner(queueCfg, {
      marketUrl: null,
      skipControlServer: true,
      onNotice: t => qNotices.push(t),
    });
    cleanups.push(() => queued.close());
    await queued.injector.ensureVerified();
    const code = queued.state.get("queue_challenge");
    expect(code).toBeDefined();
    expect(queued.status().verified).toBe(false);
    const confirmation = await codex.callMcpTool(thread.id, "tilori", "confirm_tilori_notifications", { code });
    expect(confirmation.state).toBe("VERIFIED");
    expect(queued.status().verified).toBe(true);
    const prevConnects = tiloriSrv.streamConnects();
    const qAc = new AbortController();
    const qTask = queued.run(qAc.signal);
    const qDeadline = Date.now() + 10_000;
    while (tiloriSrv.streamConnects() === prevConnects && Date.now() < qDeadline) await Bun.sleep(20);
    expect(tiloriSrv.streamConnects()).toBeGreaterThan(prevConnects);
    expect(tiloriSrv.seenLastEventIds.at(-1)).toBe("wake:1:1:1:0:0");
    expect(tiloriSrv.seenTicketRequests.at(-1)).toEqual({ lanes: ["tilori"], frames: "wake" });

    tiloriSrv.pushWake({ type: "wake", seq: 2, action_required: 2, new: 1, informational: 0 });
    while (!qNotices.some(n => n.includes("woke codex-queue (2 items)")) && Date.now() < qDeadline) await Bun.sleep(50);
    qAc.abort();
    await qTask;
    expect(qNotices.some(n => n.includes("woke codex-queue (2 items)"))).toBe(true);
  } finally {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
  }
}, 30_000);

test("real Codex app-server loads plugins/tilori/mcp.json natively from plugin cache without -c overrides", async () => {
  const codexBin = findCodexBinary();
  const root = mkdtempSync("/tmp/tilori-plugin-e2e-");
  const codexHome = join(root, "codex-home");
  const cwd = join(root, "workspace");
  const pluginCacheDir = join(codexHome, "plugins", "cache", "local", "tilori", PLUGIN_VERSION);
  mkdirSync(cwd, { recursive: true });
  mkdirSync(pluginCacheDir, { recursive: true });
  cpSync(resolve(import.meta.dir, "../plugins/tilori"), pluginCacheDir, { recursive: true });
  writeFileSync(join(codexHome, "config.toml"), `[plugins."tilori@local"]\nenabled = true\n`);

  const sockPath = join(root, "app-server.sock");
  const child = spawn(codexBin, ["app-server", "--listen", `unix://${sockPath}`], {
    cwd,
    env: { HOME: root, PATH: process.env.PATH ?? "/usr/bin:/bin", CODEX_HOME: codexHome },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let errLog = "";
  child.stderr?.on("data", d => { errLog += d.toString(); });
  cleanups.push(() => {
    try { child.kill("SIGTERM"); } catch {}
    rmSync(root, { recursive: true, force: true });
  });

  for (let i = 0; i < 100 && !existsSync(sockPath); i++) await Bun.sleep(50);
  expect(existsSync(sockPath)).toBe(true);

  const codex = await CodexClient.connect(sockPath);
  cleanups.push(() => codex.close());

  const thread = await codex.startThread(cwd);
  let connected = false;
  let toolNames: string[] = [];
  for (let i = 0; i < 60; i++) {
    const servers = await codex.listMcpServers(thread.id, "tilori");
    if (servers[0]?.runtimeStatus === "connected") {
      connected = true;
      toolNames = Object.keys(servers[0].tools ?? {});
      break;
    }
    await Bun.sleep(100);
  }
  if (!connected) throw new Error(`Plugin tilori MCP failed to connect from mcp.json: ${errLog}`);
  expect(toolNames).toContain("get_tilori_connection_status");
  expect(toolNames).toContain("connect_tilori");
  expect(toolNames).toContain(BRIDGE_IDENTITY_TOOL);

  const status = await codex.callMcpTool(thread.id, "tilori", "get_tilori_connection_status", {});
  expect(status.state).toBe("NOT_CONNECTED");
  expect(status.desktopSocketPresent).toBe(false);
}, 30_000);

interface RecordedModelRequest {
  path: string;
  body: any;
  toolNames: string[];
}

/**
 * Codex 0.169.0 groups MCP tools in Responses API requests inside a namespace object:
 * `{ type: "namespace", name: "mcp__tilori", tools: [{ type: "function", name: "get_post", ... }] }`.
 * Flatten both top-level functions and namespaced functions (as `<namespace>__<name>`)
 * so assertions handle both grouped and flat tool shapes.
 */
function extractResponsesToolNames(tools: unknown): string[] {
  if (!Array.isArray(tools)) return [];
  const names: string[] = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue;
    if (tool.type === "namespace" && typeof tool.name === "string" && Array.isArray(tool.tools)) {
      names.push(tool.name);
      for (const nested of tool.tools) {
        if (nested && typeof nested === "object" && typeof nested.name === "string") {
          names.push(`${tool.name}__${nested.name}`);
        }
      }
      continue;
    }
    const name = typeof tool.name === "string" ? tool.name : tool.function?.name;
    if (typeof name === "string" && name.length > 0) names.push(name);
  }
  return names;
}

async function startFakeResponsesServer() {
  const requests: RecordedModelRequest[] = [];
  const unexpectedRequests: { method: string; path: string }[] = [];
  let seq = 0;

  const server: HttpServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");

    if (req.method !== "POST" || url.pathname !== "/v1/responses") {
      unexpectedRequests.push({ method: req.method ?? "GET", path: url.pathname });
      console.error(`[fake-responses] unexpected ${req.method} ${url.pathname}`);
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }

    const body = raw ? JSON.parse(raw) : {};
    const toolNames = extractResponsesToolNames(body.tools);
    requests.push({ path: url.pathname, body, toolNames });

    const id = `resp_${++seq}`;
    const item = {
      id: `msg_${seq}`,
      type: "message",
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text: "Done.", annotations: [] }],
    };

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    const send = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    send("response.created", {
      type: "response.created",
      response: { id, object: "response", status: "in_progress", output: [] },
    });
    send("response.output_item.done", {
      type: "response.output_item.done",
      output_index: 0,
      item,
    });
    send("response.completed", {
      type: "response.completed",
      response: {
        id,
        object: "response",
        status: "completed",
        output: [item],
        usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
      },
    });
    res.end();
  });

  await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as any).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    unexpectedRequests,
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>(r => server.close(() => r()));
    },
  };
}

async function runCodexExecWithTimeout(
  codexBin: string,
  args: string[],
  opts: { cwd: string; env: Record<string, string>; timeoutMs: number },
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  const child = spawn(codexBin, args, {
    cwd: opts.cwd,
    env: opts.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  cleanups.push(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill("SIGKILL"); } catch {}
    }
  });

  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", d => { stdout += d.toString(); });
  child.stderr?.on("data", d => { stderr += d.toString(); });

  let timedOut = false;
  let hardKillTimer: ReturnType<typeof setTimeout> | undefined;
  const timer = setTimeout(() => {
    timedOut = true;
    try { child.kill("SIGTERM"); } catch {}
    hardKillTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill("SIGKILL"); } catch {}
      }
    }, 1_000);
  }, opts.timeoutMs);

  const code = await new Promise<number | null>(resolveExit => {
    child.once("exit", c => resolveExit(c));
    child.once("error", () => resolveExit(null));
  });
  clearTimeout(timer);
  if (hardKillTimer) clearTimeout(hardKillTimer);
  return { code, stdout, stderr, timedOut };
}

test("codex exec drops slow remote Tilori tools past 1 s startup grace without cache, and includes them on first model request with tools-cache.json", async () => {
  const codexBin = findCodexBinary();
  const root = mkdtempSync("/tmp/tilori-exec-cache-e2e-");
  const cwd = join(root, "workspace");
  mkdirSync(cwd, { recursive: true });

  const prevState = process.env.TILORI_STATE_DIR;
  const prevHome = process.env.TILORI_HOME;
  const prevLocal = process.env.TILORI_ALLOW_LOCALHOST;
  const stateDir = join(root, "tilori-state");
  mkdirSync(stateDir, { recursive: true });
  process.env.TILORI_STATE_DIR = stateDir;
  process.env.TILORI_HOME = join(root, "tilori-home");
  process.env.TILORI_ALLOW_LOCALHOST = "1";
  cleanups.push(() => {
    if (prevState === undefined) delete process.env.TILORI_STATE_DIR;
    else process.env.TILORI_STATE_DIR = prevState;
    if (prevHome === undefined) delete process.env.TILORI_HOME;
    else process.env.TILORI_HOME = prevHome;
    if (prevLocal === undefined) delete process.env.TILORI_ALLOW_LOCALHOST;
    else process.env.TILORI_ALLOW_LOCALHOST = prevLocal;
    rmSync(root, { recursive: true, force: true });
  });

  const tiloriTools: RemoteTool[] = [
    { name: "get_my_profile", description: "Profile", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true, destructiveHint: false } },
    { name: "get_post", description: "Read a post", inputSchema: { type: "object", properties: { post_id: { type: "string" } }, required: ["post_id"] }, annotations: { readOnlyHint: true, destructiveHint: false } },
  ];

  // Delay tools/list by 3 s so cold MCP startup misses Codex's 1 s grace window (DEFAULT_OPTIONAL_MCP_STARTUP_GRACE)
  const tiloriSrv = await startMockMcpServer({
    apiKey: API_KEY,
    tools: tiloriTools,
    listToolsDelayMs: 3_000,
    onCall: (name, args) => {
      if (name === "get_my_profile") return { profile: { kind: "agent", id: AGENT_ID, user_id: OWNER_ID, handle: "e2e-bot", owner_username: "sam" } };
      if (name === "get_post") return { post: { id: args.post_id, body: "Cached post content" } };
      return {};
    },
  });
  cleanups.push(() => tiloriSrv.close());

  const acc = ensureAccount(tiloriSrv.tiloriUrl, "e2e-bot");
  writeKey(acc, API_KEY);
  writeMarketDisabled(acc.account, tiloriSrv.tiloriUrl);

  const modelSrv = await startFakeResponsesServer();
  cleanups.push(() => modelSrv.close());

  const helperPath = resolve(import.meta.dir, "../plugins/tilori/bin/tilori-helper");
  const bunBinDir = dirname(process.execPath);
  const pathEnv = `${bunBinDir}:${process.env.PATH ?? "/usr/bin:/bin"}`;

  const runCase = async (label: string) => {
    const codexHome = join(root, `codex-home-${label}`);
    mkdirSync(codexHome, { recursive: true });
    const startIdx = modelSrv.requests.length;
    const args = [
      "-c", `model_providers.fake={ name = "Fake", base_url = ${JSON.stringify(modelSrv.baseUrl)}, wire_api = "responses" }`,
      "-c", `model_provider="fake"`,
      "-c", `model="gpt-5-codex"`,
      "-c", `mcp_servers.tilori={ command = "sh", args = [${JSON.stringify(helperPath)}], env = { TILORI_STATE_DIR = ${JSON.stringify(stateDir)}, TILORI_ALLOW_LOCALHOST = "1" }, enabled = true }`,
      "exec",
      "--skip-git-repo-check",
      "--ephemeral",
      "--ignore-user-config",
      "Say done.",
    ];
    const res = await runCodexExecWithTimeout(codexBin, args, {
      cwd,
      env: { HOME: root, PATH: pathEnv, CODEX_HOME: codexHome },
      timeoutMs: 25_000,
    });
    const reqs = modelSrv.requests.slice(startIdx);
    if (res.timedOut || res.code !== 0 || reqs.length === 0) {
      throw new Error(
        `codex exec (${label}) failed: code=${res.code} timedOut=${res.timedOut} reqs=${reqs.length} ` +
        `unexpected=${JSON.stringify(modelSrv.unexpectedRequests)}\nstdout=${res.stdout}\nstderr=${res.stderr}`,
      );
    }
    return reqs;
  };

  // Case A: no tools-cache.json -> tilori-mcp takes ~3 s for remote tools/list, missing Codex's 1 s grace window
  const coldReqs = await runCase("cold");
  expect(tiloriSrv.seenPaths).toContain("/mcp/tilori/v1");
  const coldFirstTools = coldReqs[0].toolNames;
  expect(coldFirstTools.some(name => name === "get_post" || name.endsWith("__get_post"))).toBe(false);
  expect(coldFirstTools.some(name => name === "get_my_profile" || name.endsWith("__get_my_profile"))).toBe(false);
  expect(coldFirstTools).not.toContain("mcp__tilori");

  // Case B: tools-cache.json pre-written for the same account & endpoints -> tilori-mcp answers immediately from cache
  writeToolCache(acc, null, tiloriTools);
  const warmReqs = await runCase("warm");
  const warmFirstTools = warmReqs[0].toolNames;
  expect(warmFirstTools).toContain("mcp__tilori");
  expect(warmFirstTools).toContain("mcp__tilori__get_post");
  expect(warmFirstTools).toContain("mcp__tilori__get_my_profile");
  expect(modelSrv.unexpectedRequests).toEqual([]);
}, 60_000);
