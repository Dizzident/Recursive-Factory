/**
 * The app's move of main (lib/auto-update/main-move.ts) with the real parts it depends on: sessions merged through the
 * app's real merge path, with the real records commit the app writes on top of each merge (lib/records/write.ts), the
 * real door to main (lib/must-ask/main-door.ts) and the real git side of the move (`inspectMainMove`,
 * `fastForwardMain`) against a local bare repository that stands in for GitHub. Stand-ins: the GitHub connection
 * (a token for the mirror, no network), GitHub's CI results, and the push of rf/integration, which is a plain git push
 * to that repository. Then the host updater's door (`dist/host-update-door.js`) over the same range.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/mock-db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mock-db")>();
  return {
    ...actual,
    autopilotActorUserId: () => "u-admin",
    getGithubAuthorization: (_userId: string, githubOrg: string) => ({ userId: "u-admin", githubOrg, accessToken: "tok-main-move-real-4711", scopes: [] })
  };
});

import { answerDecision, requestDecision } from "@/lib/autonomy/decisions";
import { getDb } from "@/lib/db/connection";
import { applyPolicyChange } from "@/lib/autonomy/policy-store";
import type { CheckoutRunner } from "@/lib/autonomy/finished-work";
import { MAIN_MOVE_INTERVAL_MS, moveMainIfReady, UNASKED_WAIT } from "@/lib/auto-update/main-move";
import type { MainMoveDeps } from "@/lib/auto-update/main-move";
import { setGitRemoteUrlForTests } from "@/lib/git-network";
import { MAX_STEPS, mayGoToMain, raiseMainDoorQuestions } from "@/lib/must-ask/main-door";
import { enqueueIntegration, integrationWorktreePath, recordsGit, runIntegration } from "@/lib/integration";
import {
  createSession,
  getParentRepositoryByProjectId,
  getSessionById,
  getSystemSettings,
  listAppLogEntries,
  listAttentionItems,
  patchSession,
  setProjectMaxParallelSessions,
  setSessionPlan,
  transitionSessionStatus
} from "@/lib/mock-db";
import { ensureProjectUnixIdentity, writeDefaultGitIdentity } from "@/lib/project-user-runtime";
import { APP_LOG, FROZEN_CHANGE_LOG } from "@/lib/records/app-written";
import { LOG_PRELUDE, startRecords } from "@/lib/records/write";
import { buildAgentHostBundle } from "./agent-host-build";
import { PROJECT, clearBusyProject } from "./autonomy-helpers";
import { makePassableTempDir } from "./temp";

const NOW = Date.parse("2026-12-28T10:00:00Z");
const shared = () => join(getSystemSettings().sourceCodeRoot, PROJECT, "repo");
const defaultBranch = () => getParentRepositoryByProjectId(PROJECT)!.defaultBranch;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.invalid", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();

let root: string;
const github = () => join(root, "github.git");
const githubMain = () => git(github(), "rev-parse", `refs/heads/${defaultBranch()}`);
const integrationTip = () => git(shared(), "rev-parse", "refs/heads/rf/integration");
/** Commits GitHub's CI passed on (push runs on rf/integration); nothing else passed. */
let ciPassed: Set<string>;
/** Commits GitHub's CI failed on. */
let ciFailed: Set<string>;
let bundle: ReturnType<typeof buildAgentHostBundle>;

/** A shared checkout whose default branch is on GitHub; "records": the project keeps the app's log, "none": no log at all. */
function setupRepo(layout: "records" | "none", extra: Record<string, string> = {}) {
  const repo = shared();
  mkdirSync(repo, { recursive: true });
  writeDefaultGitIdentity(ensureProjectUnixIdentity(PROJECT));
  git(repo, "init", "-q", "-b", defaultBranch(), repo);
  const files: Record<string, string> = { "shared.txt": "line 1\n", "package.json": JSON.stringify({ scripts: { typecheck: "x", test: "y" } }), ...extra };
  if (layout === "records") {
    files[FROZEN_CHANGE_LOG] = "# Security change log\n\n- 2026-12-01, s-1: an older line; kept.\n";
    files[APP_LOG] = LOG_PRELUDE;
  }
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), content);
  }
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "update-ref", `refs/remotes/origin/${defaultBranch()}`, "HEAD");
  git(root, "init", "--bare", "-q", "-b", defaultBranch(), github());
  git(repo, "push", "-q", github(), `HEAD:refs/heads/${defaultBranch()}`);
  return repo;
}

