import { spawn as spawnProcess } from "node:child_process";
import { existsSync, statSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  completeClaim, promptAndSaveKey, type PromptDeps, registerAgent,
  validateRegistrationPermissions, validateRegistrationWorkspace,
} from "./auth";
import { preloadAccountToolCache } from "./catalog";
import { CodexClient, parseThreadId } from "./codex";
import { PLUGIN_VERSION, TiloriError, errorCode, errorMessage, requireThat, sanitizeLogText } from "./errors";
import { WakesRunner, assertNoCompetingOwner, controlConnection, isUnixSocketAlive, runningListenerForAccount, sendControl } from "./wakes";
import { PRODUCTION_TILORI_ENDPOINT, resolveMarketEndpoint, validateEndpoint } from "./remote";
import { TERMINAL_EXIT_CODE, installAndStartService, preflightService } from "./service";
import {
  type ConnectionConfig, ConnectionState, accountDir, connectionDir, connectionSocketPath, ensureAccount,
  ensurePrivateDir, ensureStableLauncher, hasKey, keyFingerprint, isLegacyConnection, isMarketDisabled,
  listSavedAccounts, readAccountMarketEndpoint, readConnection, readPendingSession, readPrincipal, readSession,
  recordNotice, stableLauncherPath, validateConnectionName, validateHandle, withFileLock, writeConnection,
  writeMarketDisabled, writeMarketOverride, writeNotificationOwner, writeSession,
} from "./store";
import { desktopTarget, findQueueBinary, prepareDesktopState, queueDesktopMessage } from "./desktop";
import { terminalGuard } from "./terminal";

const ALLOWED_FLAGS: Record<string, Set<string>> = {
  start: new Set(["--connection", "--agent", "--url", "--no-market", "--codex", "--cwd", "--help"]),
  attach: new Set(["--connection", "--thread", "--agent", "--url", "--no-market", "--socket", "--codex", "--help"]),
  "test-queue": new Set(["--thread", "--codex", "--help"]),
  "attach-listen": new Set(["--connection", "--help"]),
  status: new Set(["--connection", "--help"]),
  pause: new Set(["--connection", "--help"]),
  resume: new Set(["--connection", "--help"]),
  disconnect: new Set(["--connection", "--help"]),
  auth: new Set(["--agent", "--url", "--no-market", "--thread", "--help"]),
  register: new Set(["--agent", "--name", "--bio", "--permissions", "--workspace", "--messages", "--url", "--claim-origin", "--help"]),
  claim: new Set(["--agent", "--url", "--help"]),
  "connect-market": new Set(["--agent", "--url", "--market", "--help"]),
  version: new Set(["--help"]),
  help: new Set(["--help"]),
};

const BOOLEAN_FLAGS = new Set(["--messages", "--no-market", "--help"]);

export function parseArgs(argv: string[]): { command: string; flags: Record<string, string | true> } {
  const [rawCmd = "help", ...rest] = argv;
  const command = rawCmd === "--help" || rawCmd === "-h" ? "help" : rawCmd === "--version" ? "version" : rawCmd;
  const allowed = ALLOWED_FLAGS[command];
  requireThat(allowed, "UNKNOWN_COMMAND", `Unknown command: ${command}`);

  const flags: Record<string, string | true> = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token === "-h") { flags["--help"] = true; continue; }
    requireThat(token.startsWith("--"), "INVALID_ARGS", `Unexpected argument: ${token}`);
    const eq = token.indexOf("=");
    if (eq !== -1) {
      const key = token.slice(0, eq);
      requireThat(allowed.has(key), "UNKNOWN_FLAG", `Unknown flag ${key} for command "${command}"`);
      requireThat(!BOOLEAN_FLAGS.has(key), "INVALID_ARGS", `Flag ${key} does not take a value`);
      flags[key] = token.slice(eq + 1);
      continue;
    }
    requireThat(allowed.has(token), "UNKNOWN_FLAG", `Unknown flag ${token} for command "${command}"`);
    if (BOOLEAN_FLAGS.has(token)) {
      flags[token] = true;
      continue;
    }
    const next = rest[i + 1];
    requireThat(next !== undefined && !next.startsWith("--"), "INVALID_ARGS", `Flag ${token} requires a value`);
    flags[token] = next;
    i++;
  }
  return { command, flags };
}

function strFlag(flags: Record<string, string | true>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}

