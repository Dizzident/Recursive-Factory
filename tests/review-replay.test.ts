/**
 * Replaying an owner's past reviews on another model: real git, a stand-in for the app's database and a fake reviewer.
 * No Claude call is made.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { ISOLATION_ARGS } from "@/lib/claude/one-shot-isolation";
import { writeProjectClaudeOAuthToken } from "@/lib/claude/oauth-token-store";
import type { ClaudeOneShotInput, ClaudeOneShotResult } from "@/lib/claude/one-shot";
import { projectLoginKey, recordProjectLogin } from "@/lib/claude/one-shot-login";
import { getDb, resolveDatabasePath } from "@/lib/db/connection";
import { installOwnerTemplatesForProject, listPlaybooks, readMetadataValue } from "@/lib/mock-db";
import { bookLedger, checkReplay, freezeReplay, openReplay, pendingReviews, preparePrivateClone, readResults, replayReport, runBatch, spentUsd } from "@/lib/playbooks/review-replay";
import type { ReplayOptions, ReplayPaths } from "@/lib/playbooks/review-replay";
import { ensureProjectUnixIdentity } from "@/lib/project-user-runtime";
import type { Playbook, PlaybookRun } from "@/lib/types";
import { workflowTemplate } from "@/lib/workflows/templates";
import { buildAgentHostBundle } from "./agent-host-build";
import { PROJECT } from "./autonomy-helpers";
import { makePassableTempDir, makeTempDir } from "./temp";

const AS_ROOT = process.getuid?.() === 0;
const MODEL = "claude-opus-5-6";
const T0 = Date.parse("2026-12-20T10:00:00.000Z");
const minute = (n: number) => new Date(T0 + n * 60_000).toISOString();

let codeRoot: string;
let liveRepo: string;
let paths: ReplayPaths;
let security: Playbook;

function handOver(folder: string) {
  if (!AS_ROOT) return;
  const { uid, gid } = ensureProjectUnixIdentity(PROJECT);
  execFileSync("chown", ["-R", "-h", `${uid}:${gid}`, folder]);
}

function git(at: string | undefined, ...args: string[]) {
  const identity = AS_ROOT ? ensureProjectUnixIdentity(PROJECT) : undefined;
  const dates = at ? { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at } : {};
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.invalid", ...args], {
    cwd: liveRepo,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...dates, ...(identity ? { HOME: identity.homeDir } : {}) },
    ...(identity ? { uid: identity.uid, gid: identity.gid } : {})
  }).trim();
}

function commit(at: string, files: Record<string, string>, message = "work") {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(liveRepo, file)), { recursive: true });
    writeFileSync(join(liveRepo, file), content);
  }
  handOver(liveRepo);
  git(undefined, "add", "-A");
  git(at, "commit", "-qm", message);
  return git(undefined, "rev-parse", "HEAD");
}

type Row = { type: string; id: string; value: Record<string, unknown> };

function liveRows(rows: Row[]) {
  const db = new Database(paths.liveDb);
  db.exec("CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS records (type TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (type, id))");
  for (const row of rows) db.prepare("INSERT OR REPLACE INTO records VALUES (?, ?, ?, ?, ?)").run(row.type, row.id, JSON.stringify(row.value), minute(0), minute(0));
  db.close();
}

const liveContent = () => {
  const db = new Database(paths.liveDb, { readonly: true });
  const rows = db.prepare("SELECT type, id, json FROM records ORDER BY type, id").all() as Array<{ type: string; id: string; json: string }>;
  db.close();
  return { ledger: rows.filter((row) => row.type === "claude_usage").map((row) => JSON.parse(row.json)), rest: rows.filter((row) => row.type !== "claude_usage") };
};
const liveRefs = () => [git(undefined, "for-each-ref"), git(undefined, "status", "--porcelain"), git(undefined, "worktree", "list")].join("\n");

const steps = () => workflowTemplate("change-delivery")!.steps;

function reviewRun(id: string, sessionId: string, at: number, verdict: Record<string, unknown>, extra: Partial<PlaybookRun> = {}): Row {
  return {
    type: "playbook_run",
    id,
    value: { id, playbookId: security.id, projectId: PROJECT, trigger: "event", status: "completed", createdAt: minute(at), updatedAt: minute(at + 1), startedAt: minute(at), finishedAt: minute(at + 1), costUsd: 0.01, turnsUsed: 5, owner: { kind: "review", sessionId, files: ["Dockerfile"], verdict }, ...extra }
  };
}

function message(runId: string, seq: number, stepId: string, at: number, summary: string, extra: Record<string, unknown> = {}): Row {
  const id = `wm-${runId}-${seq}`;
  return { type: "workflow_message", id, value: { id, runId, projectId: PROJECT, seq, stepId, role: stepId === "develop" ? "developer (s)" : stepId, kind: "step", verdict: "pass", summary, createdAt: minute(at), ...extra } };
}

/** One session with one finished-work review by Security at minute `at`. */
function reviewedSession(id: string, at: number, options: { decision?: string; docker?: string } = {}) {
  git(undefined, "checkout", "-q", "-b", `rf/session-${id}`, "rf/integration");
  const work = commit(minute(at - 5), { Dockerfile: options.docker ?? `FROM a\nRUN echo ${id}\n` });
  const verdict = options.decision === "request_changes" ? { decision: "request_changes", summary: "No.", reasons: [`Old request about ${id}.`] } : { decision: "approve", summary: `Old approval of ${id}.` };
  liveRows([
    { type: "session", id, value: { id, projectId: PROJECT, status: "completed", initialPrompt: `Task of ${id}`, worktreePath: "/live/worktree", createdAt: minute(0), updatedAt: minute(at + 20), agentTurn: { state: "idle", lastText: "LATER TEXT", updatedAt: minute(at + 20) } } },
    { type: "workflow_run", id: `wr-${id}`, value: { id: `wr-${id}`, projectId: PROJECT, steps: steps(), states: {}, subject: { sessionId: id }, status: "completed", createdAt: minute(1), updatedAt: minute(at + 20) } },
    message(`wr-${id}`, 1, "develop", at - 1, `Developer note of ${id}`),
    message(`wr-${id}`, 2, "security_review", at + 1, "review", { verdict: options.decision === "request_changes" ? "request_changes" : "pass" }),
    message(`wr-${id}`, 3, "develop", at + 10, "WRITTEN AFTER THE REVIEW"),
    reviewRun(`pr-${id}`, id, at, verdict)
  ]);
  return work;
}