/** A session branch from rf/integration (or the default branch) with one commit, accepted and queued for the merge. */
function acceptedWork(name: string, file: string, content = `${name}\n`) {
  const repo = shared();
  const start = git(repo, "branch", "--list", "rf/integration") ? "rf/integration" : defaultBranch();
  const dir = makePassableTempDir("rf-main-move-wt-");
  rmSync(dir, { recursive: true, force: true });
  git(repo, "worktree", "add", "-q", "-b", name, dir, start);
  mkdirSync(dirname(join(dir, file)), { recursive: true });
  writeFileSync(join(dir, file), content);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", `work on ${name}`);
  git(repo, "worktree", "remove", "--force", dir);
  const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: `Work on ${name}` });
  setSessionPlan(session.id, "Steps:\n1. Do it");
  patchSession(session.id, { branchName: name });
  transitionSessionStatus(session.id, "completed");
  enqueueIntegration(session.id);
  return session.id;
}

const runner: CheckoutRunner = async () => ({ status: 0, stdout: "", stderr: "", timedOut: false });
/** The app's push of rf/integration, as a plain push of exactly the checked commit to the stand-in for GitHub. */
const push = ((input: { expectedCommit?: string }) => {
  git(shared(), "push", "-q", "-f", github(), `${input.expectedCommit}:refs/heads/rf/integration`);
  return { ok: true as const, value: { pushed: true as const, branch: "rf/integration", commits: 1 } };
}) as never;
const merge = async () => runIntegration(PROJECT, { mode: "real", hasScript: () => true, runner, push, startAgent: (async () => ({ ok: true, runtimeSessionId: "rs", alreadyRunning: false })) as never });
const publish = () => git(shared(), "push", "-q", "-f", github(), "refs/heads/rf/integration:refs/heads/rf/integration");

function ciRun(commit: string, conclusion = "success") {
  const parent = getParentRepositoryByProjectId(PROJECT)!;
  return { id: 1, workflowId: 1, name: "CI", status: "completed", conclusion, branch: "rf/integration", headSha: commit, headRepository: `${parent.githubOrg}/${parent.githubRepoName}`, event: "push", createdAt: "", url: "", attempt: 1, path: ".github/workflows/ci.yml" };
}
const deps = (hours = 0): MainMoveDeps => ({
  now: () => NOW + hours * MAIN_MOVE_INTERVAL_MS,
  mode: "real",
  // By commit, or the branch's newest runs in one list, as GitHub answers both.
  runs: (async ({ headSha }: { headSha?: string }) => ({ ok: true, runs: headSha ? (ciPassed.has(headSha) ? [ciRun(headSha)] : ciFailed.has(headSha) ? [ciRun(headSha, "failure")] : []) : [...[...ciPassed].map((commit) => ciRun(commit)), ...[...ciFailed].map((commit) => ciRun(commit, "failure"))] })) as never
});

/** The host updater's question, with the real bundled script outside test mode, as in the container. */
function updaterDoor(deployed: string, candidate: string) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && (key.startsWith("RF_") || ["PATH", "HOME", "TMPDIR", "TZ"].includes(key))) env[key] = value;
  env.RF_DB_PATH = process.env.RF_TEST_DB_PATH!;
  return spawnSync(process.execPath, [bundle.hostUpdateDoor, PROJECT, deployed, candidate], { encoding: "utf8", env: env as unknown as NodeJS.ProcessEnv, timeout: 90_000 });
}

/** The commit the app wrote for its own records on top of `merged`, and that it is one. */
function recordsCommitOn(merged: string): string {
  const tip = integrationTip();
  expect(git(shared(), "rev-parse", `${tip}^`)).toBe(merged);
  expect(git(shared(), "diff", "--name-only", merged, tip)).toBe(APP_LOG);
  expect(listAppLogEntries(PROJECT).some((entry) => entry.recordCommit === tip && entry.status === "written")).toBe(true);
  return tip;
}

