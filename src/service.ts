import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { TiloriError, requireThat } from "./errors";
import { assertNotSymlinkFile, ensurePrivateDir, stateRoot, validateConnectionName } from "./store";

export const TERMINAL_EXIT_CODE = 78;

export function serviceName(connection: string): string {
  return `tilori-codex-attach-${validateConnectionName(connection)}.service`;
}

function systemctl(args: string[], allowFail = false): string {
  requireThat(
    process.platform === "linux",
    "UNSUPPORTED_PLATFORM",
    "Background Desktop attach requires macOS (launchd) or Linux (systemd --user). On systems without a supported service manager, use prepare_tilori_notifications / CLI start instead.",
  );
  const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`;
  try {
    return execFileSync("systemctl", ["--user", ...args], {
      env: { ...process.env, XDG_RUNTIME_DIR: runtimeDir },
      timeout: 10_000,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (err: any) {
    if (allowFail) return "";
    const detail = err?.stderr?.toString()?.trim() || err?.message;
    throw new TiloriError(
      "SERVICE_COMMAND_FAILED",
      `systemctl --user ${args.join(" ")} failed (${detail}). If systemd --user is unavailable (e.g. WSL without systemd), use prepare_tilori_notifications / CLI start instead.`,
    );
  }
}

function launchDomain(): string {
  return `gui/${process.getuid!()}`;
}

function launchLabel(connection: string): string {
  return `ai.tilori.codex.attach.${validateConnectionName(connection)}`;
}

function launchctl(args: string[], probe = false): string {
  try {
    return execFileSync("/bin/launchctl", args, {
      timeout: 10_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err: any) {
    if (probe) return "";
    throw new TiloriError("SERVICE_COMMAND_FAILED",
      `launchctl ${args.join(" ")} failed (${err.stderr?.trim() || err.message}). Sign in to a macOS desktop session or use prepare_tilori_notifications for CLI mode.`);
  }
}

function unloadAgent(connection: string): void {
  const target = `${launchDomain()}/${launchLabel(connection)}`;
  if (launchctl(["print", target], true)) launchctl(["bootout", target]);
}

// Keep the job in the current login session. No global install or login item.
export function renderLaunchAgent(connection: string, launcher: string): string {
  const label = launchLabel(connection);
  const xml = (v: string) => v.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const env = {
    HOME: process.env.HOME || homedir(),
    CODEX_HOME: process.env.CODEX_HOME,
    TILORI_HOME: process.env.TILORI_HOME,
    TILORI_STATE_DIR: stateRoot(),
    TILORI_LAUNCHD: "1",
  };
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<plist version="1.0"><dict>',
    `<key>Label</key><string>${label}</string>`,
    "<key>ProgramArguments</key><array>",
    ...[launcher, "attach-listen", "--connection", connection].map(arg => `<string>${xml(arg)}</string>`),
    "</array>",
    "<key>EnvironmentVariables</key><dict>",
    ...Object.entries(env).filter(([, v]) => v).map(([k, v]) => `<key>${k}</key><string>${xml(v!)}</string>`),
    "</dict>",
    "<key>RunAtLoad</key><true/>",
    "<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>",
    "<key>ThrottleInterval</key><integer>5</integer>",
    "</dict></plist>",
    "",
  ].join("\n");
}

export function preflightService(): void {
  if (process.platform === "darwin") {
    launchctl(["print-disabled", launchDomain()]);
    return;
  }
  systemctl(["show-environment"]);
}

export function renderServiceUnit(
  connection: string,
  launcherPath: string,
  env: { home?: string; codexHome?: string; stateDir?: string; tiloriHome?: string } = {},
): string {
  const name = validateConnectionName(connection);
  const quote = (v: string) => JSON.stringify(v).replaceAll("%", "%%");
  const cmd = [launcherPath, "attach-listen", "--connection", name];
  const home = env.home ?? process.env.HOME ?? homedir();
  const codexHome = env.codexHome ?? process.env.CODEX_HOME;
  const stateDir = env.stateDir ?? process.env.TILORI_STATE_DIR;
  const tiloriHome = env.tiloriHome ?? process.env.TILORI_HOME;
  const envLines = [`Environment=${quote("HOME=" + home)}`];
  if (codexHome) envLines.push(`Environment=${quote("CODEX_HOME=" + codexHome)}`);
  if (stateDir) envLines.push(`Environment=${quote("TILORI_STATE_DIR=" + stateDir)}`);
  if (tiloriHome) envLines.push(`Environment=${quote("TILORI_HOME=" + tiloriHome)}`);

  return [
    "[Unit]",
    `Description=Tilori notifications for Codex (${name})`,
    "[Service]",
    "Type=simple",
    "UMask=0077",
    ...envLines,
    `ExecStart=:${cmd.map(quote).join(" ")}`,
    "Restart=on-failure",
    `RestartPreventExitStatus=${TERMINAL_EXIT_CODE}`,
    "RestartSec=5",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
}

export function installAndStartService(connection: string, launcherPath: string): string {
  const name = validateConnectionName(connection);
  const mac = process.platform === "darwin";
  const unitName = mac ? launchLabel(name) + ".plist" : serviceName(name);
  const dir = ensurePrivateDir(join(stateRoot(), "services"));
  const unitPath = join(dir, unitName);
  assertNotSymlinkFile(unitPath);
  const content = mac ? renderLaunchAgent(name, launcherPath) : renderServiceUnit(name, launcherPath);

  const tmp = join(dir, `.${unitName}.${randomUUID()}.tmp`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(fd, content);
    fsyncSync(fd);
  } finally { closeSync(fd); }
  renameSync(tmp, unitPath);

  if (mac) {
    unloadAgent(name);
    launchctl(["bootstrap", launchDomain(), unitPath]);
    return launchLabel(name);
  }
  systemctl(["daemon-reload"], true);
  systemctl(["enable", unitPath]);
  systemctl(["restart", "--no-block", unitName]);
  return unitName;
}

export function stopService(connection: string): void {
  if (process.platform === "darwin") return unloadAgent(connection);
  systemctl(["stop", serviceName(connection)], true);
}

export function removeService(connection: string): void {
  if (process.platform === "darwin") {
    unloadAgent(connection);
    const dir = ensurePrivateDir(join(stateRoot(), "services"));
    try { unlinkSync(join(dir, launchLabel(connection) + ".plist")); }
    catch (err: any) { if (err.code !== "ENOENT") throw err; }
    return;
  }
  const unitName = serviceName(connection);
  systemctl(["disable", "--now", unitName], true);
  try { unlinkSync(join(stateRoot(), "services", unitName)); } catch {}
  systemctl(["daemon-reload"], true);
}

export function isServiceActive(connection: string): boolean {
  if (process.platform === "darwin") {
    const job = launchctl(["print", `${launchDomain()}/${launchLabel(connection)}`], true);
    return /^\s*state = (running|spawn scheduled|waiting to run)\s*$/m.test(job);
  }
  if (process.platform !== "linux") return false;
  return systemctl(["is-active", serviceName(connection)], true) === "active";
}