const options = (extra: Partial<ReplayOptions> = {}): ReplayOptions => ({
  name: "test", projectId: PROJECT, ownerTemplateKey: "security-owner", model: MODEL, effort: "high", limit: 50, always: [], ceilingUsd: 100, perRunUsd: 1.5, perRunTurns: 40, perRunMinutes: 20, ...extra
});

const APPROVE = { decision: "approve", summary: "New approval.", unnamedLoosenings: [] };
function reviewer(answer: Partial<ClaudeOneShotResult> | ((input: ClaudeOneShotInput) => Partial<ClaudeOneShotResult>) = {}) {
  const seen: Array<ClaudeOneShotInput & { file: string }> = [];
  const oneShot = async (input: ClaudeOneShotInput) => {
    seen.push({ ...input, file: readFileSync(join(input.cwd!, "Dockerfile"), "utf8") });
    const given = typeof answer === "function" ? answer(input) : answer;
    const result = { ok: true, text: JSON.stringify(APPROVE), costUsd: 0.4, numTurns: 7, ...given } as ClaudeOneShotResult;
    // As runClaudeOneShot books it.
    const id = `usage-${seen.length}-${Math.random()}`;
    if (result.costUsd) getDb().prepare("INSERT INTO records VALUES ('claude_usage', ?, ?, ?, ?)").run(id, JSON.stringify({ id, projectId: input.projectId, source: input.usageSource, refId: input.usageRefId, model: input.model, costUsd: result.costUsd, createdAt: minute(0) }), minute(0), minute(0));
    return result;
  };
  return { seen, oneShot };
}