// As root (CI) the app runs git as the project's user and the mirror as the git user; this file's own git runs as the
// test's user, so it runs only as an ordinary user, as the git side of tests/main-move.test.ts does.
describe.skipIf(process.getuid?.() === 0)("the app's move of main, with the real merge path, records, door and git", () => {
  beforeAll(() => {
    bundle = buildAgentHostBundle();
  }, 180_000);
  afterAll(() => bundle?.remove());

  beforeEach(() => {
    root = makePassableTempDir("rf-main-move-real-");
    vi.stubEnv("RF_SOURCE_CODE_ROOT", join(root, "code"));
    vi.stubEnv("RF_GIT_MIRROR_ROOT", join(root, "mirrors"));
    vi.stubEnv("RF_STRICT_PROJECT_USERS", "0");
    expect(getSystemSettings().sourceCodeRoot).toBe(join(root, "code"));
    setGitRemoteUrlForTests(() => github());
    clearBusyProject();
    setProjectMaxParallelSessions(PROJECT, 2);
    applyPolicyChange(PROJECT, { preset: "autonomous", overrides: {} }, "u-admin");
    ciPassed = new Set();
    ciFailed = new Set();
  });
  afterEach(() => {
    setGitRemoteUrlForTests(undefined);
    vi.unstubAllEnvs();
  });

  it("moves main to each merge's records commit, where CI ran, the second time from main at the first records commit", async () => {
    const base = (setupRepo("records"), githubMain());
    const a = acceptedWork("rf/session-a", "a.txt");
    expect(await merge()).toEqual([{ sessionId: a, result: "merged" }]);
    const first = recordsCommitOn(getSessionById(a)!.integrationState!.mergedCommit!);
    expect(git(github(), "rev-parse", "refs/heads/rf/integration")).toBe(first);
    // GitHub's CI runs on the tip the app pushed: the records commit, not the merge below it.
    ciPassed.add(first);
    expect(await moveMainIfReady(PROJECT, deps())).toEqual({ state: "moved", from: base, to: first });
    expect(githubMain()).toBe(first);

    const b = acceptedWork("rf/session-b", "b.txt");
    expect(await merge()).toEqual([{ sessionId: b, result: "merged" }]);
    const second = recordsCommitOn(getSessionById(b)!.integrationState!.mergedCommit!);
    ciPassed.add(second);
    expect(await moveMainIfReady(PROJECT, deps(1))).toEqual({ state: "moved", from: first, to: second });
    expect(githubMain()).toBe(second);
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter((item) => item.key?.startsWith("main-move/"))).toEqual([]);

    // The host updater's door over the whole range from what would run before to the new main: the app's own steps.
    const answer = updaterDoor(base, second);
    expect(answer).toMatchObject({ status: 0, stdout: `DOOR-ALLOWED ${second}\n` });
  }, 240_000);

  it("lists every step, also more than 500, and moves main to the newest one whose tests passed, the whole way at once", async () => {
    const base = (setupRepo("records"), githubMain());
    const repo = shared();
    const tree = git(repo, "rev-parse", `${base}^{tree}`);
    const line: string[] = [];
    let at = base;
    // More than 500 steps, each one the app made (recorded as a session's merge); the tests passed on two of them only.
    for (let index = 0; index < 2 * MAX_STEPS + 105; index += 1) {
      at = git(repo, "commit-tree", tree, "-p", at, "-m", `step ${index}`);
      line.push(at);
      const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: `Step ${index}` });
      patchSession(session.id, { integrationState: { status: "merged", attempts: 0, queuedAt: "", updatedAt: "", mergedCommit: at, mergeMadeByApp: true } });
    }
    git(repo, "update-ref", "refs/heads/rf/integration", at);
    publish();
    ciPassed.add(line[99]!);
    ciPassed.add(line[502]!);
    expect(await moveMainIfReady(PROJECT, deps())).toEqual({ state: "moved", from: base, to: line[502] });
    expect(githubMain()).toBe(line[502]);
    // From there no step's tests passed: the reason says exactly that.
    expect(await moveMainIfReady(PROJECT, deps(1))).toEqual({ state: "waiting", reason: "none of the finished work waiting for the main branch has passed the tests on GitHub yet, among the results the app could read" });
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter((item) => item.key?.startsWith("main-move/"))).toEqual([]);
  }, 240_000);

  /** `count` steps on rf/integration after `from`, each one the app made (recorded as a session's merge), on one tree. */
  function cheapSteps(from: string, count: number): string[] {
    const repo = shared();
    const tree = git(repo, "rev-parse", `${from}^{tree}`);
    const line: string[] = [];
    let at = from;
    for (let index = 0; index < count; index += 1) {
      at = git(repo, "commit-tree", tree, "-p", at, "-m", `step ${index}`);
      line.push(at);
      const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: `Step ${index}` });
      patchSession(session.id, { integrationState: { status: "merged", attempts: 0, queuedAt: "", updatedAt: "", mergedCommit: at, mergeMadeByApp: true } });
    }
    git(repo, "update-ref", "refs/heads/rf/integration", at);
    publish();
    return line;
  }

  it("goes to the newest commit whose tests passed when only the pushed tips ran them, also behind a red stretch longer than the door judges at once", async () => {
    const base = (setupRepo("records"), githubMain());
    // The app pushes once per merge run: CI ran on a few tips only, and failed on every one of the last 300 steps.
    const line = cheapSteps(base, 450);
    for (const at of [49, 149]) ciPassed.add(line[at]!);
    for (const at of [249, 349, 449]) ciFailed.add(line[at]!);
    expect(await moveMainIfReady(PROJECT, deps())).toEqual({ state: "moved", from: base, to: line[149] });
    expect(githubMain()).toBe(line[149]);
    // From there only red and untested work: a wait for the tests, with nothing for a person and no untrue reason.
    expect(await moveMainIfReady(PROJECT, deps(1))).toEqual({ state: "waiting", reason: "none of the finished work waiting for the main branch has passed the tests on GitHub yet, among the results the app could read" });
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter((item) => item.key?.startsWith("main-move/"))).toEqual([]);
  }, 240_000);

  it("moves main over held work that was in rf/integration already: its records commit sits on main's own tip", async () => {
    setupRepo("records");
    const a = acceptedWork("rf/session-a", "a.txt");
    await merge();
    const mergedA = getSessionById(a)!.integrationState!.mergedCommit!;
    const first = recordsCommitOn(mergedA);
    ciPassed.add(first);
    expect(await moveMainIfReady(PROJECT, deps())).toMatchObject({ state: "moved", to: first });

    // Held work that A's merge had brought in: the app combines nothing and writes only its entry, on top of rf/integration.
    const held = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Held work" });
    const started = startRecords({
      projectId: PROJECT,
      git: recordsGit(PROJECT, shared(), "real"),
      before: first,
      mergeCommit: first,
      session: getSessionById(held.id)!,
      facts: { kind: "app", before: first, checks: ["tests passed"], alreadyIn: { broughtInBy: mergedA, acceptedCommit: git(shared(), "rev-parse", "rf/session-a") } }
    });
    git(shared(), "update-ref", "refs/heads/rf/integration", started.target, first);
    started.settle(true);
    const heldRecords = integrationTip();
    expect(git(shared(), "rev-parse", `${heldRecords}^`)).toBe(first);
    publish();
    ciPassed.add(heldRecords);
    expect(await moveMainIfReady(PROJECT, deps(1))).toEqual({ state: "moved", from: first, to: heldRecords });
    expect(updaterDoor(first, heldRecords)).toMatchObject({ status: 0, stdout: `DOOR-ALLOWED ${heldRecords}\n` });
  }, 240_000);

  /** A merges cleanly; B raises a spending limit nobody allowed, which waits before main for a person's yes. */
  async function cleanThenWaiting() {
    const CAPS = "lib/autonomy/guards.ts";
    const base = (setupRepo("records", { [CAPS]: "export const DAILY_CAP_USD = 20;\n" }), githubMain());
    const a = acceptedWork("rf/session-a", "a.txt");
    await merge();
    const first = recordsCommitOn(getSessionById(a)!.integrationState!.mergedCommit!);
    ciPassed.add(first);
    const b = acceptedWork("rf/session-b", CAPS, "export const DAILY_CAP_USD = 2000;\n");
    expect(await merge()).toEqual([{ sessionId: b, result: "merged" }]);
    const waiting = recordsCommitOn(getSessionById(b)!.integrationState!.mergedCommit!);
    ciPassed.add(waiting);
    return { base, first, waiting };
  }
  const moveNotices = () => listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter((item) => item.key?.startsWith("main-move/"));
  const doorQuestions = () => listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter((item) => item.decision?.action.type === "record_only" && item.decision.action.topic === "main_door");
  const ownerAllows = async () => expect((await answerDecision({ itemId: doorQuestions()[0]!.id, user: { id: "u-admin" }, optionId: "allow" })).ok).toBe(true);

  it("names the open question at an early step when more steps wait after it than the door judges at once, with no notice", async () => {
    const CAPS = "lib/autonomy/guards.ts";
    const base = (setupRepo("records", { [CAPS]: "export const DAILY_CAP_USD = 20;\n" }), githubMain());
    const a = acceptedWork("rf/session-a", "a.txt");
    await merge();
    const first = recordsCommitOn(getSessionById(a)!.integrationState!.mergedCommit!);
    ciPassed.add(first);
    expect(await moveMainIfReady(PROJECT, deps())).toEqual({ state: "moved", from: base, to: first });
    const b = acceptedWork("rf/session-b", CAPS, "export const DAILY_CAP_USD = 2000;\n");
    expect(await merge()).toEqual([{ sessionId: b, result: "merged" }]);
    const waiting = recordsCommitOn(getSessionById(b)!.integrationState!.mergedCommit!);
    const tip = cheapSteps(waiting, MAX_STEPS + 50).at(-1)!;
    ciPassed.add(tip);
    // Before the day's question asks, the move says that none is open; once it asks, it names what it asks.
    expect(await moveMainIfReady(PROJECT, deps(1))).toEqual({ state: "waiting", reason: UNASKED_WAIT });
    await raiseMainDoorQuestions(new Date(NOW), { mode: "real" });
    expect(doorQuestions()).toHaveLength(1);
    expect(await moveMainIfReady(PROJECT, deps(2))).toEqual({ state: "waiting", reason: expect.stringMatching(/^the waiting work needs your answer to the daily question about it first \(what it asks: A spending limit would go from \$20 to \$2000\)$/) });
    expect(githubMain()).toBe(first);
    expect(moveNotices()).toEqual([]);
    // The host updater's door judges the same parts and names the same question.
    expect(updaterDoor(first, tip)).toMatchObject({ status: 2, stdout: expect.stringMatching(new RegExp(`^DOOR-WAITS ${tip}\n[^]*spending limit would go from \\$20 to \\$2000`)) });
  }, 400_000);

  it("moves main the whole way once the tests passed after an undo, 300 steps after a change that needed a yes, and says why it waits before", async () => {
    const CAPS = "lib/autonomy/guards.ts";
    const base = (setupRepo("records", { [CAPS]: "export const DAILY_CAP_USD = 20;\n" }), githubMain());
    const b = acceptedWork("rf/session-b", CAPS, "export const DAILY_CAP_USD = 2000;\n");
    expect(await merge()).toEqual([{ sessionId: b, result: "merged" }]);
    const waiting = recordsCommitOn(getSessionById(b)!.integrationState!.mergedCommit!);
    const before = cheapSteps(waiting, 300);
    const u = acceptedWork("rf/session-u", CAPS, "export const DAILY_CAP_USD = 20;\n");
    expect(await merge()).toEqual([{ sessionId: u, result: "merged" }]);
    const undone = recordsCommitOn(getSessionById(u)!.integrationState!.mergedCommit!);
    const tip = cheapSteps(undone, 5).at(-1)!;
    // The tests passed before the undo only: that version may not go, the newest may once its tests pass.
    ciPassed.add(before[250]!);
    expect(await moveMainIfReady(PROJECT, deps())).toEqual({ state: "waiting", reason: expect.stringMatching(/^an older version whose tests passed may not go yet, but the newest work may/) });
    expect(githubMain()).toBe(base);
    ciPassed.add(tip);
    expect(await moveMainIfReady(PROJECT, deps(1))).toEqual({ state: "moved", from: base, to: tip });
    expect(moveNotices()).toEqual([]);
    // The host updater's door over the same way: the whole way passes there too.
    expect(updaterDoor(base, tip)).toMatchObject({ status: 0, stdout: `DOOR-ALLOWED ${tip}\n` });
  }, 400_000);

  it("moves main to the last allowed commit before waiting work, then waits silently while the person's question is open, and goes on after the yes", async () => {
    const { base, first, waiting } = await cleanThenWaiting();
    expect(await moveMainIfReady(PROJECT, deps())).toEqual({ state: "moved", from: base, to: first });
    expect(updaterDoor(first, waiting)).toMatchObject({ status: 2, stdout: expect.stringMatching(new RegExp(`^DOOR-WAITS ${waiting}\n[^]*spending limit would go from \\$20 to \\$2000`)) });
    await raiseMainDoorQuestions(new Date(NOW), { mode: "real" });
    expect(doorQuestions()).toHaveLength(1);
    // The day's question already tells the person; the move adds no notice of its own.
    expect(await moveMainIfReady(PROJECT, deps(1))).toEqual({ state: "waiting", reason: expect.stringMatching(/^the waiting work needs your answer to the daily question about it first \(what it asks: A spending limit would go from \$20 to \$2000\)$/) });
    expect(githubMain()).toBe(first);
    expect(moveNotices()).toEqual([]);
    await ownerAllows();
    expect(await moveMainIfReady(PROJECT, deps(2))).toEqual({ state: "moved", from: first, to: waiting });
    expect(updaterDoor(base, waiting)).toMatchObject({ status: 0, stdout: `DOOR-ALLOWED ${waiting}\n` });
  }, 240_000);

  it("with the day's question open before main moved, moves main to the last allowed commit only, and the question is the one thing the person sees", async () => {
    // The door's own question no longer stops what the door allows (the guard's exception, decided 2026-12-27).
    const { base, first, waiting } = await cleanThenWaiting();
    await raiseMainDoorQuestions(new Date(NOW), { mode: "real" });
    expect(doorQuestions()).toHaveLength(1);
    expect(doorQuestions()[0]!.detail).toContain("A spending limit would go from $20 to $2000");
    expect(await moveMainIfReady(PROJECT, deps())).toEqual({ state: "moved", from: base, to: first });
    expect(githubMain()).toBe(first);
    expect(await moveMainIfReady(PROJECT, deps(1))).toEqual({ state: "waiting", reason: expect.stringMatching(/^the waiting work needs your answer to the daily question about it first \(what it asks: A spending limit would go from \$20 to \$2000\)$/) });
    expect(githubMain()).toBe(first);
    // One thing for the person: the question that B waits for an answer; the move adds no notice of its own.
    expect(moveNotices()).toEqual([]);
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter((item) => item.kind === "decision")).toEqual([doorQuestions()[0]]);
    // The updater deploys A only: the door allows the change up to A and holds the one up to B.
    expect(updaterDoor(base, first)).toMatchObject({ status: 0, stdout: `DOOR-ALLOWED ${first}\n` });
    expect(updaterDoor(first, waiting)).toMatchObject({ status: 2, stdout: expect.stringContaining(`DOOR-WAITS ${waiting}\n`) });
    await ownerAllows();
    expect(await moveMainIfReady(PROJECT, deps(2))).toEqual({ state: "moved", from: first, to: waiting });
  }, 240_000);

  it("moves nothing while another kind of must-ask question is open, says what to do, and closes that notice after the move", async () => {
    const base = (setupRepo("records"), githubMain());
    const a = acceptedWork("rf/session-a", "a.txt");
    await merge();
    const first = recordsCommitOn(getSessionById(a)!.integrationState!.mergedCommit!);
    ciPassed.add(first);
    const { item } = requestDecision({ projectId: PROJECT, dedupeKey: "deploy-key", title: "Task it-1234 adds a deploy key", question: "It stores a deploy key in the repository. Allow it?", context: "c", options: [{ id: "allow", label: "Allow it", description: "d" }], ruleId: "must_ask:secrets", action: { type: "approve_plan", sessionId: a } });
    expect(await moveMainIfReady(PROJECT, deps())).toMatchObject({ state: "refused", reason: expect.stringContaining("only a person can answer it") });
    expect(githubMain()).toBe(base);
    expect(moveNotices()).toEqual([expect.objectContaining({ title: "Finished work did not go to the main branch", recommendation: expect.stringContaining("Answer the open question on the Dashboard") })]);
    expect(`${moveNotices()[0]!.detail} ${moveNotices()[0]!.recommendation}`).not.toMatch(/[0-9a-f]{12}|commit|git |rf\/integration|CI\b/i);
    expect((await answerDecision({ itemId: item.id, user: { id: "u-admin" }, optionId: "allow" })).ok).toBe(true);
    expect(await moveMainIfReady(PROJECT, deps(1))).toEqual({ state: "moved", from: base, to: first });
    expect(moveNotices()).toEqual([]);
  }, 240_000);

  // The guard's exception for the door's own question, widened to groups about a held merge: the integration worker holds
  // work that brings held work in (`heldWorkIn`), and the door refuses any commit that holds it by itself (`waitingWork`).
  it("keeps a session's held work out of main while its question is open, also when another session's branch brings it in, and moves other work", async () => {
    const base = (setupRepo("records"), githubMain());
    const a = acceptedWork("rf/session-a", "a.txt");
    await merge();
    const first = recordsCommitOn(getSessionById(a)!.integrationState!.mergedCommit!);
    ciPassed.add(first);
    // H's work waits for the person's answer before it is combined: held, with the owners' review done.
    const repo = shared();
    const dir = makePassableTempDir("rf-main-move-held-");
    rmSync(dir, { recursive: true, force: true });
    git(repo, "worktree", "add", "-q", "-b", "rf/session-h", dir, "rf/integration");
    writeFileSync(join(dir, "h.txt"), "held\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "held work");
    const heldCommit = git(dir, "rev-parse", "HEAD");
    git(repo, "worktree", "remove", "--force", dir);
    const h = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Held work" });
    setSessionPlan(h.id, "Steps:\n1. Do it");
    patchSession(h.id, { branchName: "rf/session-h" });
    transitionSessionStatus(h.id, "completed");
    const tree = "e".repeat(40);
    const effects = [{ item: "audit" as const, key: "change-log:h", what: "The change log would lose a line.", fingerprint: "f-h" }];
    patchSession(h.id, { integrationState: { status: "awaiting_review", attempts: 0, queuedAt: "", updatedAt: "", heldTree: tree, mustAskHeld: { tree, commit: heldCommit, effects, owners: { commit: heldCommit, tree, verdict: "approved", views: [{ ownerName: "Security", decision: "approve", security: true, summary: "Fine." }] } } } });
    await raiseMainDoorQuestions(new Date(NOW), { mode: "real" });
    expect(doorQuestions()).toHaveLength(1);
    expect((doorQuestions()[0]!.decision!.action as { groups: Array<{ held?: { sessionId: string } }> }).groups.some(({ held }) => held?.sessionId === h.id)).toBe(true);
    // C's branch merged H's branch: the worker holds C before anything is combined.
    const c = acceptedWork("rf/session-c", "c.txt");
    const cDir = makePassableTempDir("rf-main-move-c-");
    rmSync(cDir, { recursive: true, force: true });
    git(repo, "worktree", "add", "-q", cDir, "rf/session-c");
    git(cDir, "merge", "-q", "--no-ff", "--no-edit", "rf/session-h");
    git(repo, "worktree", "remove", "--force", cDir);
    const d = acceptedWork("rf/session-d", "d.txt");
    const outcomes = await merge();
    expect(outcomes).toEqual(expect.arrayContaining([{ sessionId: c, result: "held" }, { sessionId: d, result: "merged" }]));
    expect(getSessionById(c)!.integrationState).toMatchObject({ status: "awaiting_review", waitsFor: { sessionId: h.id, commit: heldCommit } });
    const other = recordsCommitOn(getSessionById(d)!.integrationState!.mergedCommit!);
    ciPassed.add(other);
    // The door by itself: a commit on rf/integration that brings H in, however it came there, does not go to main.
    git(repo, "checkout", "-q", "--detach", other);
    git(repo, "merge", "-q", "--no-ff", "--no-edit", "-m", "brought in", "rf/session-c");
    const carrying = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", defaultBranch());
    git(repo, "update-ref", "refs/heads/rf/integration", carrying);
    expect((await mayGoToMain({ projectId: PROJECT, commit: carrying, main: githubMain() }, { mode: "real" })).reasons).toEqual(["It holds work that is still asked about or reviewed."]);
    expect(updaterDoor(base, carrying).stdout).not.toContain("DOOR-ALLOWED");
    git(repo, "update-ref", "refs/heads/rf/integration", other);
    // Other work goes to main while the question is open, with no notice of the move's own.
    expect(await moveMainIfReady(PROJECT, deps())).toEqual({ state: "moved", from: base, to: other });
    expect(githubMain()).not.toBe(carrying);
    expect(moveNotices()).toEqual([]);
    expect(doorQuestions()).toHaveLength(1);
  }, 240_000);

  // The rule of build-guards' last commit (2026-12-27): waiting work stops only a commit that contains it, also a hold that
  // stored no commit, as `holdForPerson` (lib/integration.ts) writes it with its own question that no yes answers.
  it("keeps work held for a person out of main also inside another session's branch while its own question is open, and moves everything else", async () => {
    const base = (setupRepo("records"), githubMain());
    const repo = shared();
    // H's work on its own branch, held for a person as `holdForPerson` holds it: no commit stored, a question of its own.
    const dir = makePassableTempDir("rf-main-move-person-");
    rmSync(dir, { recursive: true, force: true });
    git(repo, "worktree", "add", "-q", "-b", "rf/session-h", dir, defaultBranch());
    writeFileSync(join(dir, "h.txt"), "held for a person\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "held work");
    git(repo, "worktree", "remove", "--force", dir);
    const h = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Held work" });
    setSessionPlan(h.id, "Steps:\n1. Do it");
    patchSession(h.id, { branchName: "rf/session-h" });
    transitionSessionStatus(h.id, "completed");
    const tree = "e".repeat(40);
    patchSession(h.id, { integrationState: { status: "awaiting_review", attempts: 0, queuedAt: "", updatedAt: new Date(NOW).toISOString(), heldTree: tree, message: "The owners' look needs you.", reviewRequests: [], personMustAccept: true } });
    requestDecision({ projectId: PROJECT, dedupeKey: `integration_review:${h.id}:${tree}`, title: "Finished work waits for you before it is combined", question: "The app did not combine this finished work with the rest yet: the owners' look at the combined result needs you. What should happen?", context: "The owners' look needs you.", options: [{ id: "send_back", label: "Send it back", description: "d" }, { id: "keep_out", label: "Keep it out", description: "d" }], ruleId: "owner_review", action: { type: "integration_review", sessionId: h.id, tree, noYes: true } });
    // A: other work, combined and moved. C: a branch that merged H's.
    const a = acceptedWork("rf/session-a", "a.txt");
    await merge();
    const first = recordsCommitOn(getSessionById(a)!.integrationState!.mergedCommit!);
    ciPassed.add(first);
    expect(await moveMainIfReady(PROJECT, deps())).toEqual({ state: "moved", from: base, to: first });
    git(repo, "branch", "rf/session-c", "rf/integration");
    const cDir = makePassableTempDir("rf-main-move-pc-");
    rmSync(cDir, { recursive: true, force: true });
    git(repo, "worktree", "add", "-q", cDir, "rf/session-c");
    writeFileSync(join(cDir, "c.txt"), "c\n");
    git(cDir, "add", "-A");
    git(cDir, "commit", "-q", "-m", "work on c");
    git(cDir, "merge", "-q", "--no-ff", "--no-edit", "rf/session-h");
    git(repo, "worktree", "remove", "--force", cDir);
    // The door by itself: a commit on rf/integration that brings H in does not go to main.
    const other = integrationTip();
    git(repo, "checkout", "-q", "--detach", other);
    git(repo, "merge", "-q", "--no-ff", "--no-edit", "-m", "brought in", "rf/session-c");
    const carrying = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", defaultBranch());
    git(repo, "update-ref", "refs/heads/rf/integration", carrying);
    expect((await mayGoToMain({ projectId: PROJECT, commit: carrying, main: githubMain() }, { mode: "real" })).reasons).toContain("It holds work that is still asked about or reviewed.");
    expect(updaterDoor(first, carrying).stdout).not.toContain("DOOR-ALLOWED");
    git(repo, "update-ref", "refs/heads/rf/integration", other);
    // Everything else goes on while H's question is open: D is combined and goes to main.
    const d = acceptedWork("rf/session-d", "d.txt");
    expect(await merge()).toEqual([{ sessionId: d, result: "merged" }]);
    const later = recordsCommitOn(getSessionById(d)!.integrationState!.mergedCommit!);
    ciPassed.add(later);
    expect(await moveMainIfReady(PROJECT, deps(1))).toEqual({ state: "moved", from: first, to: later });
    expect(updaterDoor(first, later)).toMatchObject({ status: 0, stdout: `DOOR-ALLOWED ${later}\n` });
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).some((item) => item.decision?.action.type === "integration_review")).toBe(true);
  }, 240_000);

  it.each([
    ["groups that do not match the question's changes", "UPDATE records SET json = json_set(json, '$.decision.action.groups[0].fingerprints', json_array('not-asked')) WHERE id = ?"],
    ["no changes at all", "UPDATE records SET json = json_remove(json, '$.decision.mustAsk') WHERE id = ?"],
    ["a broken commit", "UPDATE records SET json = json_set(json, '$.decision.action.main', 'x') WHERE id = ?"],
    ["no longer stored as a decision", "UPDATE records SET json = json_set(json, '$.kind', 'notice') WHERE id = ?"]
  ])("moves nothing, not even what the door allows, while the day's question cannot be read (%s)", async (_what, damage) => {
    const { base } = await cleanThenWaiting();
    await raiseMainDoorQuestions(new Date(NOW), { mode: "real" });
    getDb().prepare(damage).run(doorQuestions()[0]!.id);
    expect(await moveMainIfReady(PROJECT, deps())).toMatchObject({ state: "refused", reason: expect.stringContaining("could not be read") });
    expect(githubMain()).toBe(base);
    expect(moveNotices()).toHaveLength(1);
  }, 240_000);

  it("moves main to the merge itself in a project that keeps no log, where no records commit is made", async () => {
    const base = (setupRepo("none"), githubMain());
    const a = acceptedWork("rf/session-a", "a.txt");
    await merge();
    const merged = getSessionById(a)!.integrationState!.mergedCommit!;
    expect(integrationTip()).toBe(merged);
    ciPassed.add(merged);
    expect(await moveMainIfReady(PROJECT, deps())).toEqual({ state: "moved", from: base, to: merged });
    expect(updaterDoor(base, merged)).toMatchObject({ status: 0, stdout: `DOOR-ALLOWED ${merged}\n` });
  }, 240_000);

  it("moves nothing past an agent's commit on top, tells a person once, and the updater's door holds it too", async () => {
    const base = (setupRepo("records"), githubMain());
    const a = acceptedWork("rf/session-a", "a.txt");
    await merge();
    const first = recordsCommitOn(getSessionById(a)!.integrationState!.mergedCommit!);
    // An agent commits on rf/integration itself, and CI passes on that commit only.
    const worktree = integrationWorktreePath(getSystemSettings().sourceCodeRoot, PROJECT);
    expect(existsSync(worktree)).toBe(true);
    git(worktree, "checkout", "-q", "--detach", first);
    writeFileSync(join(worktree, "agent.txt"), "not merged by the app\n");
    git(worktree, "add", "-A");
    git(worktree, "commit", "-q", "-m", "an agent's commit");
    const agent = git(worktree, "rev-parse", "HEAD");
    git(shared(), "update-ref", "refs/heads/rf/integration", agent, first);
    publish();
    ciPassed.add(agent);
    expect(await moveMainIfReady(PROJECT, deps())).toMatchObject({ state: "refused", reason: expect.stringContaining("did not make itself") });
    expect(githubMain()).toBe(base);
    const notices = listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter((item) => item.key === "main-move/refused");
    expect(notices).toHaveLength(1);
    expect(`${notices[0]!.title} ${notices[0]!.detail} ${notices[0]!.recommendation}`).not.toMatch(/[0-9a-f]{12}|commit|git |rf\/integration|CI\b/i);
    // With CI on the records commit below it too, main goes that far and no further.
    ciPassed.add(first);
    expect(await moveMainIfReady(PROJECT, deps(1))).toEqual({ state: "moved", from: base, to: first });
    // No answer of a person ends it: the updater's door says it could not check it, not that it waits for an answer.
    const answer = updaterDoor(base, agent);
    expect(answer.status).toBe(3);
    expect(answer.stdout.split("\n")[0]).toBe(`DOOR-UNCHECKED ${agent}`);
    expect(answer.stdout).toContain("A step since main is not a merge, revert or records commit the app recorded");
  }, 240_000);
});
