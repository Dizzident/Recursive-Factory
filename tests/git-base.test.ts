import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { launchBatch } from "@/lib/autonomy/dispatcher";
import { inspectCheckout } from "@/lib/autonomy/finished-work";
import type { CheckoutRunner } from "@/lib/autonomy/finished-work";
import { resolveSessionBase } from "@/lib/git-base";
import { createSessionWorktree } from "@/lib/git-worktrees";
import { planCheckoutsRoot, preparePlanCheckout } from "@/lib/plan-checkout";
import { ensureProjectUnixIdentity, writeDefaultGitIdentity } from "@/lib/project-user-runtime";
import {
  createImprovementTaskFromPlaybook,
  createSession,
  getParentRepositoryByProjectId,
  getSessionById,
  getSystemSettings,
  patchSession
} from "@/lib/mock-db";
import { prepareSessionWorkspace } from "@/lib/session-workspace";
import { PROJECT, clearBusyProject } from "./autonomy-helpers";

const root = () => getSystemSettings().sourceCodeRoot;
const shared = () => join(root(), PROJECT, "repo");
const main = () => getParentRepositoryByProjectId(PROJECT)!.defaultBranch;

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.invalid", ...args], { cwd, encoding: "utf8" }).trim();
}

function commit(file: string, content: string) {
  writeFileSync(join(shared(), file), content);
  git(shared(), "add", "-A");
  git(shared(), "commit", "-q", "-m", `write ${file}`);
}

/** A shared checkout with one commit on the default branch, also known as origin's. */
function setupRepo() {
  rmSync(join(root(), PROJECT), { recursive: true, force: true });
  mkdirSync(shared(), { recursive: true });
  writeDefaultGitIdentity(ensureProjectUnixIdentity(PROJECT));
  execFileSync("git", ["init", "-q", "-b", main(), shared()]);
  commit("base.txt", "base\n");
  git(shared(), "update-ref", `refs/remotes/origin/${main()}`, "HEAD");
}

/** A branch with one more commit than the default branch; the shared checkout stays on the default branch. */
function branch(name: string, file: string) {
  git(shared(), "checkout", "-q", "-b", name, main());
  commit(file, `${name}\n`);
  git(shared(), "checkout", "-q", main());
}

function advanceMain(file: string) {
  commit(file, "newer\n");
  git(shared(), "update-ref", `refs/remotes/origin/${main()}`, "HEAD");
}

const select = (requestedBase?: string) => resolveSessionBase({ projectId: PROJECT, sharedRepoPath: shared(), defaultBranch: main(), requestedBase, mode: "real" });

function session(prompt = "Do the work") {
  return createSession({ projectId: PROJECT, userId: "u-admin", agentId: "a-fullstack", initialPrompt: prompt }).id;
}

const workspace = (sessionId: string) => prepareSessionWorkspace(sessionId, { mode: "real", skipInstall: true });

