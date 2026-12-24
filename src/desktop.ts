import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { CodexClient, desktopSocketPath } from "./codex";
import { assertUuid, isUuid, requireThat, TiloriError } from "./errors";
import {
  type ConnectionConfig, type ConnectionState, keyFingerprint, readNotificationOwner,
  readPrincipal, readSession,
} from "./store";

const run = promisify(execFile);

type Target =
  | { delivery: "socket"; socket: string; cwd: string; mcpServer: string }
  | { delivery: "queue"; codex: string };

// Desktop helpers and login services often have a much smaller PATH than a terminal.
export async function findQueueBinary(explicit?: string): Promise<string> {
  const home = homedir();
  const candidates = explicit ? [explicit.includes("/") ? resolve(explicit) : Bun.which(explicit)] : [
    process.env.CODEX_APP_RUNTIME_CLI_PATH,
    Bun.which("codex"),
    join(home, ".local/bin/codex"),
    join(process.env.CODEX_HOME || join(home, ".codex"), "packages/standalone/current/bin/codex"),
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
    "/opt/homebrew/bin/codex", "/usr/local/bin/codex", "/usr/bin/codex",
  ];
  for (const bin of new Set(candidates)) {
    if (!bin || !isAbsolute(bin)) continue;
    try {
      const { stdout } = await run(bin, ["queue", "--help"], { timeout: 5000, cwd: home });
      if (stdout.includes("--thread") && stdout.includes("--message")) return bin;
    } catch { /* Try the next installed CLI. */ }
  }
  throw new TiloriError("CODEX_QUEUE_UNAVAILABLE",
    "No compatible Codex CLI found. Install Codex CLI or pass --codex PATH to attach.");
}

export async function desktopTarget(thread: string, socket?: string, binary?: string): Promise<Target> {
  assertUuid(thread, "INVALID_THREAD_ID");
  requireThat(!(socket && binary), "INVALID_ARGS", "Choose either --socket or --codex.");
  if (!binary) {
    const path = socket ?? desktopSocketPath();
    let client: CodexClient | undefined;
    try {
      client = await CodexClient.connect(path);
    } catch (err) {
      // Never bypass a failed identity/thread check or an explicitly chosen server.
      if (socket || !(err instanceof TiloriError) ||
          !["CODEX_SOCKET_MISSING", "CODEX_TRANSPORT", "CODEX_TIMEOUT"].includes(err.code)) throw err;
    }
    if (client) {
      try {
        const info = await client.ensureThreadLoaded(thread);
        const mcpServer = await client.discoverBridgeServer(thread);
        return { delivery: "socket", socket: path, cwd: info.cwd, mcpServer };
      } finally { client.close(); }
    }
  }
  return { delivery: "queue", codex: await findQueueBinary(binary) };
}

const QUEUED_LINE_RE = /^\s*Queued message ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) for thread ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.?\s*$/i;

export function parseQueuedSubmissionOutput(stdout: string, expectedThreadId: string): string | null {
  if (typeof stdout !== "string" || !isUuid(expectedThreadId)) return null;
  const expected = expectedThreadId.toLowerCase();
  for (const line of stdout.split(/\r?\n/)) {
    const match = QUEUED_LINE_RE.exec(line);
    if (!match) continue;
    const [, submissionId, threadId] = match;
    if (isUuid(submissionId) && isUuid(threadId) && threadId.toLowerCase() === expected) {
      return submissionId;
    }
  }
  return null;
}

export async function queueDesktopMessage(binary: string, thread: string, text: string): Promise<{ queuedSubmissionId: string | null }> {
  assertUuid(thread, "INVALID_THREAD_ID");
  try {
    // No shell, no --resume, and no implicit second server for the Desktop thread.
    const { stdout } = await run(binary, ["queue", "--thread", thread, "--message", text], {
      timeout: 15_000, cwd: homedir(), maxBuffer: 64 * 1024,
    });
    return { queuedSubmissionId: parseQueuedSubmissionOutput(stdout, thread) };
  } catch {
    // Child-process errors include the full command line, including private wake text.
    throw new TiloriError("CODEX_QUEUE_FAILED", "Codex could not queue the message. Check the CLI path and Desktop thread.");
  }
}

export function checkQueueBinding(config: ConnectionConfig): void {
  const ref = config.threadId && readSession(config.threadId);
  const principal = readPrincipal(config.account);
  requireThat(ref && ref.account === config.account && ref.endpoint === config.endpoint &&
    ref.handle === config.agent && principal?.agent && principal.agent === config.agentId &&
    principal.owner === config.ownerId && principal.keyFingerprint &&
    principal.keyFingerprint === keyFingerprint(ref) && readNotificationOwner(config.account) === config.name,
    "AGENT_REBOUND", "The thread binding, credentials or notification owner changed. Reconnect and attach again.", true);
}

export function prepareDesktopState(state: ConnectionState, delivery: Target["delivery"]): void {
  if (state.get("delivery") !== delivery || state.mode() === "DISCONNECTED" || delivery === "queue") {
    state.del("verified");
    state.del("verify_client_id");
    state.del("verify_attempts");
  }
  if (delivery !== "queue" || state.mode() === "DISCONNECTED") {
    state.del("queue_submission_id");
    state.del("queue_pending_until");
  }
  state.del("queue_challenge");
  state.del("last_error");
  state.set("delivery", delivery);
  state.setMode("RUNNING");
}