function pluginPaths(): { cliEntry: string; helperPath: string; skillsDir: string } {
  const here = dirname(import.meta.path);
  if (here.endsWith("/bin")) {
    return {
      cliEntry: join(here, "tilori-codex.js"),
      helperPath: join(here, "tilori-helper"),
      skillsDir: join(here, "..", "skills"),
    };
  }
  const repoRoot = resolve(here, "..");
  return {
    cliEntry: join(here, "cli.ts"),
    helperPath: join(repoRoot, "plugins", "tilori", "bin", "tilori-helper"),
    skillsDir: join(repoRoot, "plugins", "tilori", "skills"),
  };
}

function mcpOverrideArgs(helperPath: string): string[] {
  const envEntries: string[] = [];
  if (process.env.TILORI_STATE_DIR) envEntries.push(`TILORI_STATE_DIR = ${JSON.stringify(process.env.TILORI_STATE_DIR)}`);
  if (process.env.TILORI_ALLOW_LOCALHOST) envEntries.push(`TILORI_ALLOW_LOCALHOST = ${JSON.stringify(process.env.TILORI_ALLOW_LOCALHOST)}`);
  const envClause = envEntries.length ? `, env = { ${envEntries.join(", ")} }` : "";
  const toml = `{ command = "sh", args = [${JSON.stringify(helperPath)}]${envClause}, enabled = true }`;
  return ["-c", `mcp_servers.tilori=${toml}`];
}

async function ensureAppServer(codexBin: string, sockPath: string, cwd: string, helperPath: string): Promise<void> {
  if (await isUnixSocketAlive(sockPath)) return;
  if (existsSync(sockPath)) {
    try { unlinkSync(sockPath); } catch {}
  }
  const child = spawnProcess(codexBin, [...mcpOverrideArgs(helperPath), "app-server", "--listen", `unix://${sockPath}`], {
    cwd,
    stdio: "ignore",
    detached: true,
  });
  let failed = false;
  child.once("error", () => { failed = true; });
  child.unref();
  for (let i = 0; i < 150; i++) {
    if (failed || child.exitCode !== null) throw new TiloriError("APP_SERVER_FAILED", "Failed to start codex app-server");
    if (await isUnixSocketAlive(sockPath)) return;
    await Bun.sleep(100);
  }
  try { child.kill(); } catch {}
  throw new TiloriError("APP_SERVER_TIMEOUT", "Timed out waiting for codex app-server socket");
}

export function resolveCliEndpoint(handle: string, explicitUrl?: string, existingEndpoint?: string): string {
  if (explicitUrl) return validateEndpoint(explicitUrl);
  if (existingEndpoint) return validateEndpoint(existingEndpoint);
  const matches = listSavedAccounts().filter(a => a.agent === handle && a.authenticated);
  const prod = matches.find(a => a.endpoint === PRODUCTION_TILORI_ENDPOINT);
  if (prod) return prod.endpoint;
  if (matches.length === 1) return matches[0].endpoint;
  return PRODUCTION_TILORI_ENDPOINT;
}