const run = (fake = reviewer(), batch = 50, opts = options()) => runBatch({ frozen: openReplay(opts, paths), paths, batch, oneShot: fake.oneShot });

beforeEach(() => {
  codeRoot = makePassableTempDir("rf-replay-code-");
  const live = makePassableTempDir("rf-replay-live-");
  liveRepo = join(live, "repo");
  mkdirSync(liveRepo);
  handOver(liveRepo);
  paths = { liveDb: join(makeTempDir("rf-replay-db-"), "live.sqlite"), liveRepo, stateDir: join(makeTempDir("rf-replay-state-"), "test") };
  vi.stubEnv("RF_SOURCE_CODE_ROOT", codeRoot);
  installOwnerTemplatesForProject(PROJECT, { enableSchedules: false });
  security = { ...listPlaybooks({ projectIds: [PROJECT] }).find((playbook) => playbook.templateKey === "security-owner")!, model: "haiku", effort: undefined, budget: { maxBudgetUsd: 0.5, maxTurns: 20, timeoutMinutes: 10 } };
  git(undefined, "init", "-q", "-b", "rf/integration", ".");
  commit(minute(1), { Dockerfile: "FROM a\n", "docs/security/policy.md": "# Policy\nOld rule.\n" }, "base");
  liveRows([
    { type: "playbook", id: security.id, value: security as unknown as Record<string, unknown> },
    { type: "agent", id: "a-1", value: { id: "a-1", name: "Developer", isActive: true, createdAt: minute(0), updatedAt: minute(0) } },
    { type: "project", id: PROJECT, value: { id: PROJECT, name: "Factory", createdAt: minute(0), updatedAt: minute(0) } }
  ]);
});

afterEach(() => vi.unstubAllEnvs());

