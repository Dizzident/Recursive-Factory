#!/usr/bin/env node
// Replays past finished-work reviews of one owner (Security unless told otherwise) on another model and effort, and
// compares the answers with the originals. A PERSON or the operator runs it, INSIDE the app container: it makes real
// Claude calls that cost money. Agents never run it. Bundled by scripts/build-agent-host.mjs:
//
//   docker compose exec -T app node dist/replay-owner-reviews.js --check          rebuild only, no Claude call, free
//   docker compose exec -T app node dist/replay-owner-reviews.js --batch 5        the next 5 reviews
//   docker compose exec -T app node dist/replay-owner-reviews.js --report         the comparison so far
//   docker compose exec -T app node dist/replay-owner-reviews.js --delete         remove this replay's files
//
// It reads the app's database and repository and writes neither, except ledger rows with the source "review_replay".
// See docs/PLAYBOOKS.md, "Replaying an owner's reviews on another model".
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import Database from "better-sqlite3";

/** Every flag the reviews are started with that `claude --help` lists. A CLI without one would be running something else. */
const REQUIRED_FLAGS = ["--model", "--effort", "--max-budget-usd", "--json-schema", "--allowedTools", "--disallowedTools", "--append-system-prompt", "--no-session-persistence", "--restricted", "--strict-mcp-config"];
/** On top of the app's own read-only tool list: no settings files, no MCP servers, file tools only in the worktree. */
const EXTRA_ARGS = ["--restricted", "--strict-mcp-config"];
const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

const { values } = parseArgs({
  options: {
    name: { type: "string", default: "security-opus-high" },
    project: { type: "string", default: "p-recursive-factory" },
    owner: { type: "string", default: "security-owner" },
    model: { type: "string", default: "claude-opus-5-6" },
    effort: { type: "string", default: "high" },
    limit: { type: "string", default: "50" },
    sessions: { type: "string" },
    batch: { type: "string", default: "5" },
    "ceiling-usd": { type: "string", default: "40" },
    "per-run-usd": { type: "string", default: "1.5" },
    check: { type: "boolean", default: false },
    report: { type: "boolean", default: false },
    delete: { type: "boolean", default: false }
  }
});

const print = (line) => process.stdout.write(`${line}\n`);
function stop(message) {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}
function number(name, max) {
  const value = Number(values[name]);
  if (!Number.isFinite(value) || value <= 0 || value > max) stop(`--${name} must be a number above 0 and at most ${max}.`);
  return value;
}

if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(values.name)) stop("--name may hold only small letters, digits and hyphens.");
if (!/^p-[a-z0-9-]+$/.test(values.project)) stop("--project must be a project id, such as p-recursive-factory.");
if (!/^claude-[a-z0-9.-]+$/.test(values.model)) stop("--model must be a full model id, such as claude-opus-5-6.");
if (!EFFORTS.includes(values.effort)) stop(`--effort must be one of ${EFFORTS.join(", ")}.`);
const batch = number("batch", 100);
const limits = { limit: number("limit", 200), ceilingUsd: number("ceiling-usd", 200), perRunUsd: number("per-run-usd", 5) };

const dataRoot = process.env.RF_RUNTIME_DATA_ROOT?.trim() || "/srv/recursive-factory/data";
const codeRoot = process.env.RF_SOURCE_CODE_ROOT?.trim() || "/srv/recursive-factory/code";
const liveDb = resolve(process.env.RF_DB_PATH?.trim() || join(dataRoot, "recursive-factory.sqlite"));
const stateDir = join(dataRoot, "replays", values.name);
const paths = { liveDb, liveRepo: join(codeRoot, values.project, "repo"), stateDir };
if (!existsSync(liveDb)) stop(`There is no database at ${liveDb}. Run this inside the app container.`);

// One process a replay. The lock is a SQLite write lock held until this process ends: taking it is one step, and the
// system lets go of it when the process dies, so there is no stale lock to judge. It lies beside the replay's folder,
// so deleting the folder does not delete a lock somebody else is waiting for.
mkdirSync(join(dataRoot, "replays"), { recursive: true, mode: 0o700 });
const lock = new Database(join(dataRoot, "replays", `${values.name}.lock`), { timeout: 0 });
try {
  lock.exec("BEGIN EXCLUSIVE");
} catch (error) {
  if (error?.code !== "SQLITE_BUSY") throw error;
  stop("This replay is already running.");
}
if (values.delete) {
  rmSync(stateDir, { recursive: true, force: true });
  print(`Removed ${stateDir}. Its ledger rows and an empty lock file stay.`);
  process.exit(0);
}
mkdirSync(stateDir, { recursive: true, mode: 0o700 });

