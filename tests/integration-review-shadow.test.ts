/**
 * Shadow mode of reusing the finished-work review at a merge: the app logs whether it could have, and asks the owners
 * all the same. Every case checks both the log line and that the owners were asked and the result is what it is today.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { clearFailures } from "@/lib/autonomy/guards";
import type { CheckoutRunner } from "@/lib/autonomy/finished-work";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { requestDecision } from "@/lib/autonomy/decisions";
import { enqueueIntegration, runIntegration } from "@/lib/integration";
import { reviewMergedChange } from "@/lib/integration-review";
import type { MergeReviewInput } from "@/lib/integration-review";
import { getLogger } from "@/lib/logging/logger";
import { QUALITY_MANAGER_TEMPLATE } from "@/lib/playbooks/owner-templates";
import { REVIEW_METHOD } from "@/lib/playbooks/review-reuse";
import {
  answerDecisionItem,
  createPlaybook,
  createSession,
  getParentRepositoryByProjectId,
  getSessionById,
  getSystemSettings,
  installOwnerTemplatesForProject,
  listPlaybooks,
  patchSession,
  setSessionPlan,
  transitionSessionStatus
} from "@/lib/mock-db";
import { ensureProjectUnixIdentity, writeDefaultGitIdentity } from "@/lib/project-user-runtime";
import type { SessionReviewRecord } from "@/lib/types";
import { PROJECT, clearBusyProject, clearQueuedTasks } from "./autonomy-helpers";
import { makePassableTempDir } from "./temp";

const shared = () => join(getSystemSettings().sourceCodeRoot, PROJECT, "repo");
const reviewPath = () => join(getSystemSettings().sourceCodeRoot, PROJECT, "review-tree");
const defaultBranch = () => getParentRepositoryByProjectId(PROJECT)!.defaultBranch;

// As root (CI) git runs as the project's user, so the fixtures belong to that user (as in integration-review.test.ts).
const AS_ROOT = process.getuid?.() === 0;

function handOver() {
  if (!AS_ROOT) return;
  const { uid, gid } = ensureProjectUnixIdentity(PROJECT);
  const folder = join(getSystemSettings().sourceCodeRoot, PROJECT);
  if (existsSync(folder)) execFileSync("chown", ["-R", "-h", `${uid}:${gid}`, folder]);
}

function asProjectUser() {
  if (!AS_ROOT) return {};
  const { uid, gid, homeDir } = ensureProjectUnixIdentity(PROJECT);
  return { uid, gid, env: { ...process.env, HOME: homeDir } };
}

/** Git's output as written: the NUL-separated lists must not be trimmed. */
function rawGit(cwd: string, args: string[]) {
  handOver();
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.invalid", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...asProjectUser() });
}

const git = (cwd: string, ...args: string[]) => rawGit(cwd, args).trim();

function write(root: string, file: string, content: string) {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
}

const AUTH = "lib/auth/session.ts";
const PROTECTED = "lib/workflows/templates.ts";
const UNRELATED = "other.txt";
const BRANCH = "rf/session-a";

function commitAll(cwd: string, message: string) {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "--allow-empty", "-m", message);
}

function setupRepo() {
  const repo = shared();
  mkdirSync(repo, { recursive: true });
  writeDefaultGitIdentity(ensureProjectUnixIdentity(PROJECT));
  git(repo, "init", "-q", "-b", defaultBranch(), repo);
  write(repo, "package.json", JSON.stringify({ scripts: { typecheck: "x", test: "y" } }));
  write(repo, AUTH, "export const a = 1;\n");
  write(repo, PROTECTED, "export const t = 1;\n");
  write(repo, "keep.txt", "keep\n");
  write(repo, "IMPLEMENTATION_PLAN.md", "# Plan\n- [ ] one\n");
  commitAll(repo, "base");
  git(repo, "update-ref", `refs/remotes/origin/${defaultBranch()}`, "HEAD");
  return repo;
}

/** A branch with one commit writing `files` on top of the default branch, then back to it. */
function branchWith(branch: string, files: Record<string, string>) {
  const repo = shared();
  git(repo, "checkout", "-q", "-b", branch, defaultBranch());
  for (const [file, content] of Object.entries(files)) write(repo, file, content);
  commitAll(repo, `work on ${branch}`);
  git(repo, "checkout", "-q", defaultBranch());
}