describe("what is replayed", () => {
  it("shows the reviewer the reviewed commit, the thread up to then and the tested model, not what came later", async () => {
    reviewedSession("s-9001", 60);
    // The branch and the integration branch move on after the review.
    commit(minute(90), { Dockerfile: "FROM later\n" }, "after the review");
    git(undefined, "checkout", "-q", "rf/integration");
    commit(minute(95), { "docs/security/policy.md": "# Policy\nNEW RULE.\n" }, "later policy");
    const fake = reviewer();
    const outcome = await run(fake);
    expect(outcome).toMatchObject({ stopped: "finished", left: 0 });
    expect(outcome.ran[0]).toMatchObject({ status: "answered", commitSource: "inferred", gate: "approve", costUsd: 0.4, turns: 7 });
    const [input] = fake.seen;
    expect(input).toMatchObject({ model: MODEL, effort: "high", maxBudgetUsd: 1.5, maxTurns: 40, timeoutMs: 20 * 60_000, usageSource: "review_replay", usageRefId: "replay:test:pr-s-9001", noSessionPersistence: true });
    expect(input.file).toContain("echo s-9001");
    expect(input.cwd!.startsWith(codeRoot)).toBe(true);
    expect(input.prompt).toContain("+RUN echo s-9001");
    expect(input.prompt).toContain("Developer note of s-9001");
    expect(input.prompt).toContain("Old rule.");
    for (const later of ["WRITTEN AFTER THE REVIEW", "LATER TEXT", "FROM later", "NEW RULE"]) expect(input.prompt).not.toContain(later);
  });

  it("uses the recorded commit when there is one, and says so", async () => {
    const work = reviewedSession("s-9001", 60);
    const from = git(undefined, "rev-parse", "rf/integration");
    commit(minute(59), { Dockerfile: "FROM a\nRUN echo not-this\n" }, "same minute");
    liveRows([{ type: "workflow_run", id: "wr-s-9001", value: { id: "wr-s-9001", projectId: PROJECT, steps: steps(), states: { security_review: { status: "done", data: { runIds: ["pr-s-9001"], startSeq: 2, judged: { commit: work, tree: "x", from } } } }, subject: { sessionId: "s-9001" }, createdAt: minute(1), updatedAt: minute(70) } }]);
    const fake = reviewer();
    expect((await run(fake)).ran[0]).toMatchObject({ commit: work, commitSource: "recorded" });
    expect(fake.seen[0].file).toContain("echo s-9001");
  });

  it("leaves out reviews of a merge, and takes every round of the named sessions first", () => {
    for (const [index, id] of ["s-9001", "s-9002", "s-9003"].entries()) {
      git(undefined, "checkout", "-q", "rf/integration");
      reviewedSession(id, 60 + index * 30);
    }
    liveRows([reviewRun("pr-merge", "s-9003", 200, APPROVE), reviewRun("pr-early", "s-9001", 40, APPROVE), message("wr-s-9001", 9, "security_review", 41, "review")]);
    const ids = (opts: Partial<ReplayOptions>) => freezeReplay(options(opts), paths).reviews.map((review) => review.run.id);
    expect(ids({})).toEqual(["pr-s-9003", "pr-s-9002", "pr-s-9001", "pr-early"]);
    expect(ids({ always: ["s-9001", "s-9002"], limit: 3 })).toEqual(["pr-s-9001", "pr-s-9002", "pr-early"]);
  });

  it("does not replay a change it cannot rebuild, and starts no reviewer for it", async () => {
    reviewedSession("s-9001", 60);
    liveRows([reviewRun("pr-s-9001", "s-9001", 60, APPROVE, { owner: { kind: "review", sessionId: "s-9001", files: ["Dockerfile", "lib/auth.ts"], verdict: { decision: "approve", summary: "x" } } })]);
    const fake = reviewer();
    const outcome = await run(fake);
    expect(outcome.ran[0]).toMatchObject({ status: "not_rebuilt", detail: expect.stringContaining("other files") });
    expect(fake.seen).toHaveLength(0);
    expect(outcome.spentUsd).toBe(0);
  });

  it("does not replay a commit with files that steer the reviewer's own CLI", async () => {
    git(undefined, "checkout", "-q", "rf/integration");
    commit(minute(2), { ".claude/settings.json": "{}" }, "settings");
    reviewedSession("s-9001", 60);
    const fake = reviewer();
    expect((await run(fake)).ran[0]).toMatchObject({ status: "not_rebuilt", detail: expect.stringContaining("steer") });
    expect(fake.seen).toHaveLength(0);
  });

  it("shows what a review of the merge had asked for, rebuilt from the verdicts", async () => {
    reviewedSession("s-9001", 60);
    liveRows([reviewRun("pr-merge", "s-9001", 40, { decision: "request_changes", summary: "No.", reasons: ["Keep the merge check."] })]);
    const fake = reviewer();
    const outcome = await run(fake);
    expect(fake.seen[0].prompt).toContain("Keep the merge check.");
    expect(outcome.ran[0].notes).toHaveLength(1);
  });
});

describe("what it leaves alone", () => {
  it("changes nothing in the app's database but the ledger, and nothing in the repository", async () => {
    reviewedSession("s-9001", 60);
    const before = { rest: liveContent().rest, refs: liveRefs() };
    // A verdict that would create a chat message and a proposal in the app.
    const verdict = { decision: "request_changes", summary: "No.", reasons: ["Fix it."], ownersChat: "Look at this.", instructionProposal: { rule: "Always check it.", when: "always", why: "It recurs." } };
    await run(reviewer({ text: JSON.stringify(verdict) } as Partial<ClaudeOneShotResult>));
    expect({ rest: liveContent().rest, refs: liveRefs() }).toEqual(before);
    expect(liveContent().ledger).toEqual([expect.objectContaining({ source: "review_replay", refId: "replay:test:pr-s-9001", costUsd: 0.4, model: MODEL, projectId: PROJECT })]);
    expect(bookLedger(paths)).toBe(0);
    expect(liveContent().ledger).toHaveLength(1);
  });

  it("gives the reviewer a clone without a remote and removes the reviewed folder", async () => {
    reviewedSession("s-9001", 60);
    let remotes = "not read";
    const fake = reviewer((input) => {
      remotes = execFileSync("git", ["-c", "safe.directory=*", "remote"], { cwd: input.cwd, encoding: "utf8" });
      return {};
    });
    await run(fake);
    expect(remotes).toBe("");
    expect(readdirSync(join(codeRoot, PROJECT, "worktrees"))).toEqual([]);
  });

  it("refuses to work on the app's own database or code", async () => {
    reviewedSession("s-9001", 60);
    expect(() => openReplay(options(), { ...paths, liveDb: resolveDatabasePath() })).toThrow("app's own database");
    vi.stubEnv("RF_SOURCE_CODE_ROOT", dirname(liveRepo));
    await expect(preparePrivateClone(PROJECT, { ...paths, liveRepo: join(dirname(liveRepo), PROJECT, "repo") })).rejects.toThrow("app's own");
  });

  it("starts no reviewer when only the rebuild is checked", async () => {
    reviewedSession("s-9001", 60);
    const [result] = await checkReplay(openReplay(options(), paths), paths);
    expect(result).toMatchObject({ status: "checked" });
    expect(result.promptChars).toBeGreaterThan(1000);
    expect(liveContent().ledger).toHaveLength(0);
    expect(readResults(paths)).toEqual([]);
  });
});

