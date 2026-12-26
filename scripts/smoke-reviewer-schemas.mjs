#!/usr/bin/env node
// Makes small real (paid) Claude calls: two that check what the app's one-shot calls load, then one for each of the
// Playbook Reviewer, Feedback Triage and owner schemas:
//
//   npm run smoke:reviewer-schemas [-- --isolation-only | --record]
//
// A person runs this; agent sessions must not (it spends money outside the app's ledger). See docs/PLAYBOOKS.md.
// The host guards run first: until they pass, nothing is created, no app code is loaded and
// claude is not started. App modules are TypeScript, so they are bundled into the run's temp directory with Rolldown
// (as for the agent host); that is why everything but the guards is imported dynamically.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { checkHostGuards } from "./smoke-guards.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function say(line) {
  process.stdout.write(`${line}\n`);
}

function fail(line) {
  process.stderr.write(`${line}\n`);
  process.exitCode = 1;
}

async function loadSmoke(outDir) {
  const { build } = await import("rolldown");
  const requireFromRoot = createRequire(join(root, "package.json"));
  const file = join(outDir, "smoke.mjs");
  await build({
    cwd: root,
    input: "lib/claude/isolation-smoke.ts",
    platform: "node",
    external: (id) => !id.startsWith("@/") && !id.startsWith(".") && !id.startsWith("\0") && !id.startsWith("/"),
    resolve: { alias: { "@": root } },
    logLevel: "silent",
    output: {
      file,
      format: "esm",
      codeSplitting: false,
      // The bundle lives outside the repository, so packages are imported by their resolved location.
      paths: (id) => (isBuiltin(id) ? id : pathToFileURL(requireFromRoot.resolve(id)).href)
    }
  });
  return import(pathToFileURL(file).href);
}

function both(path) {
  try {
    return [...new Set([path, realpathSync(path)])];
  } catch {
    return [path];
  }
}

async function run(record, isolationOnly) {
  const temp = mkdtempSync(join(tmpdir(), "rf-smoke-"));
  try {
    // Unconditional: importing app code must never reach real data, whatever the caller's environment says.
    process.env.RF_DB_PATH = join(temp, "data", "app.db");
    process.env.RF_LOG_DIR = join(temp, "logs");
    process.env.RF_RUNTIME_DATA_ROOT = join(temp, "runtime-data");
    process.env.RF_SOURCE_CODE_ROOT = join(temp, "code");
    process.env.RF_USER_HOME_ROOT = join(temp, "homes");
    const workDir = join(temp, "work");
    mkdirSync(workDir);

    const { runSmoke } = await loadSmoke(join(temp, "bundle"));
    const projectId = /\/code\/([^/]+)\/(?:repo|worktrees)(?:\/|$)/.exec(root)?.[1];
    const packageName = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).name;
    const outcome = await runSmoke({
      record,
      isolationOnly,
      sourceEnv: process.env,
      workDir,
      sanitize: {
        tmpDirs: both(temp),
        homeDirs: [...both(homedir()), ...both(userInfo().homedir)],
        repoDirs: both(root),
        userNames: [userInfo().username, basename(homedir())],
        projectNames: [packageName, projectId].filter(Boolean)
      },
      writeFixture: (fileName, content) => writeFileSync(join(root, "tests", "fixtures", "claude-cli", fileName), content),
      report: say
    });
    if (!outcome.ok) {
      fail(`failed (${outcome.failure.kind}): ${outcome.failure.message}`);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
const refusals = checkHostGuards({ env: process.env, repoRoot: root });
if (refusals.length > 0) {
  fail(`refused: ${refusals.join("; ")}.`);
} else if (args.length > 1 || args.some((arg) => arg !== "--record" && arg !== "--isolation-only")) {
  fail("usage: npm run smoke:reviewer-schemas [-- --isolation-only | --record]");
} else {
  await run(args.includes("--record"), args.includes("--isolation-only"));
}