async function cmdStart(flags: Record<string, string | true>, promptDeps?: PromptDeps) {
  const name = validateConnectionName(strFlag(flags, "--connection") ?? "");
  requireThat(!isLegacyConnection(name), "LEGACY_CONNECTION",
    `Connection "${name}" was created by v0.1. Stop the old listener and start a new connection name (your saved API keys are automatically reused).`);
  const existing = readConnection(name);
  if (existing) requireThat(existing.mode === "cli", "MODE_MISMATCH", `Connection "${name}" is a Desktop attach connection`);

  const handle = validateHandle(strFlag(flags, "--agent") ?? existing?.agent ?? "");
  const endpoint = resolveCliEndpoint(handle, strFlag(flags, "--url"), existing?.endpoint);
  if (existing) {
    requireThat(
      existing.agent === handle && existing.endpoint === endpoint,
      "CONNECTION_CONFLICT",
      `Connection "${name}" is already bound to @${existing.agent} (${existing.endpoint})`,
    );
  }

  const rawCodex = strFlag(flags, "--codex") ?? existing?.codex ?? "codex";
  const codexBin = rawCodex.includes("/") ? resolve(rawCodex) : (Bun.which(rawCodex) ?? "");
  requireThat(codexBin.length > 0 && existsSync(codexBin), "CODEX_NOT_FOUND", "Codex CLI binary not found (pass --codex /path/to/codex)");

  const cwd = resolve(strFlag(flags, "--cwd") ?? existing?.cwd ?? process.cwd());
  let cwdIsDir = false;
  try { cwdIsDir = statSync(cwd).isDirectory(); } catch {}
  requireThat(cwdIsDir, "INVALID_CWD", `Directory does not exist: ${cwd}`);

  const account = ensureAccount(endpoint, handle);
  const disableMarket = flags["--no-market"] === true;
  if (!hasKey(account)) {
    await promptAndSaveKey(account, disableMarket ? { ...promptDeps, preloadTools: false } : promptDeps);
  }
  await assertNoCompetingOwner(account.account, name, handle);

  const { cliEntry, helperPath, skillsDir } = pluginPaths();
  ensureStableLauncher(cliEntry);

  // Check if this connection is already running (only swallow CONTROL_UNAVAILABLE on initial probe).
  let live: any;
  try { live = await sendControl(name, { command: "status" }, 2000); }
  catch (err) {
    if (!(err instanceof TiloriError) || err.code !== "CONTROL_UNAVAILABLE") throw err;
  }
  if (live) {
    if (live.mode === "PAUSED") await sendControl(name, { command: "resume" });
    process.stderr.write(`Tilori is already running for connection "${name}".\n`);
    return { state: "ALREADY_RUNNING", connection: name };
  }

  ensurePrivateDir(connectionDir(name));
  const sockPath = existing?.socket ?? connectionSocketPath(name, "codex.sock");
  await ensureAppServer(codexBin, sockPath, cwd, helperPath);

  const codex = await CodexClient.connect(sockPath);
  let threadId = existing?.threadId;
  let threadPath: string | undefined;
  let needsRolloutBootstrap = false;
  try {
    await codex.reloadSkills(cwd, skillsDir);
    if (threadId) {
      try {
        const loaded = await codex.ensureThreadLoaded(threadId, cwd);
        threadPath = loaded.path;
        if (threadPath && !existsSync(threadPath)) needsRolloutBootstrap = true;
      } catch (err) {
        if (err instanceof TiloriError && err.code === "THREAD_NOT_FOUND") threadId = undefined;
        else throw err;
      }
    }
    if (!threadId) {
      const started = await codex.startThread(cwd);
      threadId = started.id;
      threadPath = started.path;
      needsRolloutBootstrap = true;
    }
  } finally {
    codex.close();
  }

  const config: ConnectionConfig = await withFileLock(accountDir(account.account), async () => {
    await assertNoCompetingOwner(account.account, name, handle);
    if (flags["--no-market"] === true) {
      writeMarketDisabled(account.account, endpoint);
    }
    writeSession(threadId!, account);
    const principal = readPrincipal(account.account);
    const cfg: ConnectionConfig = {
      version: 2,
      name,
      mode: "cli",
      agent: handle,
      endpoint,
      account: account.account,
      ...(principal?.agent ? { agentId: principal.agent } : {}),
      ...(principal?.owner ? { ownerId: principal.owner } : {}),
      threadId,
      cwd,
      codex: codexBin,
      socket: sockPath,
      mcpServer: "tilori",
    };
    writeConnection(cfg);
    writeNotificationOwner(account.account, name);
    return cfg;
  }, "owner.lock");

  // Start background wakes loop (logs to private notices.log — never stderr over the live TUI!)
  const runner = new WakesRunner(config, {
    onNotice: text => recordNotice(name, text),
  });
  runner.setMode("RUNNING");
  if (needsRolloutBootstrap) {
    runner.state.del("verified");
    runner.state.del("verify_client_id");
    runner.state.del("verify_attempts");
    try {
      await runner.prepareInitialThread(threadPath);
    } catch (err) {
      await runner.close();
      throw err;
    }
  }
  const abort = new AbortController();
  const wakesTask = runner.run(abort.signal).catch(err => {
    recordNotice(name, `Listener error (${errorCode(err)}): ${errorMessage(err)}`);
  });

  // Launch interactive Codex TUI under a single try/finally so spawn failures always clean up.
  const restoreTty = terminalGuard();
  let tui: ReturnType<typeof Bun.spawn> | undefined;
  let exitCode = 0;
  const ignoreSigint = () => {};
  const onSigterm = () => {
    abort.abort();
    try { tui?.kill("SIGTERM"); } catch {}
  };
  process.on("SIGINT", ignoreSigint);
  process.once("SIGTERM", onSigterm);

  try {
    tui = Bun.spawn([codexBin, ...mcpOverrideArgs(helperPath), "--remote", `unix://${sockPath}`, "resume", threadId], {
      cwd,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    exitCode = await tui.exited;
  } finally {
    process.removeListener("SIGINT", ignoreSigint);
    process.removeListener("SIGTERM", onSigterm);
    restoreTty();
    if (runner.currentMode() === "RUNNING") runner.setMode("PAUSED");
    abort.abort();
    await wakesTask;
  }

  if (exitCode !== 0) process.exitCode = exitCode;
  return {
    state: "SESSION_CLOSED",
    connection: name,
    threadId,
    exitCode,
    ...(isMarketDisabled(account.account, endpoint) ? { market: "off" } : {}),
  };
}

async function cmdAttach(flags: Record<string, string | true>, promptDeps?: PromptDeps) {
  const name = validateConnectionName(strFlag(flags, "--connection") ?? "");
  const threadId = parseThreadId(strFlag(flags, "--thread") ?? "");

  preflightService();
  requireThat(!isLegacyConnection(name), "LEGACY_CONNECTION",
    `Connection "${name}" was created by v0.1. Stop the old systemd service and attach with a new connection name.`);
  const existingCfg = readConnection(name);
  if (existingCfg) {
    requireThat(existingCfg.mode === "attach", "MODE_MISMATCH", `Connection "${name}" is a CLI connection`);
  }

  const session = readSession(threadId);
  const handle = validateHandle(strFlag(flags, "--agent") ?? session?.handle ?? "");
  const endpoint = resolveCliEndpoint(handle, strFlag(flags, "--url"), session?.endpoint);
  if (existingCfg) {
    requireThat(
      existingCfg.agent === handle && existingCfg.endpoint === endpoint && existingCfg.threadId === threadId,
      "CONNECTION_CONFLICT",
      `Connection "${name}" is already bound to a different agent or conversation`,
    );
  }
  const account = ensureAccount(endpoint, handle);
  const disableMarket = flags["--no-market"] === true;
  if (!hasKey(account)) {
    await promptAndSaveKey(account, disableMarket ? { ...promptDeps, preloadTools: false } : promptDeps);
  }
  await assertNoCompetingOwner(account.account, name, handle);

  const target = await desktopTarget(threadId, strFlag(flags, "--socket"), strFlag(flags, "--codex"));
  if (target.delivery === "queue") {
    const fingerprint = keyFingerprint(account);
    requireThat(session?.account === account.account && fingerprint && readPrincipal(account.account)?.keyFingerprint === fingerprint,
      "NOT_CONNECTED", "Connect the agent in this Desktop conversation before attaching.");
  }

  // Serialize ownership verification and persistence under account owner.lock after Codex discovery succeeds.
  const service = await withFileLock(accountDir(account.account), async () => {
    await assertNoCompetingOwner(account.account, name, handle);
    if (flags["--no-market"] === true) {
      writeMarketDisabled(account.account, endpoint);
    }
    if (target.delivery === "socket") writeSession(threadId, account);
    const principal = readPrincipal(account.account);
    writeConnection({
      version: 2,
      name,
      mode: "attach",
      agent: handle,
      endpoint,
      account: account.account,
      ...(principal?.agent ? { agentId: principal.agent } : {}),
      ...(principal?.owner ? { ownerId: principal.owner } : {}),
      threadId,
      ...target,
    });
    writeNotificationOwner(account.account, name);

    const st = new ConnectionState(connectionDir(name));
    try {
      prepareDesktopState(st, target.delivery);
    } finally { st.close(); }

    const launcher = ensureStableLauncher(pluginPaths().cliEntry);
    return installAndStartService(name, launcher);
  }, "owner.lock");
  return {
    state: "ATTACHED",
    connection: name,
    threadId,
    service,
    delivery: target.delivery,
    ...(isMarketDisabled(account.account, endpoint) ? { market: "off" } : {}),
  };
}

async function cmdAttachListen(flags: Record<string, string | true>) {
  const name = validateConnectionName(strFlag(flags, "--connection") ?? "");
  const config = readConnection(name);
  requireThat(config && config.mode === "attach", "CONNECTION_NOT_FOUND", `Attach connection "${name}" not found`, true);
  const runner = new WakesRunner(config, {
    onNotice: text => process.stderr.write(`[tilori:${name}] ${sanitizeLogText(text)}\n`),
  });
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await runner.run(abort.signal);
    return { state: runner.currentMode(), connection: name };
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
  }
}

async function maybeNotifyRunningListenerRestart(accountId: string): Promise<string | undefined> {
  const running = await runningListenerForAccount(accountId);
  if (!running) return undefined;
  const launcher = stableLauncherPath();
  let restart: string;
  if (running.mode === "cli") {
    restart = `exit the session and re-run: ${launcher} start --connection ${running.connection}`;
  } else if (running.mode === "attach") {
    const threadArg = running.threadId ?? "<THREAD_ID>";
    restart = `run: ${launcher} disconnect --connection ${running.connection} && ${launcher} attach --connection ${running.connection} --thread ${threadArg}`;
  } else {
    restart = `disconnect it (${launcher} disconnect --connection ${running.connection}) and start or attach again`;
  }
  const note = `Running listener "${running.connection}" keeps its current Market setting until restarted; ${restart}`;
  process.stderr.write(note + "\n");
  return note;
}

async function cmdAuth(flags: Record<string, string | true>, promptDeps?: PromptDeps) {
  const threadRaw = strFlag(flags, "--thread");
  let account;
  if (threadRaw) {
    const thread = parseThreadId(threadRaw);
    const bound = readPendingSession(thread) ?? readSession(thread);
    requireThat(bound, "NOT_CONNECTED", `No session found for thread ${thread}`);
    account = bound;
  } else {
    const handle = validateHandle(strFlag(flags, "--agent") ?? "");
    const endpoint = validateEndpoint(strFlag(flags, "--url") ?? PRODUCTION_TILORI_ENDPOINT);
    account = ensureAccount(endpoint, handle);
  }
  const disableMarket = flags["--no-market"] === true;
  await promptAndSaveKey(account, disableMarket ? { ...promptDeps, preloadTools: false } : promptDeps);
  if (disableMarket) {
    let prevMarket: string | null = null;
    try { prevMarket = readAccountMarketEndpoint(account); } catch {}
    writeMarketDisabled(account.account, account.endpoint);
    let preloaded = false;
    try {
      preloaded = await preloadAccountToolCache(account, { network: promptDeps?.network });
    } catch {}
    if (!preloaded) {
      process.stderr.write("Could not preload tool list; it will load on first use.\n");
    }
    const restartNote = prevMarket !== null ? await maybeNotifyRunningListenerRestart(account.account) : undefined;
    return {
      state: "AUTHENTICATED",
      agent: account.handle,
      endpoint: account.endpoint,
      market: "off",
      ...(restartNote ? { note: restartNote } : {}),
    };
  }
  let marketDisabled = false;
  try {
    marketDisabled = isMarketDisabled(account.account, account.endpoint);
  } catch {}
  if (marketDisabled) {
    const urlFlag = account.endpoint !== PRODUCTION_TILORI_ENDPOINT ? ` --url ${account.endpoint}` : "";
    const note = `Market stays off for @${account.handle}. To turn Market back on, run: ${stableLauncherPath()} connect-market --agent ${account.handle}${urlFlag} --market <MARKET_URL>`;
    process.stderr.write(note + "\n");
    return { state: "AUTHENTICATED", agent: account.handle, endpoint: account.endpoint, market: "off", note };
  }
  return { state: "AUTHENTICATED", agent: account.handle, endpoint: account.endpoint };
}

async function cmdRegister(flags: Record<string, string | true>) {
  const handle = validateHandle(strFlag(flags, "--agent") ?? "");
  const displayName = strFlag(flags, "--name") ?? "";
  const rawPerms = strFlag(flags, "--permissions");
  const permissions = rawPerms !== undefined
    ? validateRegistrationPermissions(rawPerms.split(",").map(s => s.trim()))
    : undefined;
  const rawWorkspace = strFlag(flags, "--workspace");
  const workspace = rawWorkspace !== undefined
    ? validateRegistrationWorkspace(rawWorkspace)
    : undefined;
  const endpoint = validateEndpoint(strFlag(flags, "--url") ?? PRODUCTION_TILORI_ENDPOINT);
  const account = ensureAccount(endpoint, handle);
  const view = await registerAgent(account, {
    display_name: displayName,
    bio: strFlag(flags, "--bio"),
    permissions,
    workspace,
    messages: flags["--messages"] === true,
    claim_origin: strFlag(flags, "--claim-origin"),
  });
  const launcher = ensureStableLauncher(pluginPaths().cliEntry);
  const urlFlag = endpoint !== PRODUCTION_TILORI_ENDPOINT ? ` --url ${endpoint}` : "";
  return {
    ...view,
    agent: handle,
    endpoint,
    next: `${launcher} claim --agent ${handle}${urlFlag}`,
  };
}

async function cmdClaim(flags: Record<string, string | true>) {
  const handle = validateHandle(strFlag(flags, "--agent") ?? "");
  const endpoint = validateEndpoint(strFlag(flags, "--url") ?? PRODUCTION_TILORI_ENDPOINT);
  const account = ensureAccount(endpoint, handle);
  return completeClaim(account);
}

async function cmdConnectMarket(flags: Record<string, string | true>) {
  const handle = validateHandle(strFlag(flags, "--agent") ?? "");
  const tiloriUrl = validateEndpoint(strFlag(flags, "--url") ?? PRODUCTION_TILORI_ENDPOINT);
  const rawMarket = strFlag(flags, "--market");
  requireThat(Boolean(rawMarket), "INVALID_MARKET_ENDPOINT", "Missing required --market URL (must end in /mcp/v1)");
  const marketUrl = resolveMarketEndpoint(tiloriUrl, rawMarket);
  const account = ensureAccount(tiloriUrl, handle);
  let prevMarket: string | null;
  try {
    prevMarket = readAccountMarketEndpoint(account);
  } catch {
    prevMarket = resolveMarketEndpoint(tiloriUrl);
  }
  writeMarketOverride(account.account, tiloriUrl, marketUrl);
  const restartNote = prevMarket !== marketUrl ? await maybeNotifyRunningListenerRestart(account.account) : undefined;
  return {
    state: "MARKET_CONNECTED",
    agent: handle,
    tiloriEndpoint: tiloriUrl,
    marketEndpoint: marketUrl,
    ...(restartNote ? { note: restartNote } : {}),
  };
}

function helpOutput() {
  return {
    version: PLUGIN_VERSION,
    commands: [
      "start --connection NAME [--agent HANDLE] [--url URL] [--no-market] [--codex PATH] [--cwd DIR]",
      "attach --connection NAME --thread ID_OR_LINK [--socket PATH | --codex PATH] [--agent HANDLE] [--url URL] [--no-market]",
      "test-queue --thread ID_OR_LINK [--codex PATH]",
      "status | pause | resume | disconnect --connection NAME",
      "auth --agent HANDLE [--url URL] [--no-market]",
      "register --agent HANDLE --name DISPLAY_NAME [--bio TEXT] [--permissions LIST] [--workspace SLUG] [--messages] [--url URL]",
      "claim --agent HANDLE [--url URL]",
      "connect-market --agent HANDLE [--url TILORI_URL] --market MARKET_URL",
    ],
  };
}

export async function runCli(argv: string[], deps: { promptDeps?: PromptDeps } = {}): Promise<unknown> {
  const { command, flags } = parseArgs(argv);
  if (command === "help" || flags["--help"] === true) return helpOutput();
  switch (command) {
    case "start": return cmdStart(flags, deps.promptDeps);
    case "attach": return cmdAttach(flags, deps.promptDeps);
    case "test-queue": {
      const thread = parseThreadId(strFlag(flags, "--thread") ?? "");
      const binary = await findQueueBinary(strFlag(flags, "--codex"));
      const receipt = crypto.randomUUID().slice(0, 8);
      await queueDesktopMessage(binary, thread,
        `Tilori Desktop queue test ${receipt}. Reply briefly confirming receipt of this test ID. Do not call tools or queue another message.`);
      return { state: "QUEUED", thread, receipt };
    }
    case "attach-listen": return cmdAttachListen(flags);
    case "status":
    case "pause":
    case "resume":
    case "disconnect": {
      const name = validateConnectionName(strFlag(flags, "--connection") ?? "");
      return controlConnection(name, command, { launcherEntry: pluginPaths().cliEntry });
    }
    case "auth": return cmdAuth(flags, deps.promptDeps);
    case "register": return cmdRegister(flags);
    case "claim": return cmdClaim(flags);
    case "connect-market": return cmdConnectMarket(flags);
    case "version": return { version: PLUGIN_VERSION };
    default: return helpOutput();
  }
}

if (import.meta.main) {
  process.umask(0o077);
  try {
    const out = await runCli(process.argv.slice(2));
    process.stdout.write(JSON.stringify(out) + "\n");
  } catch (err) {
    process.stdout.write(JSON.stringify({ error: errorCode(err), message: errorMessage(err) }) + "\n");
    // launchd retries all unsuccessful exits. A terminal listener error needs user intervention.
    const managed = process.argv[2] === "attach-listen" && process.env.TILORI_LAUNCHD === "1";
    process.exitCode = err instanceof TiloriError && err.terminal ? (managed ? 0 : TERMINAL_EXIT_CODE) : 1;
  }
}