describe("stopping and going on", () => {
  beforeEach(() => {
    for (const [index, id] of ["s-9001", "s-9002", "s-9003"].entries()) {
      git(undefined, "checkout", "-q", "rf/integration");
      reviewedSession(id, 60 + index * 30, { decision: index === 0 ? "request_changes" : "approve" });
    }
  });

  it("does one batch at a time, each review once, on the selection it started with", async () => {
    expect(await run(reviewer(), 2)).toMatchObject({ stopped: "batch", left: 1 });
    git(undefined, "checkout", "-q", "rf/integration");
    reviewedSession("s-9004", 300);
    const fake = reviewer();
    expect(await run(fake, 2)).toMatchObject({ stopped: "finished", left: 0 });
    expect(fake.seen.map((input) => input.usageRefId)).toEqual(["replay:test:pr-s-9001"]);
  });

  it("starts nothing that could go over the ceiling, over all batches", async () => {
    const opts = options({ ceilingUsd: 2.2 });
    expect(await run(reviewer({ costUsd: 0.9 }), 1, opts)).toMatchObject({ stopped: "batch" });
    const fake = reviewer();
    expect(await run(fake, 5, opts)).toMatchObject({ stopped: "ceiling", left: 2, spentUsd: 0.9 });
    expect(fake.seen).toHaveLength(0);
  });

  it("counts an unknown cost and a review that was cut off as a whole cap", async () => {
    const outcome = await run(reviewer({ ok: false, code: "timeout", reason: "Claude did not respond.", costUsd: undefined } as Partial<ClaudeOneShotResult>), 1);
    expect(outcome).toMatchObject({ spentUsd: 1.5 });
    expect(spentUsd([{ kind: "start", runId: "a", at: "" }, { kind: "start", runId: "b", at: "" }], 1.5)).toBe(3);
  });

  it("stops at a usage limit and tries that review again", async () => {
    const outcome = await run(reviewer({ ok: false, code: "claude_error", reason: "Claude usage limit reached", costUsd: 0 } as Partial<ClaudeOneShotResult>));
    expect(outcome).toMatchObject({ stopped: "usage_limit", left: 3 });
  });

  it("stops after three failures in a row", async () => {
    git(undefined, "checkout", "-q", "rf/integration");
    reviewedSession("s-9004", 300);
    const fake = reviewer({ text: "not a verdict" } as Partial<ClaudeOneShotResult>);
    const outcome = await run(fake);
    expect(outcome).toMatchObject({ stopped: "failures", left: 1 });
    expect(outcome.ran.map((result) => result.status)).toEqual(["malformed", "malformed", "malformed"]);
  });

  it("stops when asked and refuses to go on with another model under the same name", async () => {
    const outcome = await runBatch({ frozen: openReplay(options(), paths), paths, batch: 5, oneShot: reviewer().oneShot, stopRequested: () => true });
    expect(outcome).toMatchObject({ stopped: "asked", left: 3 });
    expect(() => openReplay(options({ model: "claude-sonnet-5-6" }), paths)).toThrow("Use another name");
  });

  it("compares verdicts, malformed answers, cost and time, and gives both texts where they differ", async () => {
    const opts = options({ always: ["s-9001", "s-9999"] });
    await run(reviewer((input) => (input.usageRefId!.endsWith("s-9002") ? ({ text: "broken" } as Partial<ClaudeOneShotResult>) : { costUsd: 0.7, numTurns: 30 })), 5, opts);
    const report = replayReport(openReplay(opts, paths), readResults(paths));
    expect(report).toContain("Verdicts: 1 of 2 the same. Malformed answers: 1.");
    expect(report).toContain(`${2} over $${security.budget.maxBudgetUsd}, 2 over ${security.budget.maxTurns} turns`);
    expect(report).toContain("BEFORE: request_changes");
    expect(report).toContain("Old request about s-9001.");
    expect(report).toContain("New approval.");
    expect(report).toContain("s-9999: no finished-work review of it was found.");
    expect(report).toContain("NOW: malformed");
    expect(report).not.toContain("Old approval of s-9003.");
    expect(pendingReviews(openReplay(opts, paths), readResults(paths))).toEqual([]);
  });
});

