#!/usr/bin/env node
// Bundles the agent host, its control tool, the maintenance check, the review replay, the rollback hold, the report of
// what waits before main and the paid smoke check into plain JavaScript, so they run with plain `node`:
//
//   node scripts/build-agent-host.mjs [outDir]      (default: dist/, also `npm run build:agent-host`)
//
// lib/ is inlined; Node built-ins and npm packages stay external and load from node_modules at run time.
// Any bundler warning, or an import that cannot be resolved, fails the build.
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "rolldown";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = resolve(root, process.argv[2] ?? "dist");
const requireFromRoot = createRequire(resolve(root, "package.json"));

const ENTRIES = {
  "agent-host.js": "scripts/agent-host.mjs",
  "agent-host-ctl.js": "scripts/agent-host-ctl.mjs",
  "maintenance-check.js": "scripts/maintenance-check.mjs",
  "replay-owner-reviews.js": "scripts/replay-owner-reviews.mjs",
  "hold-for-rollback.js": "scripts/hold-for-rollback.mjs",
  "record-main-commit.js": "scripts/record-main-commit.mjs",
  "main-door.js": "scripts/main-door.mjs",
  "host-update-door.js": "scripts/host-update-door.mjs",
  // Loaded by scripts/smoke-reviewer-schemas.mjs where Rolldown is not installed.
  "isolation-smoke.js": "lib/claude/isolation-smoke.ts"
};

/** Bare specifiers are npm packages or built-ins; "@/", relative and absolute ones are the app's own sources. */
function isExternal(id) {
  return !id.startsWith("@/") && !id.startsWith(".") && !id.startsWith("\0") && !isAbsolute(id);
}

async function bundle(fileName, entry) {
  const { output } = await build({
    cwd: root,
    input: entry,
    platform: "node",
    external: isExternal,
    resolve: { alias: { "@": root } },
    onwarn(warning) {
      throw new Error(`${entry}: ${warning.message}`);
    },
    output: { file: resolve(outDir, fileName), format: "esm", codeSplitting: false }
  });
  // External packages are not followed by the bundler, so check here that node will find them.
  for (const chunk of output.filter((item) => item.type === "chunk")) {
    for (const id of [...chunk.imports, ...chunk.dynamicImports]) {
      if (!isBuiltin(id)) {
        requireFromRoot.resolve(id);
      }
    }
  }
}

try {
  mkdirSync(outDir, { recursive: true });
  // The repository's package.json has no "type", so node would read the .js bundles as CommonJS without this.
  writeFileSync(resolve(outDir, "package.json"), `${JSON.stringify({ type: "module" })}\n`);
  for (const [fileName, entry] of Object.entries(ENTRIES)) {
    await bundle(fileName, entry);
  }
} catch (error) {
  process.stderr.write(`build-agent-host failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
}