/** Work combined since the review: a commit on the base. */
function moveBase(files: Record<string, string>) {
  const repo = shared();
  for (const [file, content] of Object.entries(files)) write(repo, file, content);
  commitAll(repo, "combined since");
}

const ownerIds = () => listPlaybooks({ projectIds: [PROJECT] }).map((playbook) => playbook.id);
const securityId = () => listPlaybooks({ projectIds: [PROJECT] }).find((playbook) => (playbook as { templateKey?: string }).templateKey === "security-owner")!.id;

/** The record of a finished-work review every owner approved. */
function recordFor(branch: string, extra: Partial<SessionReviewRecord> = {}): SessionReviewRecord {
  const repo = shared();
  return {
    commit: git(repo, "rev-parse", branch),
    tree: git(repo, "rev-parse", `${branch}^{tree}`),
    from: git(repo, "merge-base", defaultBranch(), branch),
    ownersApproved: true,
    ownerIds: ownerIds(),
    method: REVIEW_METHOD,
    personAccepted: false,
    ...extra
  };
}

function session(record?: SessionReviewRecord) {
  const { id } = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Work" });
  setSessionPlan(id, "Steps:\n1. Do it");
  patchSession(id, { branchName: BRANCH, ...(record ? { reviewRecord: record } : {}) });
  transitionSessionStatus(id, "completed");
  return id;
}

function owners() {
  const seen: ClaudeOneShotInput[] = [];
  const oneShot = async (input: ClaudeOneShotInput) => {
    seen.push(input);
    return { ok: true as const, text: JSON.stringify({ decision: "approve", summary: "Fine.", unnamedLoosenings: [] }), costUsd: 0.01 };
  };
  return { seen, oneShot };
}

type Git = MergeReviewInput["git"];

const realGit: Git = (args) => {
  try {
    return { status: 0, stdout: rawGit(reviewPath(), args), stderr: "", timedOut: false };
  } catch {
    return { status: 1, stdout: "", stderr: "failed", timedOut: false };
  }
};

interface Trial {
  id: string;
  before: string;
  /** Changes the trial merge commit, keeping its parents. */
  amend?: (path: string) => void;
  /** Makes the merge commit instead of `git merge`. */
  make?: (path: string) => void;
  keptBoth?: string[];
  git?: Git;
}

/** The trial merge of the session's branch onto the base as it is now, put to the review. */
async function review({ id, before, amend, make, keptBoth = [], git: runner = realGit }: Trial) {
  const path = reviewPath();
  git(shared(), "worktree", "add", "-q", "--detach", path, before);
  if (make) make(path);
  else git(path, "merge", "-q", "--no-ff", "--no-edit", BRANCH);
  if (amend) {
    amend(path);
    git(path, "add", "-A");
    git(path, "commit", "-q", "--amend", "--no-edit");
  }
  const merged = git(path, "rev-parse", "HEAD");
  const tree = git(path, "rev-parse", "HEAD^{tree}");
  const fake = owners();
  handOver();
  const result = await reviewMergedChange({ session: getSessionById(id)!, path, before, merged, tree, keptBoth, git: runner, owner: { oneShot: fake.oneShot } });
  return { result, asked: fake.seen.length };
}

const SHADOW = "integration review reuse checked (log only, the owners are asked)";
const logText = () =>
  readdirSync(process.env.RF_LOG_DIR!)
    .filter((name) => name.endsWith(".log"))
    .map((name) => readFileSync(join(process.env.RF_LOG_DIR!, name), "utf8"))
    .join("\n");

let marks = 0;
let start = "";
const mark = () => {
  const text = `shadow test ${process.pid}-${Date.now()}-${(marks += 1)}`;
  getLogger("test.integration_shadow").info(text);
  return text;
};

/** This process's shadow lines logged since the test began. */
async function shadowLines(): Promise<Array<Record<string, unknown>>> {
  const end = mark();
  const text = await vi.waitFor(
    () => {
      const written = logText();
      expect(written).toContain(end);
      return written;
    },
    { timeout: 10_000 }
  );
  return text
    .slice(text.indexOf(start), text.indexOf(end))
    .split("\n")
    .filter((line) => line.includes(SHADOW))
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.pid === process.pid);
}