describe("the bundled script", () => {
  let bundle: ReturnType<typeof buildAgentHostBundle>;
  beforeAll(() => {
    bundle = buildAgentHostBundle();
  });
  afterAll(() => bundle.remove());

  /** A `claude` that records its arguments and answers like the CLI. */
  function fakeClaude(help: string) {
    const bin = makePassableTempDir("rf-replay-bin-");
    const log = join(bin, "calls.jsonl");
    writeFileSync(log, "");
    chmodSync(log, 0o666);
    writeFileSync(
      join(bin, "claude"),
      `#!${process.execPath}\nconst fs = require("fs"); const args = process.argv.slice(2);\nif (args[0] === "--help") { console.log(${JSON.stringify(help)}); process.exit(0); }\nif (args[0] === "auth") { console.log(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" })); process.exit(0); }\nfs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");\nconsole.log(JSON.stringify({ type: "result", subtype: "success", structured_output: ${JSON.stringify(APPROVE)}, total_cost_usd: 0.25, num_turns: 3 }));\n`
    );
    chmodSync(join(bin, "claude"), 0o755);
    return { bin, calls: () => readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]) };
  }

  const HELP = "--model --effort --max-budget-usd --json-schema --allowedTools --disallowedTools --append-system-prompt --no-session-persistence --tools --restricted --strict-mcp-config --safe-mode --setting-sources --disable-slash-commands --settings"
    .split(" ")
    .map((flag) => `  ${flag} <x>`)
    .join("\n");

  const start = (claude: { bin: string }, ...args: string[]) => startWith(claude, {}, ...args);
  function startWith(claude: { bin: string }, extra: Record<string, string>, ...args: string[]) {
    const data = dirname(paths.liveDb);
    const code = dirname(dirname(liveRepo));
    const temp = makePassableTempDir("rf-replay-tmp-");
    const result = spawnSync(process.execPath, [join(bundle.dir, "dist", "replay-owner-reviews.js"), "--project", PROJECT, "--sessions", "s-9001", ...args], {
      encoding: "utf8",
      env: { PATH: `${claude.bin}:${process.env.PATH}`, NODE_ENV: "production", CLAUDE_CODE_OAUTH_TOKEN: "test-login", TMPDIR: temp, RF_DB_PATH: paths.liveDb, RF_RUNTIME_DATA_ROOT: data, RF_SOURCE_CODE_ROOT: code, RF_USER_HOME_ROOT: makePassableTempDir("rf-replay-home-"), ...extra }
    });
    return { ...result, leftovers: readdirSync(temp) };
  }

  beforeEach(() => {
    // The script finds the repository at <code root>/<project>/repo.
    const live = makePassableTempDir("rf-replay-live2-");
    liveRepo = join(live, PROJECT, "repo");
    mkdirSync(liveRepo, { recursive: true });
    handOver(join(live, PROJECT));
    git(undefined, "init", "-q", "-b", "rf/integration", ".");
    commit(minute(1), { Dockerfile: "FROM a\n" }, "base");
    reviewedSession("s-9001", 60);
  });

  it("starts the CLI on the tested model with read-only tools, books the cost and cleans up", () => {
    const claude = fakeClaude(HELP);
    const before = liveContent().rest;
    const result = start(claude, "--batch", "1");
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain("s-9001 pr-s-9001: approve");
    const [args] = claude.calls();
    const after = (flag: string) => args[args.indexOf(flag) + 1];
    expect(after("--model")).toBe(MODEL);
    expect(after("--effort")).toBe("high");
    expect(after("--max-budget-usd")).toBe("1.5");
    expect(after("--allowedTools")).toBe("Read,Grep,Glob");
    for (const tool of ["Bash", "Edit", "Write"]) expect(after("--disallowedTools").split(",")).toContain(tool);
    expect(args).toEqual(expect.arrayContaining([...ISOLATION_ARGS, "--no-session-persistence"]));
    expect(args).not.toContain("--fallback-model");
    expect(liveContent().rest).toEqual(before);
    expect(liveContent().ledger).toEqual([expect.objectContaining({ source: "review_replay", costUsd: 0.25 })]);
    expect(result.leftovers).toEqual([]);
    expect(start(claude, "--report").stdout).toContain("Verdicts: 1 of 1 the same.");
    expect(claude.calls()).toHaveLength(1);
  }, 60_000);

  it("uses the project's stored login only as far as the app does: with the app's record of saving it", () => {
    const claude = fakeClaude(HELP);
    const homes = makePassableTempDir("rf-replay-login-");
    const token = `sk-ant-oat01-${"m".repeat(30)}`;
    vi.stubEnv("RF_USER_HOME_ROOT", homes);
    writeProjectClaudeOAuthToken({ ...ensureProjectUnixIdentity(PROJECT), token });
    const env = { CLAUDE_CODE_OAUTH_TOKEN: "", RF_USER_HOME_ROOT: homes, APP_ENCRYPTION_KEY: "made-up" };
    expect(startWith(claude, env).stdout).toContain("was saved before the app kept a record of the logins it saves");
    expect(claude.calls()).toEqual([]);
    vi.stubEnv("APP_ENCRYPTION_KEY", "made-up");
    recordProjectLogin(PROJECT, token);
    const record = readMetadataValue(projectLoginKey(PROJECT))!;
    const live = new Database(paths.liveDb);
    live.prepare("INSERT INTO metadata (key, value) VALUES (?, ?)").run(projectLoginKey(PROJECT), record);
    live.close();
    startWith(claude, env, "--delete");
    expect(startWith(claude, env).stdout).toContain("s-9001 pr-s-9001: approve");
  }, 60_000);

  it("runs once at a time: the lock is taken in one step and goes with its process", () => {
    const claude = fakeClaude(HELP);
    const replays = join(dirname(paths.liveDb), "replays");
    mkdirSync(replays, { recursive: true });
    const holder = new Database(join(replays, "security-opus-high.lock"));
    holder.exec("BEGIN EXCLUSIVE");
    for (const option of ["--check", "--delete", "--report"]) {
      const second = start(claude, option);
      expect([second.status, second.stderr], option).toEqual([1, "This replay is already running.\n"]);
      expect(second.leftovers).toEqual([]);
    }
    expect(existsSync(join(replays, "security-opus-high"))).toBe(false);
    // Closed without a commit, as when the process dies: nothing stale is left.
    holder.close();
    expect(start(claude, "--check")).toMatchObject({ status: 0, stderr: "" });
    expect(start(claude, "--delete")).toMatchObject({ status: 0 });
    expect(existsSync(join(replays, "security-opus-high"))).toBe(false);
  }, 60_000);

  it("starts no review when the CLI does not list a flag it needs", () => {
    const claude = fakeClaude(HELP.replace("--restricted <x>", "--other  like --restricted"));
    const result = start(claude);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("does not list --restricted");
    expect(claude.calls()).toEqual([]);
  }, 60_000);
});
