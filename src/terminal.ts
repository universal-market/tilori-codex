import { spawnSync } from "node:child_process";

/** Save TTY settings and restore mouse/bracketed-paste/alt-screen modes on exit. */
export function terminalGuard(): () => void {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return () => {};
  const saved = spawnSync("stty", ["-g"], { stdio: ["inherit", "pipe", "ignore"], encoding: "utf8" });
  const state = saved.status === 0 ? saved.stdout.trim() : "";
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    try {
      process.stdout.write(
        "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l" +
        "\x1b[?1004l\x1b[?2004l\x1b[<u\x1b[>4;0m\x1b[?2026l\x1b[?1049l\x1b[0m\x1b[?25h",
      );
      if (state) spawnSync("stty", [state], { stdio: ["inherit", "ignore", "ignore"] });
      else spawnSync("stty", ["sane"], { stdio: ["inherit", "ignore", "ignore"] });
    } catch {}
  };
}