const REASON = {
  heldBefore: "work was held before",
  noRecord: "no record of the finished-work review",
  unreadable: "unreadable",
  unread: "the app could not read all of the merge",
  parents: "the merge is not of the base and the reviewed commit",
  tree: "the reviewed commit does not have the reviewed tree",
  mergeBase: "the merge base is not the one the review was measured from",
  conflict: "a conflict was resolved in the merge",
  change: "the merged change differs from the reviewed one",
  notApproved: "the owners did not approve the finished work",
  otherOwners: "an owner of this merge did not approve the finished work",
  baseRuleFile: "the base changed a rule file",
  baseProtected: "the base changed a protected file",
  baseOwnerArea: "the base changed an owner's area",
  protectedFile: "the merge changes a protected file"
};
const BASE_KEYS = ["level", "message", "pid", "projectId", "reasons", "scope", "service", "sessionId", "timestamp", "wouldReuse"];
/** Nothing of the repository belongs in the line: no file name, object id or git error. */
const REPOSITORY_TEXT = /[0-9a-f]{40}|lib\/|docs\/|\.txt|\.ts\b|\.md|fatal:|failed/;

async function expectShadow(reasons: string[], extraKeys: string[] = []) {
  const lines = await shadowLines();
  expect(lines).toHaveLength(1);
  const [line] = lines;
  expect(line.reasons).toEqual(reasons);
  expect(line.wouldReuse).toBe(reasons.length === 0);
  expect(Object.keys(line).sort()).toEqual([...BASE_KEYS, ...extraKeys].sort());
  expect(line).toMatchObject({ scope: "integration.review", projectId: PROJECT });
  expect(JSON.stringify(line)).not.toMatch(REPOSITORY_TEXT);
  return line;
}

/** The owners were asked, the answer is today's, and the line says what stood against reuse. */
async function expectAsked(trial: Trial, reasons: string[], verdict: "pass" | "hold" = "pass") {
  const { result, asked } = await review(trial);
  expect(asked).toBeGreaterThan(0);
  expect(result.verdict).toBe(verdict);
  await expectShadow(reasons);
}

/** A session that changed the sign-in code, reviewed, and a base that then moved by `base`. */
function reviewed(extra: Partial<SessionReviewRecord> = {}, base: Record<string, string> = { [UNRELATED]: "since\n" }, work: Record<string, string> = { [AUTH]: "export const a = 2;\n" }) {
  setupRepo();
  branchWith(BRANCH, work);
  const id = session(recordFor(BRANCH, extra));
  moveBase(base);
  return { id, before: git(shared(), "rev-parse", "HEAD") };
}

