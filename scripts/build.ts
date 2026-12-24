import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PLUGIN_VERSION } from "../src/errors";

const root = join(import.meta.dir, "..");
const outDir = join(root, "plugins/tilori/bin");
const checkOnly = process.argv.includes("--check");

// Verify version consistency across package.json, src/errors.ts, and both plugin manifests.
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const codexManifest = JSON.parse(readFileSync(join(root, "plugins/tilori/.codex-plugin/plugin.json"), "utf8"));
const pluginManifest = JSON.parse(readFileSync(join(root, "plugins/tilori/plugin.json"), "utf8"));
for (const [label, version] of [
  ["package.json", pkg.version],
  ["plugins/tilori/.codex-plugin/plugin.json", codexManifest.version],
  ["plugins/tilori/plugin.json", pluginManifest.version],
]) {
  if (version !== PLUGIN_VERSION) {
    console.error(`Version mismatch: ${label} has ${version}, expected ${PLUGIN_VERSION}`);
    process.exit(1);
  }
}

if (!checkOnly) mkdirSync(outDir, { recursive: true });

const bundles: [string, string][] = [
  ["src/cli.ts", "tilori-codex.js"],
  ["src/mcp.ts", "tilori-mcp.js"],
];

for (const [src, dest] of bundles) {
  const result = await Bun.build({
    entrypoints: [join(root, src)],
    target: "bun",
    minify: true,
    sourcemap: "none",
    define: {
      "process.env.WS_NO_BUFFER_UTIL": '"1"',
      "process.env.WS_NO_UTF_8_VALIDATE": '"1"',
    },
  });
  if (!result.success || result.outputs.length !== 1) {
    console.error(`Build failed for ${src}:`, result.logs);
    process.exit(1);
  }
  const bytes = Buffer.from(await result.outputs[0].arrayBuffer());
  const outPath = join(outDir, dest);
  if (checkOnly) {
    if (!existsSync(outPath) || !readFileSync(outPath).equals(bytes)) {
      console.error(`Bundle out of date or missing: ${outPath}. Run 'bun run build'.`);
      process.exit(1);
    }
  } else {
    writeFileSync(outPath, bytes);
  }
}