// Real git against local repositories (no network). As root the project user could not read the temp dir.
describe.skipIf(process.getuid?.() === 0)("what new work starts from", () => {
  beforeEach(() => {
    clearBusyProject();
    setupRepo();
  });

  it("is the integration branch when it is ahead of the default branch", () => {
    branch("rf/integration", "accepted.txt");
    expect(select()).toMatchObject({ baseBranch: "rf/integration", ref: "refs/heads/rf/integration" });
  });

  it("is the default branch when the integration branch is missing, equal or diverged", () => {
    expect(select()).toMatchObject({ baseBranch: main(), ref: `origin/${main()}` });
    git(shared(), "branch", "rf/integration", main());
    expect(select().baseBranch).toBe(main());
    git(shared(), "branch", "-D", "rf/integration");
    branch("rf/integration", "accepted.txt");
    advanceMain("elsewhere.txt");
    expect(select().baseBranch).toBe(main());
  });

  it("is the base a brief names, whatever the integration branch holds", () => {
    branch("rf/integration", "accepted.txt");
    branch("rf/named", "named.txt");
    expect(select("rf/named")).toMatchObject({ baseBranch: "rf/named" });
  });

  it("reads the local integration branch, never an older copy on origin", () => {
    branch("rf/integration", "accepted.txt");
    git(shared(), "update-ref", "refs/remotes/origin/rf/integration", main());
    expect(select("rf/integration").ref).toBe("refs/heads/rf/integration");
  });

  it("starts a session worktree from the integration branch and records where its own work begins", async () => {
    branch("rf/integration", "accepted.txt");
    const id = session();
    const prepared = await workspace(id);
    expect(prepared.ok).toBe(true);
    const record = getSessionById(id)!;
    expect(record).toMatchObject({ baseBranch: "rf/integration", baseCommit: git(shared(), "rev-parse", "rf/integration") });
    expect(readFileSync(join(record.worktreePath!, "accepted.txt"), "utf8")).toBe("rf/integration\n");

    // Accepted work that is not this session's does not count as its work.
    const runner: CheckoutRunner = async ({ cwd, command, args }) => ({ status: 0, stdout: command === "git" ? git(cwd, ...args) : "", stderr: "", timedOut: false });
    expect((await inspectCheckout(PROJECT, { runner, hasScript: () => false }, id)).commitsAhead).toBe(0);
    writeFileSync(join(record.worktreePath!, "mine.txt"), "mine\n");
    git(record.worktreePath!, "add", "-A");
    git(record.worktreePath!, "commit", "-q", "-m", "mine");
    expect((await inspectCheckout(PROJECT, { runner, hasScript: () => false }, id)).commitsAhead).toBe(1);
  });

  it("moves an untouched worktree up to the newer integration branch, and its recorded start with it", async () => {
    branch("rf/integration", "accepted.txt");
    const id = session();
    await workspace(id);
    git(shared(), "checkout", "-q", "rf/integration");
    commit("later.txt", "later\n");
    git(shared(), "checkout", "-q", main());

    await workspace(id);

    expect(getSessionById(id)!.baseCommit).toBe(git(shared(), "rev-parse", "rf/integration"));
    expect(existsSync(join(getSessionById(id)!.worktreePath!, "later.txt"))).toBe(true);
  });

  it("uses the brief's base for the worktree", async () => {
    branch("rf/integration", "accepted.txt");
    branch("rf/named", "named.txt");
    const id = session("Create the branch `rf/feature` from the local branch `rf/named`.");
    await workspace(id);
    expect(getSessionById(id)).toMatchObject({ baseBranch: "rf/named", branchName: "rf/feature" });
  });

  it("ignores branch phrases in a brief built from tasks, for the worktree and for planning", async () => {
    branch("rf/integration", "accepted.txt");
    branch("rf/named", "named.txt");
    const brief = "Improvement: watch CI\n\nThe owners sent an earlier plan back:\n- Parsing finds 'branch rf/x from' or 'from branch y'.\n- Create the branch `rf/feature` from the local branch `rf/named`.";
    const id = session(brief);
    patchSession(id, { dispatchedTaskIds: ["it-1"] });
    await workspace(id);
    expect(getSessionById(id)).toMatchObject({ baseBranch: "rf/integration", branchName: `rf/session-${id}` });
    const plan = preparePlanCheckout({ projectId: PROJECT, userId: "u-admin", brief, briefChoosesBranches: false, mode: "real" });
    expect(plan).toMatchObject({ ok: true, baseBranch: "rf/integration" });
    if (plan.ok) plan.release();
    // A person's brief still names them.
    const named = preparePlanCheckout({ projectId: PROJECT, userId: "u-admin", brief: "Create the branch `rf/feature` from the local branch `rf/named`.", mode: "real" });
    expect(named).toMatchObject({ ok: true, baseBranch: "rf/named" });
    if (named.ok) named.release();
  });

  it("sets no new start when a branch is recreated, so the recorded one stays", async () => {
    const id = session();
    await workspace(id);
    const first = getSessionById(id)!;
    git(shared(), "worktree", "remove", "--force", first.worktreePath!);
    const again = await createSessionWorktree({ projectId: PROJECT, sessionId: id, sourceCodeRoot: root(), defaultBranch: main(), mode: "real", skipInstall: true, branchName: first.branchName });
    expect(again.ok && again.created).toBe(true);
    expect(again.ok && again.baseCommit).toBeUndefined();
  });

  it("plans against the same commit the session's worktree starts from when the integration branch is ahead", async () => {
    branch("rf/integration", "accepted.txt");
    const plan = preparePlanCheckout({ projectId: PROJECT, userId: "u-admin", brief: "Do the work", mode: "real" });
    const id = session();
    await workspace(id);
    const integration = git(shared(), "rev-parse", "rf/integration");
    expect(plan).toMatchObject({ ok: true, baseBranch: "rf/integration", baseCommit: integration });
    expect(getSessionById(id)!.baseCommit).toBe(integration);
    if (plan.ok) plan.release();
  });

  it("gives the planner the files of the base the session will use", async () => {
    branch("rf/integration", "accepted.txt");
    const task = createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: "r-1", title: "Tidy lib/a.ts", detail: "d", recommendation: "r" })!;
    let seen: { cwd?: string; prompt: string; accepted: boolean } | undefined;
    const planRunner = async (input: { cwd?: string; prompt: string }) => {
      seen = { cwd: input.cwd, prompt: input.prompt, accepted: existsSync(join(input.cwd!, "accepted.txt")) };
      return { ok: true, text: JSON.stringify({ summary: "s", steps: ["x"], newRepositories: [], filesToModify: 1, testSuites: 1, assumptions: [] }) } as never;
    };
    await launchBatch(PROJECT, [task], { planRunner, gitMode: "real", startAgent: async () => ({ ok: true, runtimeSessionId: "r", alreadyRunning: false }) });

    expect(seen?.cwd?.startsWith(planCheckoutsRoot(root(), PROJECT))).toBe(true);
    expect(seen?.accepted).toBe(true);
    expect(seen?.prompt).toContain("branch rf/integration");
    // The shared checkout was not switched.
    expect(git(shared(), "rev-parse", "--abbrev-ref", "HEAD")).toBe(main());
  });

  it("shares a plan checkout while in use and drops it once the base has moved on", () => {
    const input = { projectId: PROJECT, userId: "u-admin", brief: "Plan", mode: "real" as const };
    const first = preparePlanCheckout(input);
    const again = preparePlanCheckout(input);
    expect(first.ok && again.ok && first.cwd === again.cwd).toBe(true);
    if (first.ok) first.release();
    if (again.ok) again.release();
    advanceMain("newer.txt");
    const next = preparePlanCheckout(input);
    expect(next.ok && readdirSync(planCheckoutsRoot(root(), PROJECT))).toHaveLength(1);
    expect(next.ok && existsSync(join(next.cwd, "newer.txt"))).toBe(true);
  });

  it("fails the plan with a reason when there is no code to read", () => {
    rmSync(shared(), { recursive: true, force: true });
    const result = preparePlanCheckout({ projectId: PROJECT, userId: "u-admin", brief: "Plan", mode: "real" });
    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("Could not prepare the code to plan against") });
  });
});