beforeEach(() => {
  const codeRoot = makePassableTempDir("rf-shadow-code-");
  vi.stubEnv("RF_SOURCE_CODE_ROOT", codeRoot);
  expect(getSystemSettings().sourceCodeRoot).toBe(codeRoot);
  clearBusyProject();
  clearQueuedTasks();
  installOwnerTemplatesForProject(PROJECT, { enableSchedules: false });
  // The owner who takes every change: without leaving it out, no base change at all would allow reuse.
  const { templateKey, ...quality } = QUALITY_MANAGER_TEMPLATE;
  expect(createPlaybook({ ...quality, enabled: true, projectId: PROJECT, agentId: "a-fullstack" }, { id: "pb-quality-in-test", templateKey }).ok).toBe(true);
  for (const id of ownerIds()) clearFailures("playbook", id);
  start = mark();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("shadow mode through the integration run", () => {
  const checks: CheckoutRunner = async () => ({ status: 0, stdout: "", stderr: "", timedOut: false });
  const integrate = async (id: string) => {
    enqueueIntegration(id);
    const fake = owners();
    handOver();
    const outcomes = await runIntegration(PROJECT, { mode: "real", hasScript: () => true, runner: checks, owner: { oneShot: fake.oneShot } });
    return { outcomes, asked: fake.seen.length };
  };

  it("asks the owners even when the review could have been reused, and combines the work", async () => {
    setupRepo();
    git(shared(), "branch", "rf/integration");
    branchWith(BRANCH, { [AUTH]: "export const a = 2;\n" });
    const id = session(recordFor(BRANCH));
    git(shared(), "checkout", "-q", "rf/integration");
    moveBase({ [UNRELATED]: "since\n" });
    git(shared(), "checkout", "-q", defaultBranch());
    const { outcomes, asked } = await integrate(id);
    expect(asked).toBeGreaterThan(0);
    expect(outcomes).toMatchObject([{ result: "merged" }]);
    await expectShadow([]);
  });

  it("reports a conflict in a shared log that the app resolved", async () => {
    setupRepo();
    git(shared(), "branch", "rf/integration");
    branchWith(BRANCH, { "IMPLEMENTATION_PLAN.md": "# Plan\n- [ ] one\n- [ ] from a\n" });
    const id = session(recordFor(BRANCH));
    git(shared(), "checkout", "-q", "rf/integration");
    moveBase({ "IMPLEMENTATION_PLAN.md": "# Plan\n- [ ] one\n- [ ] from b\n" });
    git(shared(), "checkout", "-q", defaultBranch());
    const { outcomes, asked } = await integrate(id);
    expect(asked).toBeGreaterThan(0);
    expect(outcomes).toMatchObject([{ result: "merged" }]);
    const [line] = await shadowLines();
    expect(line.wouldReuse).toBe(false);
    expect(line.reasons).toContain(REASON.conflict);
    expect(line.reasons).toContain(REASON.change);
  });
});

describe("what stands against reuse, the owners asked all the same", () => {
  it("nothing: an unrelated file on the base, and no person's acceptance is needed", async () => {
    await expectAsked(reviewed({ personAccepted: false }), []);
  });

  it("no record", async () => {
    setupRepo();
    branchWith(BRANCH, { [AUTH]: "export const a = 2;\n" });
    const id = session();
    moveBase({ [UNRELATED]: "since\n" });
    await expectAsked({ id, before: git(shared(), "rev-parse", "HEAD") }, [REASON.noRecord]);
  });

  it.each(["commit", "tree", "from"] as const)("a record without its %s", async (field) => {
    await expectAsked(reviewed({ [field]: "" }), [REASON.noRecord]);
  });

  it("work held before, that a person accepted since", async () => {
    const trial = reviewed({ personAccepted: true });
    patchSession(trial.id, { integrationState: { status: "queued", queuedAt: new Date().toISOString(), attempts: 0, personMustAccept: true } as never });
    // Held work is looked at only after a person accepted this commit.
    const { item } = requestDecision({ projectId: PROJECT, dedupeKey: `accept:${trial.id}:t`, title: "t", question: "?", context: "", options: [], ruleId: "owner_review", action: { type: "accept_work", sessionId: trial.id, reviewedCommit: git(shared(), "rev-parse", BRANCH) } });
    answerDecisionItem(item.id, { optionId: "accept", answeredByUserId: "u-admin", answeredAt: new Date().toISOString() });
    transitionSessionStatus(trial.id, "completed", { decisionId: item.id });
    await expectAsked(trial, [REASON.heldBefore]);
  });

  it.each([
    ["a changed blob at the same path", (path: string) => write(path, AUTH, "export const a = 'other';\n")],
    ["a changed mode", (path: string) => void git(path, "update-index", "--chmod=+x", AUTH)],
    ["an added file", (path: string) => write(path, "extra.txt", "extra\n")],
    ["a removed file", (path: string) => void git(path, "rm", "-q", "keep.txt")],
    ["a renamed file", (path: string) => void git(path, "mv", "keep.txt", "kept.txt")]
  ])("%s in the merge", async (name, amend) => {
    const trial = reviewed();
    // The mode is set in the index alone: `git add -A` must not take it back from the file.
    if (name === "a changed mode") git(shared(), "config", "core.fileMode", "false");
    await expectAsked({ ...trial, amend }, [REASON.change]);
  });

  it("a conflict the app resolved, even with the same change", async () => {
    await expectAsked({ ...reviewed(), keptBoth: ["IMPLEMENTATION_PLAN.md"] }, [REASON.conflict]);
  });

  it("an approval from before a later commit", async () => {
    const trial = reviewed();
    git(shared(), "checkout", "-q", BRANCH);
    commitAll(shared(), "after the review");
    git(shared(), "checkout", "-q", defaultBranch());
    await expectAsked(trial, [REASON.parents]);
  });

  it("another tree on the record", async () => {
    await expectAsked(reviewed({ tree: "b".repeat(40) }), [REASON.tree]);
  });

  it("another base with the identical change", async () => {
    setupRepo();
    const first = git(shared(), "rev-parse", "HEAD");
    commitAll(shared(), "nothing");
    branchWith(BRANCH, { [AUTH]: "export const a = 2;\n" });
    const id = session(recordFor(BRANCH, { from: first }));
    moveBase({ [UNRELATED]: "since\n" });
    await expectAsked({ id, before: git(shared(), "rev-parse", "HEAD") }, [REASON.mergeBase]);
  });

  it("a merge that drops the work combined since, with the reviewed tree", async () => {
    const trial = reviewed();
    const make = (path: string) => {
      const commit = git(path, "commit-tree", `${BRANCH}^{tree}`, "-p", trial.before, "-p", BRANCH, "-m", "drops");
      git(path, "checkout", "-q", "--detach", commit);
    };
    await expectAsked({ ...trial, make }, [REASON.change]);
  });

  it("`git merge -s ours` changes nothing, so as today no owner is asked and no line is written", async () => {
    const trial = reviewed();
    const { result, asked } = await review({ ...trial, make: (path) => void git(path, "merge", "-q", "-s", "ours", "--no-ff", "--no-edit", BRANCH) });
    expect({ asked, verdict: result.verdict }).toEqual({ asked: 0, verdict: "pass" });
    expect(await shadowLines()).toEqual([]);
  });

  it.each([
    ["a document", "docs/notes/rule.md", [REASON.baseRuleFile]],
    ["the change log", "docs/security/change-log.md", [REASON.baseRuleFile, REASON.baseOwnerArea]],
    ["a generated index", "docs/decisions/index.md", []],
    ["AGENTS.md", "AGENTS.md", [REASON.baseRuleFile]],
    ["a nested CLAUDE.md", "sub/CLAUDE.md", [REASON.baseRuleFile]],
    // A protected file brings in Security (decision 0060), so it is in an owner's area too.
    ["attributes", "sub/.gitattributes", [REASON.baseRuleFile, REASON.baseProtected, REASON.baseOwnerArea]],
    ["a protected file", PROTECTED, [REASON.baseProtected, REASON.baseOwnerArea]],
    ["an owner's area", "lib/auth/other.ts", [REASON.baseOwnerArea]]
  ])("a base that changed %s", async (_name, file, reasons) => {
    await expectAsked(reviewed({}, { [file]: "# since\n" }), reasons);
  });

  it.each([
    ["an owner that is newly matching", () => ownerIds().filter((id) => id !== securityId())],
    ["an approval by someone who is no owner of it", () => ["someone-else"]]
  ])("%s", async (_name, ids) => {
    const trial = reviewed();
    patchSession(trial.id, { reviewRecord: { ...getSessionById(trial.id)!.reviewRecord!, ownerIds: ids() } });
    await expectAsked(trial, [REASON.otherOwners]);
  });

  it("owners who did not approve", async () => {
    await expectAsked(reviewed({ ownersApproved: false }), [REASON.notApproved]);
  });

  it("owners who approved in another way than this version reviews", async () => {
    await expectAsked(reviewed({ method: undefined }), [REASON.notApproved]);
  });

  it("owners who did not approve, on a base that has not moved", async () => {
    setupRepo();
    branchWith(BRANCH, { [AUTH]: "export const a = 2;\n" });
    const id = session(recordFor(BRANCH, { ownersApproved: false }));
    await expectAsked({ id, before: git(shared(), "rev-parse", "HEAD") }, [REASON.notApproved]);
  });

  it("a protected file a person accepted, on a moved base: the owners are asked; the file waits before main, not here (decision 0066)", async () => {
    const trial = reviewed({ personAccepted: true }, undefined, { [PROTECTED]: "export const t = 2;\n" });
    await expectAsked(trial, [REASON.protectedFile], "pass");
  });

  it("a name git quotes: held as today, without the owners or a line", async () => {
    const trial = reviewed({}, undefined, { 'we"ird.txt': "x\n" });
    const { result, asked } = await review(trial);
    expect({ asked, verdict: result.verdict }).toEqual({ asked: 0, verdict: "hold" });
    expect(await shadowLines()).toEqual([]);
  });
});

describe("git output the shadow check cannot rely on", () => {
  type Result = ReturnType<Git>;
  /** Alters what one of the commands only the shadow check runs answers. */
  const altered = (matches: (args: string[]) => boolean, change: (result: Result) => Result): Git => (args) => (matches(args) ? change(realGit(args)) : realGit(args));
  const command = (name: string) => (args: string[]) => args.includes(name);
  const failed = (result: Result): Result => ({ ...result, status: 1 });
  const out = (edit: (stdout: string) => string) => (result: Result): Result => ({ ...result, stdout: edit(result.stdout) });

  it.each([
    ["the parents cannot be read", command("rev-list"), out(() => "")],
    ["the reviewed tree cannot be read", (args: string[]) => args.at(-1)!.endsWith("^{tree}"), failed],
    ["the merge base cannot be read", command("--all"), failed],
    ["a list fails", command("diff-tree"), failed],
    ["a list is cut", command("diff-tree"), out((text) => text.slice(0, -1))],
    ["a list is empty", command("diff-tree"), out(() => "")],
    ["a list has a field too many", command("diff-tree"), out((text) => `${text}:100644\0`)],
    ["an entry is of an unknown kind", command("diff-tree"), out((text) => text.replace(/ M\0/, " U\0"))],
    ["an entry has no path", command("diff-tree"), out((text) => text.replace(/\0[^\0]+\0$/, "\0\0"))],
    ["an old id is abbreviated", command("diff-tree"), out((text) => text.replace(/^(:\d+ \d+ )([0-9a-f]{7})[0-9a-f]+/, "$1$2"))],
    ["a new id is abbreviated", command("diff-tree"), out((text) => text.replace(/^(:\d+ \d+ [0-9a-f]+ )([0-9a-f]{7})[0-9a-f]+/, "$1$2"))],
    ["a name is not UTF-8", command("diff-tree"), out((text) => text.replace(/\0$/, "\uFFFD\0"))]
  ])("%s", async (_name, matches, change) => {
    await expectAsked({ ...reviewed(), git: altered(matches, change) }, [REASON.unreadable]);
  });

  it("a file's diff cannot be read: held as today, and no reuse reported", async () => {
    const git = altered((args) => args.includes("diff") && args.at(-1) === AUTH, failed);
    await expectAsked({ ...reviewed(), git }, [REASON.unread], "hold");
  });

  it("the base's own change cannot be read", async () => {
    const trial = reviewed();
    const from = getSessionById(trial.id)!.reviewRecord!.from!;
    const git = altered((args) => args.at(-2) === from && args.at(-1) === trial.before, failed);
    await expectAsked({ ...trial, git }, [REASON.unreadable]);
  });

  it("a recorded id that is a name", async () => {
    await expectAsked(reviewed({ commit: BRANCH }), [REASON.unreadable]);
  });

  it.each([
    ["plain values", "EBOOM", "EBOOM"],
    ["a code that is not plain", { path: "lib/auth/secret.ts" }, undefined]
  ])("an error thrown, with %s: the owners are asked and only its name and code are logged", async (_name, code, logged) => {
    const trial = reviewed();
    const git: Git = (args) => {
      if (args.includes("diff-tree")) throw Object.assign(new TypeError(`cannot read lib/auth/secret.ts`), { code });
      return realGit(args);
    };
    const { result, asked } = await review({ ...trial, git });
    expect(asked).toBeGreaterThan(0);
    expect(result.verdict).toBe("pass");
    const extra = logged === undefined ? ["errorName"] : ["errorName", "errorCode"];
    const line = await expectShadow(["could not be checked"], extra);
    expect(line).toMatchObject({ errorName: "TypeError", ...(logged ? { errorCode: logged } : {}) });
  });
});