// Before any app code is loaded: its database and code root are private ones from here on.
const privateCode = mkdtempSync(join(tmpdir(), "rf-replay-"));
chmodSync(privateCode, 0o711);
process.env.RF_DB_PATH = join(stateDir, "work.sqlite");
process.env.RF_SOURCE_CODE_ROOT = privateCode;
process.env.RF_LOG_ENABLE_FILE = "0";
process.env.RF_LOG_LEVEL = "error";

let child;
let asked = false;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    asked = true;
    child?.kill("SIGTERM");
  });
}

function line(result) {
  const cost = result.costUsd === undefined ? "cost unknown" : `$${result.costUsd.toFixed(3)}`;
  const what =
    result.status === "answered"
      ? `${result.verdict.decision} (after the app's checks: ${result.gate}), ${cost}, ${result.turns ?? "?"} turns, ${result.seconds} s`
      : result.status === "checked"
        ? `can be replayed, commit ${result.commitSource}, prompt ${result.promptChars} characters`
        : `${result.status.replace("_", " ")}: ${result.detail}`;
  return `${result.sessionId} ${result.runId}: ${what}`;
}

const WHY = {
  finished: "Every chosen review is done.",
  batch: "The batch is done. Run the same command for the next one.",
  ceiling: "The next review could go over the spending ceiling, so it was not started.",
  usage_limit: "Claude's usage limit was reached. Run the same command later.",
  failures: "Three reviews in a row failed, so it stopped. Read the lines above before you go on.",
  asked: "Stopped as asked. A review that was cut off counts as its whole cap."
};

let code = 0;
try {
  const { checkReplay, openReplay, readResults, replayReport, runBatch, DEFAULT_ALWAYS } = await import("@/lib/playbooks/review-replay");
  const { runClaudeOneShot } = await import("@/lib/claude/one-shot");
  const { ensureProjectUnixIdentity, withProjectEnv } = await import("@/lib/project-user-runtime");
  const always = (values.sessions ?? DEFAULT_ALWAYS.join(",")).split(",").map((id) => id.trim()).filter(Boolean);
  const frozen = openReplay({ name: values.name, projectId: values.project, ownerTemplateKey: values.owner, model: values.model, effort: values.effort, always, perRunTurns: 40, perRunMinutes: 20, ...limits }, paths);
  if (values.report) {
    print(replayReport(frozen, readResults(paths)));
  } else if (values.check) {
    const results = await checkReplay(frozen, paths, (result) => print(line(result)));
    print(`${results.filter((result) => result.status === "checked").length} of ${results.length} reviews can be replayed. Nothing was sent to Claude.`);
  } else {
    const identity = ensureProjectUnixIdentity(values.project);
    const help = spawnSync("claude", ["--help"], { encoding: "utf8", env: withProjectEnv(values.project), uid: identity.uid, gid: identity.gid, cwd: privateCode, timeout: 60_000 });
    if (help.status !== 0) throw new Error("claude --help did not run.");
    const missing = REQUIRED_FLAGS.filter((flag) => !help.stdout.includes(flag));
    if (missing.length) throw new Error(`This Claude CLI does not list ${missing.join(", ")}.`);
    const spawnImpl = (command, args, options) => (child = spawn(command, [...args, ...EXTRA_ARGS], options));
    const oneShot = (input) => runClaudeOneShot(input, { spawnImpl });
    const outcome = await runBatch({ frozen, paths, batch, oneShot, stopRequested: () => asked, onResult: (result) => print(line(result)) });
    print(`${WHY[outcome.stopped]} Spent $${outcome.spentUsd.toFixed(2)} of at most $${limits.ceilingUsd}; ${outcome.left} reviews left. Add --report for the comparison.`);
    if (outcome.stopped === "failures") code = 1;
  }
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  code = 1;
} finally {
  // Made by this process.
  rmSync(privateCode, { recursive: true, force: true });
}
// The app code keeps timers open: a script that stays alive would act as a second app process.
process.exit(code);
