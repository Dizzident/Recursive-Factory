import { execFileSync } from "node:child_process";
import { raiseMainDoorQuestions, setGitHubMainForTests } from "@/lib/must-ask/main-door";
import { holdReasonKind } from "@/lib/must-ask/hold-reasons";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** What GitHub says of a commit: that rf/integration has it, unless a test sets something else (tests/git-network.test.ts reads a real one). */
const onGitHub = vi.hoisted(() => ({ answer: "yes" as "yes" | "no" | "left out" | "unreadable", asked: [] as string[] }));
/** Set by a test: the checkout of the merge for its checks fails, as after the owners' review. */
const failMergeCheckout = vi.hoisted(() => ({ on: false }));
vi.mock("@/lib/git-runtime", async (original) => {
  const actual = await original<{ runGit: (input: { args: string[] }) => unknown }>();
  return {
    ...actual,
    runGit: (input: { args: string[] }) => {
      if (failMergeCheckout.on && ["checkout", "--force", "--detach"].every((arg) => input.args.includes(arg))) return { ok: false, error: "git_failure", errorDescription: "the checkout failed in this test" };
      return actual.runGit(input);
    },
    isOnGitHub: ({ commit }: { commit: string }) => {
      onGitHub.asked.push(commit);
      return onGitHub.answer === "unreadable" ? { ok: false, error: "git_failure", errorDescription: "no network" } : { ok: true, value: onGitHub.answer === "left out" ? { leftOut: [".github/workflows/x.yml"] } : onGitHub.answer === "yes" };
    }
  };
});
vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
const agentStart = vi.hoisted(() => vi.fn(async (input: { sessionId: string; message?: string }) => ({ ok: true as const, runtimeSessionId: `rs-${input.sessionId}`, alreadyRunning: false })));
vi.mock("@/lib/claude/background-runtime", async (original) => ({ ...(await original<object>()), startAgentInBackground: agentStart }));

import { runDecisionContinuation } from "@/lib/autonomy/continuations";
import { answerDecision, withdrawDecision } from "@/lib/autonomy/decisions";
import { carryPoints, unansweredPoints } from "@/lib/autonomy/carried-escalations";
import { acceptedBy, ownersOperatorAnswered, personAcceptedCommit, waitsForPerson } from "@/lib/autonomy/who-accepted";
import { checkFinishedTurn, defaultCheckoutRunner, evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import type { CheckoutRunner } from "@/lib/autonomy/finished-work";
import { clearFailures } from "@/lib/autonomy/guards";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { eligibilityOf } from "@/lib/delegate/eligibility";
import { answerIntegrationReview, enqueueIntegration, integrationWorktreePath, MAX_INTEGRATION_RETRIES, runIntegration } from "@/lib/integration";
import { holdForUnanswered, reviewMergedChange, unshownFiles } from "@/lib/integration-review";
import { mayGoToMain } from "@/lib/must-ask/main-door";
import { LOG_PRELUDE } from "@/lib/records/write";
import { getProjectIntegrationState, saveProjectIntegrationState } from "@/lib/integration-state";
import { PUSH_BRANCH_MOVED } from "@/lib/git-network";
import { pushSessionBranch } from "@/lib/git-runtime";
import { getDb } from "@/lib/db/connection";
import { getLogger } from "@/lib/logging/logger";
import { sessionStepSentence } from "@/lib/session-step";
import { ensureDeliveryRun } from "@/lib/workflows/delivery";
import { updateRun } from "@/lib/workflows/store";
import type { IntegrationDeps } from "@/lib/integration";
import { autopilotActorUserId } from "@/lib/autonomy/policy-store";
import { diffHardStopPaths, MAX_REVIEW_PASSES, reviewFinishedWork } from "@/lib/playbooks/owner-review";
import { openMustAsk } from "@/lib/must-ask/gate";
import { isProtectedEffect } from "@/lib/must-ask/protected";
import { MAX_READ_BYTES } from "@/lib/must-ask/read";
import { QUALITY_MANAGER_TEMPLATE } from "@/lib/playbooks/owner-templates";
import { REVIEW_METHOD } from "@/lib/playbooks/review-reuse";
import { DECLARED_LOOSENINGS, declaredItem } from "@/lib/playbooks/weakening-clearance";
import { ensureProjectUnixIdentity, writeDefaultGitIdentity } from "@/lib/project-user-runtime";
import {
  connectGithubForUserOrg,
  createPlaybook,
  CURRENT_DATA_SCHEMA_VERSION,
  answerDecisionItem,
  createSession,
  getAttentionItem,
  getDataSchemaVersionForTests,
  getParentRepositoryByProjectId,
  getSessionById,
  getSystemSettings,
  installOwnerTemplatesForProject,
  integrationHeadKey,
  readMetadataValue,
  inviteUser,
  listAttentionItems,
  listAppLogEntries,
  listAutopilotAudit,
  listPlaybooks,
  listSessionsForProject,
  patchSession,
  recordAgentTurn,
  runDataUpgrades,
  setProjectMaxParallelSessions,
  setSessionPlan,
  transitionSessionStatus,
  integrationOwnerAnswersKey,
  writeMetadataValue,
  setDecisionOutcome
} from "@/lib/mock-db";
import { requestDecision } from "@/lib/autonomy/decisions";
import { ownerMatches, readSessionChange, reviewChangeAsOwner, type OwnerDecisionSummary } from "@/lib/playbooks/owner-review";
import type { AttentionItem, Session, SessionReviewRecord } from "@/lib/types";
import { PROJECT, clearBusyProject, clearQueuedTasks, executingSession, fakeRunner, setPolicy } from "./autonomy-helpers";
import { makePassableTempDir } from "./temp";
import { approve, changes, ownerVerdicts } from "./workflows-helpers";

const shared = () => join(getSystemSettings().sourceCodeRoot, PROJECT, "repo");
const integrationPath = () => integrationWorktreePath(getSystemSettings().sourceCodeRoot, PROJECT);
const defaultBranch = () => getParentRepositoryByProjectId(PROJECT)!.defaultBranch;

// As root (CI) the app runs git as the project's user, so the fixtures belong to that user and the test's own git runs
// as that user too. For any other user nothing here switches or changes owners.
const AS_ROOT = process.getuid?.() === 0;

/** Gives the project's folder under this test's code root to the project's user. */
function handOver() {
  if (!AS_ROOT) return;
  const { uid, gid } = ensureProjectUnixIdentity(PROJECT);
  const folder = join(getSystemSettings().sourceCodeRoot, PROJECT);
  // -h: a link a test made is handed over itself, never what it points to.
  if (existsSync(folder)) execFileSync("chown", ["-R", "-h", `${uid}:${gid}`, folder]);
}

function asProjectUser() {
  if (!AS_ROOT) return {};
  const { uid, gid, homeDir } = ensureProjectUnixIdentity(PROJECT);
  return { uid, gid, env: { ...process.env, HOME: homeDir } };
}

function git(cwd: string, ...args: string[]) {
  handOver();
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.invalid", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...asProjectUser() }).trim();
}

function write(root: string, file: string, content: string) {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), content);
}

const AUTH = "lib/auth/session.ts";
const POLICY = "docs/security/policy.md";
const PROTECTED = "lib/workflows/templates.ts";

function setupRepo() {
  const repo = shared();
  mkdirSync(repo, { recursive: true });
  writeDefaultGitIdentity(ensureProjectUnixIdentity(PROJECT));
  git(repo, "init", "-q", "-b", defaultBranch(), repo);
  write(repo, "package.json", JSON.stringify({ scripts: { typecheck: "x", test: "y" } }));
  write(repo, AUTH, "export const a = 1;\n");
  write(repo, POLICY, "# Policy\nOLD-POLICY\n");
  write(repo, PROTECTED, "export const t = 1;\n");
  write(repo, "IMPLEMENTATION_PLAN.md", "# Plan\n- [ ] one\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "update-ref", `refs/remotes/origin/${defaultBranch()}`, "HEAD");
  return repo;
}

/** A branch with one commit writing `files` on top of `from`, then back to the default branch. */
function branchWith(branch: string, files: Record<string, string>, from = defaultBranch()) {
  const repo = shared();
  git(repo, "checkout", "-q", "-b", branch, from);
  for (const [file, content] of Object.entries(files)) write(repo, file, content);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", `work on ${branch}`);
  git(repo, "checkout", "-q", defaultBranch());
}

let queued = 0;

/** An accepted session on `branch`, queued for integration. */
function queue(branch: string, record?: Partial<SessionReviewRecord>) {
  const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: `Work on ${branch}` });
  setSessionPlan(session.id, "Steps:\n1. Do it");
  patchSession(session.id, { branchName: branch });
  if (record) patchSession(session.id, { reviewRecord: recordFor(branch, record) });
  const decisionId = record?.personAccepted ? answered(session.id, getSessionById(session.id)!.reviewRecord!.commit).id : undefined;
  transitionSessionStatus(session.id, "completed", { decisionId });
  enqueueIntegration(session.id);
  queued += 1;
  patchSession(session.id, { integrationState: { ...getSessionById(session.id)!.integrationState!, queuedAt: new Date(Date.UTC(2030, 0, 1, 0, 0, queued)).toISOString() } });
  return session.id;
}

const OPERATOR = "u-operator";
let questions = 0;
/** A question about this finished work, answered the way `answerDecision` stores it. */
function answered(sessionId: string, reviewedCommit: string | undefined, by = "u-admin", optionId = "accept", more: { ruleId?: string; action?: object; at?: string } = {}) {
  const { item } = requestDecision({
    projectId: PROJECT,
    dedupeKey: `accept:${sessionId}:made-${(questions += 1)}`,
    title: "Review finished work",
    question: "Accept it?",
    context: "",
    options: [{ id: "accept", label: "Accept", description: "" }],
    ruleId: more.ruleId ?? "session_acceptance",
    action: { type: "accept_work", sessionId, reviewedCommit, ...more.action }
  });
  return answerDecisionItem(item.id, { optionId, answeredByUserId: by, answeredAt: more.at ?? new Date().toISOString() })!;
}

function recordFor(branch: string, extra: Partial<SessionReviewRecord> = {}): SessionReviewRecord {
  const repo = shared();
  return {
    commit: git(repo, "rev-parse", branch),
    tree: git(repo, "rev-parse", `${branch}^{tree}`),
    from: git(repo, "merge-base", defaultBranch(), branch),
    ownersApproved: false,
    ownerIds: [],
    method: REVIEW_METHOD,
    personAccepted: false,
    ...extra
  };
}

const ownerIds = () => listPlaybooks({ projectIds: [PROJECT] }).map((playbook) => playbook.id);
const tip = () => git(shared(), "rev-parse", "rf/integration");
const state = (id: string) => getSessionById(id)!.integrationState!;
const openReviews = () => listAttentionItems({ status: "open" }).filter((item) => item.decision?.action.type === "integration_review");
/**
 * The reasons a merge is held for a person, as stored with the hold for the day's one question (decision 0066, "One place
 * for a held merge"), which replaced the separate question about a held merge.
 */
/** The day's one question about work that waits (decision 0066), with main read from the shared checkout as GitHub would say. */
async function dayQuestions(now = new Date()) {
  setGitHubMainForTests(() => ({ ok: true, value: git(shared(), "rev-parse", `refs/remotes/origin/${defaultBranch()}`) }));
  try {
    await raiseMainDoorQuestions(now, { mode: "real" });
  } finally {
    setGitHubMainForTests(undefined);
  }
  return listAttentionItems({ status: "open" }).filter(({ decision }) => decision?.action.type === "record_only" && decision.action.topic === "main_door");
}

/** A held merge answered as the day's one question hands it on (answerMainDoor, lib/must-ask/main-door.ts). */
async function answerHeld(optionId: string, id?: string): Promise<string> {
  const session = id ? getSessionById(id)! : listSessionsForProject(PROJECT).find(({ integrationState }) => integrationState?.status === "awaiting_review" && integrationState.heldTree)!;
  return (await answerIntegrationReview(session.id, session.integrationState!.heldTree!, optionId)).said;
}
/** What the stored reasons of a held merge say: the app's sentence and the owners' words of each. */
const heldText = (id: string) => (getSessionById(id)?.integrationState?.mustAskHeld?.effects ?? []).map(({ what, detail }) => `${what}\n${detail ?? ""}`).join("\n");
const reasonsOf = (id: string) => (getSessionById(id)?.integrationState?.mustAskHeld?.effects ?? []).flatMap((effect) => holdReasonKind(effect) ?? []);

type Verdict = Record<string, unknown> | (() => never);
const APPROVE = { decision: "approve", summary: "Fine.", unnamedLoosenings: [] };
const CHANGES = { decision: "request_changes", summary: "No.", reasons: ["Add the missing check."] };
const ESCALATE = { decision: "escalate", summary: "A person should look.", recommendation: "Look." };

function owners(verdict: Verdict = APPROVE, during?: (input: ClaudeOneShotInput) => void) {
  const seen: ClaudeOneShotInput[] = [];
  const oneShot = async (input: ClaudeOneShotInput) => {
    seen.push(input);
    during?.(input);
    const answer = typeof verdict === "function" ? verdict() : verdict;
    return { ok: true as const, text: JSON.stringify(answer), costUsd: 0.01 };
  };
  return { seen, oneShot };
}

function checks(options: { fail?: boolean; during?: () => void } = {}) {
  const calls: string[] = [];
  const runner: CheckoutRunner = async ({ command, args }) => {
    calls.push(`${command} ${args.join(" ")}`);
    if (args[0] === "test") options.during?.();
    return { status: options.fail && args[0] === "test" ? 1 : 0, stdout: "", stderr: "", timedOut: false };
  };
  return { runner, calls };
}

const holdPath = () => join(getSystemSettings().sourceCodeRoot, PROJECT, "integration-hold");
const attention = (title: string) => listAttentionItems({ status: "open" }).filter((item) => item.projectId === PROJECT && item.title === title);
const MOVE_REFUSED = "Accepted work was not combined: rf/integration could not be moved after the checks";
const NOT_PUSHED = "rf/integration was not pushed: it is not where the checks left it";
const HOLD_FAILED = "Accepted work is waiting: rf/integration could not be held during the merge";
const succeeds = (cwd: string, ...args: string[]) => {
  try {
    git(cwd, ...args);
    return true;
  } catch {
    return false;
  }
};

/** A runner that looks at the repository from inside every check, and fails the one named. */
function watching(look: () => void, failing?: { script: string; timedOut?: boolean }) {
  const seen: string[] = [];
  const runner: CheckoutRunner = async ({ args }) => {
    const script = args.at(-1)!;
    seen.push(script);
    look();
    const fail = script === failing?.script;
    return { status: fail && !failing.timedOut ? 1 : 0, stdout: "", stderr: "", timedOut: fail && Boolean(failing.timedOut) };
  };
  return { runner, seen };
}

/** Every run of the integration: first hand over what the test wrote since its last git command. */
const run = (deps: IntegrationDeps = {}) => {
  handOver();
  return runIntegration(PROJECT, { mode: "real", hasScript: () => true, startAgent: agentStart as never, push: (() => ({ ok: false, error: "git_failure", errorDescription: "not in this test" })) as never, ...deps });
};

/**
 * The protected files of what was combined whose change still waits before main for the person's own yes in the day's
 * question (decision 0066): no acceptance of the finished work, whoever gave it, answers that.
 */
async function waitsBeforeMain(id: string): Promise<string[]> {
  const read = (args: string[]) => defaultCheckoutRunner({ projectId: PROJECT, cwd: shared(), command: "git", args, timeoutMs: 20_000, maxStdoutBytes: MAX_READ_BYTES });
  const open = await openMustAsk({ id, projectId: PROJECT }, read, { from: git(shared(), "rev-parse", defaultBranch()), to: tip() });
  return open.filter(isProtectedEffect).map(({ path }) => path!);
}

beforeEach(() => {
  // A code root of this test's own: the fixtures never touch a configured or shared one.
  const codeRoot = makePassableTempDir("rf-review-code-");
  vi.stubEnv("RF_SOURCE_CODE_ROOT", codeRoot);
  expect(getSystemSettings().sourceCodeRoot).toBe(codeRoot);
  clearBusyProject();
  clearQueuedTasks();
  agentStart.mockClear();
  setProjectMaxParallelSessions(PROJECT, 2);
  installOwnerTemplatesForProject(PROJECT, { enableSchedules: false });
  for (const id of ownerIds()) clearFailures("playbook", id);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("whose acceptance counts at the merge", () => {
  const PLAIN = { [AUTH]: "export const a = 2;\n" };
  const GUARDED = { [PROTECTED]: "export const t = 2;\n" };
  const BEFORE = "2026-12-26T03:15:59.999Z";
  const storedAccount = (id: string) => JSON.parse((getDb().prepare("SELECT json FROM records WHERE type = 'user' AND id = ?").get(id) as { json: string }).json);
  /** Writes the account as stored, past every function that guards it. */
  const setKind = (id: string, kind: string) => void getDb().prepare("UPDATE records SET json = ? WHERE type = 'user' AND id = ?").run(JSON.stringify({ ...storedAccount(id), kind }), id);
  const storedItem = (id: string) => (getDb().prepare("SELECT json FROM records WHERE type = 'attention_item' AND id = ?").get(id) as { json: string }).json;
  const member = (kind = "person") => {
    const { id } = inviteUser(`member-${(questions += 1)}@t.invalid`, "standard");
    setKind(id, kind);
    return id;
  };

  /** Finished work, accepted the way the app does it. */
  async function accepted(by: string, files: Record<string, string> = PLAIN, more: Parameters<typeof answered>[4] = {}, before: Partial<Session> = {}) {
    setupRepo();
    branchWith("rf/session-a", files);
    const { id } = executingSession();
    patchSession(id, { branchName: "rf/session-a", reviewRecord: recordFor("rf/session-a"), ...before });
    const item = answered(id, recordFor("rf/session-a").commit, by, "accept", more);
    const outcome = await runDecisionContinuation(item, item.decision!.options[0], undefined, { id: by, role: "standard" }, { gitMode: "real" });
    expect(outcome).toContain("Work accepted");
    return { id, item, outcome };
  }
  /** Completed by older code, which did not store which answer did it. */
  const withoutCompletion = (id: string) => void getDb().prepare("UPDATE records SET json = json_remove(json, '$.completedByDecisionId') WHERE type = 'session' AND id = ?").run(id);
  /** An owner of the changed file. */
  const asker = () => ownerMatches(PROJECT, [AUTH])[0].playbook.id;
  /** The question of an owner that asked for a person about nothing that needs one. */
  const owned = (commit: string, more: object = {}) => ({ ownerId: asker(), ownerName: "Security", kind: "escalate" as const, text: "OWNER-ASKS.", commit, calledOrdinary: true as const, ...more });
  /** Accepted by older code, which wrote a person's acceptance whoever answered. */
  function acceptedBefore(by: string, files: Record<string, string>, more: Parameters<typeof answered>[4] = {}) {
    setupRepo();
    branchWith("rf/session-a", files);
    const id = queue("rf/session-a");
    patchSession(id, { reviewRecord: recordFor("rf/session-a", { personAccepted: true }) });
    const item = answered(id, recordFor("rf/session-a").commit, by, "accept", more);
    setDecisionOutcome(item.id, "Work accepted; the session is completed and its branch was published for review.");
    withoutCompletion(id);
    return { id, item };
  }
  async function merge(verdict: Verdict = APPROVE) {
    const fake = owners(verdict);
    const main = git(shared(), "rev-parse", "HEAD");
    const [result] = await run({ runner: checks().runner, owner: { oneShot: fake.oneShot } });
    if (result.result === "held") expect(tip()).toBe(main);
    return { result: result.result, asked: fake.seen.length };
  }

  describe("the operator's yes to an owner's own question", () => {
    /** Accepted by the operator; the question showed `points`, and the other owners approved unless `record` says otherwise. */
    async function operatorAnswered(points: (commit: string) => object[], more: { action?: object; files?: Record<string, string>; record?: Partial<SessionReviewRecord> } = {}) {
      setupRepo();
      branchWith("rf/session-a", more.files ?? PLAIN);
      const { id } = executingSession();
      const record = recordFor("rf/session-a", { approvedBy: ownerIds().filter((owner) => owner !== asker()), ...more.record });
      patchSession(id, { branchName: "rf/session-a", reviewRecord: record });
      const item = answered(id, record.commit, OPERATOR, "accept", { ruleId: "owner_review", action: { points: points(record.commit), ...more.action } });
      expect(await runDecisionContinuation(item, item.decision!.options[0], undefined, { id: OPERATOR, role: "standard" }, { gitMode: "real" })).toContain("Work accepted");
      return id;
    }

    it("overrides that owner at the merge, and is recorded as the operator's", async () => {
      const id = await operatorAnswered((commit) => [owned(commit)]);
      expect(getSessionById(id)!.reviewRecord).toMatchObject({ operatorAccepted: true, personAccepted: false });
      expect(await merge(ESCALATE)).toEqual({ result: "merged", asked: 0 });
    });

    it("asks only the owners whose approval was given in another way than now", async () => {
      const files = { ...PLAIN, "docs/architecture/notes.md": "# Notes\n" };
      const others = () => ownerMatches(PROJECT, Object.keys(files)).filter(({ playbook }) => playbook.id !== asker());
      await operatorAnswered((commit) => [owned(commit)], { files, record: { method: undefined } });
      expect(others().length).toBeGreaterThan(0);
      expect(await merge()).toEqual({ result: "merged", asked: others().length });
    });

    it("does not ask the owner the operator answered again", async () => {
      await operatorAnswered((commit) => [owned(commit)], { record: { method: undefined } });
      expect(await merge(ESCALATE)).toEqual({ result: "merged", asked: 0 });
    });

    const other = { waiting: [{ ownerId: "x", ownerName: "Architect", kind: "request", text: "R.", commit: "d".repeat(40) }] };
    it.each<[string, Parameters<typeof operatorAnswered>[0], Parameters<typeof operatorAnswered>[1]?]>([
      ["the question showed none", () => []],
      ["an owner's request for changes is open beside it", (commit) => [owned(commit), owned(commit, { kind: "request", text: "R." })]],
      ["a review could not run", (commit) => [owned(commit), owned(commit, { kind: "unavailable", text: "U." })]],
      ["an earlier request is still open", (commit) => [owned(commit)], { action: other }],
      ["it was about another commit", () => [owned("d".repeat(40))]],
      ["the question had another reason too", (commit) => [owned(commit)], { action: { otherReason: "The agent needs a person." } }],
      ["the merge gives another result", (commit) => [owned(commit)], { record: { tree: "b".repeat(40) } }],
      ["another owner has not approved this commit", (commit) => [owned(commit)], { record: { approvedBy: [] }, files: { ...PLAIN, "docs/architecture/notes.md": "# Notes\n" } }]
    ])("asks the owners when %s", async (_name, points, more) => {
      await operatorAnswered(points, more);
      const { result, asked } = await merge(ESCALATE);
      expect(result).toBe("held");
      expect(asked).toBeGreaterThan(0);
    });

    it.each<[string, object]>([
      ["did not call its question ordinary, also in a question of older code", { calledOrdinary: undefined }],
      ["said it needs a person", { needsPerson: true }]
    // Changed on 2026-12-27 (decision 0066, "The owners first"): the owners look before the person is asked, also here.
    ])("holds the work for a person, after the owners looked, where the owner %s", async (_name, more) => {
      const id = await operatorAnswered((commit) => [owned(commit, more)]);
      expect(await merge(APPROVE)).toMatchObject({ result: "held" });
      expect(reasonsOf(id)).toEqual(["unanswered", "needs_person"]);
    });

    it("never stands in for a point that needs a person, whatever else the point says", async () => {
      const { id } = executingSession();
      const commit = "a".repeat(40);
      const record = { commit, tree: "b".repeat(40), from: "c".repeat(40), ownersApproved: false, ownerIds: [], personAccepted: false, operatorAccepted: true };
      answered(id, commit, OPERATOR, "accept", { action: { points: [owned(commit)] } });
      expect(ownersOperatorAnswered(getSessionById(id)!, record)).toEqual([asker()]);
      answered(id, commit, OPERATOR, "accept", { action: { points: [owned(commit, { needsPerson: true })] }, at: new Date(Date.now() + 1000).toISOString() });
      expect(ownersOperatorAnswered(getSessionById(id)!, record)).toBeUndefined();
    });

    it("does nothing when a delegate gave it", async () => {
      const { id } = executingSession();
      const commit = "a".repeat(40);
      answered(id, commit, member("delegate"), "accept", { action: { points: [owned(commit)] } });
      expect(ownersOperatorAnswered(getSessionById(id)!, { commit, tree: "b".repeat(40), from: "c".repeat(40), ownersApproved: false, ownerIds: [], personAccepted: true, operatorAccepted: true })).toBeUndefined();
    });

    it("leaves a protected file to the person's own yes before main", async () => {
      const id = await operatorAnswered((commit) => [owned(commit)], { files: GUARDED });
      expect(await merge()).toMatchObject({ result: "merged" });
      expect(await waitsBeforeMain(id)).toEqual([PROTECTED]);
    });

    it("asks the owners about a file that cannot be read, and holds", async () => {
      await operatorAnswered((commit) => [owned(commit)], { files: { [AUTH]: "export const a = 2; // \u0000\n" } });
      const { result, asked } = await merge();
      expect(result).toBe("held");
      expect(asked).toBeGreaterThan(0);
    });
  });

  it("asks the owners after the operator's yes to work an owner did not approve, and holds what they leave to a person", async () => {
    const { id } = await accepted(OPERATOR);
    expect(getSessionById(id)!.reviewRecord).toMatchObject({ operatorAccepted: true, personAccepted: false });
    const { result, asked } = await merge(ESCALATE);
    expect(result).toBe("held");
    expect(asked).toBeGreaterThan(0);
  });

  describe("an answer given after the session was completed", () => {
    const HELD = { integrationState: { status: "changes_requested" as const, attempts: 1, queuedAt: "2030-01-01T00:00:00.000Z", updatedAt: "2030-01-01T00:00:00.000Z", personMustAccept: true } };
    const later = () => new Date(Date.now() + 60_000).toISOString();
    const OTHER = "e".repeat(40);

    it.each<[string, string, string, string | undefined]>([
      ["the operator's stop to an older question", OPERATOR, "stop", OTHER],
      ["a person's yes to a question about another commit", "u-admin", "accept", OTHER],
      ["a person's yes to an older question about this commit", "u-admin", "accept", undefined]
    ])("lifts no hold of work the operator accepted: %s", async (_name, by, option, commit) => {
      const { id } = await accepted(OPERATOR, PLAIN, {}, HELD);
      answered(id, commit ?? recordFor("rf/session-a").commit, by, option, { at: later() });
      // The owners look first since decision 0066; what holds it is that it needs a person's yes.
      expect(await merge()).toMatchObject({ result: "held" });
      expect(reasonsOf(id)).toEqual(["needs_person"]);
    });

    it.each(["accept", "stop", "keep_going"])("takes nothing from a person's yes: the operator's %s", async (option) => {
      const { id } = await accepted("u-admin", PLAIN);
      answered(id, recordFor("rf/session-a").commit, OPERATOR, option, { at: later() });
      expect(await merge(ESCALATE)).toEqual({ result: "merged", asked: 0 });
    });

    it.each(["stop", "accept"])("is known by its outcome where older code completed the session: %s", async (option) => {
      const { id } = acceptedBefore(OPERATOR, PLAIN);
      patchSession(id, { integrationState: { ...state(id), personMustAccept: true } });
      const item = answered(id, recordFor("rf/session-a").commit, "u-admin", option, { at: later() });
      setDecisionOutcome(item.id, "The session is no longer executing; nothing to do.");
      // The owners look first since decision 0066; what holds it is that it needs a person's yes.
      expect(await merge()).toMatchObject({ result: "held" });
      expect(reasonsOf(id)).toEqual(["needs_person"]);
    });

    it("is not looked for when the app itself completed the session after an earlier yes", async () => {
      const { id } = await accepted("u-admin", PLAIN);
      transitionSessionStatus(id, "executing");
      expect(getSessionById(id)!.completedByDecisionId).toBeUndefined();
      transitionSessionStatus(id, "completed");
      expect(getSessionById(id)!.completedByDecisionId).toBeNull();
      // The owners are asked, as for work nobody accepted.
      expect(await merge(ESCALATE)).toMatchObject({ result: "held" });
    });

    it("the yes that completed it counts only for the commit it was about", async () => {
      const { id } = await accepted("u-admin", PLAIN, {}, HELD);
      git(shared(), "checkout", "-q", "rf/session-a");
      write(shared(), "lib/auth/later.ts", "export {};\n");
      git(shared(), "add", "-A");
      git(shared(), "commit", "-q", "-m", "after the yes");
      git(shared(), "checkout", "-q", defaultBranch());
      // The owners look first since decision 0066; what holds it is that it needs a person's yes.
      expect(await merge()).toMatchObject({ result: "held" });
      expect(reasonsOf(id)).toEqual(["needs_person"]);
      expect(getSessionById(id)!.status).toBe("completed");
    });
  });

  it.each([["the operator", OPERATOR], ["nobody", undefined]])("asks the owners about work accepted during a recheck by %s, although they approved it", async (_name, by) => {
    setupRepo();
    branchWith("rf/session-a", PLAIN);
    const { id } = executingSession();
    const record = recordFor("rf/session-a", { ownersApproved: true, ownerIds: ownerIds(), acceptedDuringRecheck: true, ...(by ? { operatorAccepted: true } : {}) });
    patchSession(id, { branchName: "rf/session-a", reviewRecord: record });
    const decisionId = by && answered(id, record.commit, by).id;
    transitionSessionStatus(id, "completed", { decisionId });
    enqueueIntegration(id);
    const { result, asked } = await merge(ESCALATE);
    expect(result).toBe("held");
    expect(asked).toBeGreaterThan(0);
  });

  it("asks the owners about a protected file a person accepted while the commit was reviewed again, and leaves it to the person's yes before main", async () => {
    setupRepo();
    branchWith("rf/session-a", GUARDED);
    const { id } = executingSession();
    const record = recordFor("rf/session-a", { ownersApproved: true, ownerIds: ownerIds(), acceptedDuringRecheck: true, personAccepted: true });
    patchSession(id, { branchName: "rf/session-a", reviewRecord: record });
    transitionSessionStatus(id, "completed", { decisionId: answered(id, record.commit, "u-admin").id });
    enqueueIntegration(id);
    const { result, asked } = await merge();
    expect(result).toBe("merged");
    expect(asked).toBeGreaterThan(0);
    expect(await waitsBeforeMain(id)).toEqual([PROTECTED]);
  });

  it("counts a person's yes as before, for a protected file too, which still waits for the person's own yes before main", async () => {
    const { id } = await accepted("u-admin", GUARDED);
    expect(getSessionById(id)!.reviewRecord).toMatchObject({ personAccepted: true });
    expect(getSessionById(id)!.reviewRecord!.operatorAccepted).toBeUndefined();
    expect(await merge()).toEqual({ result: "merged", asked: 0 });
    // Accepting the work is not the yes to the protected file (decision 0066).
    expect(await waitsBeforeMain(id)).toEqual([PROTECTED]);
  });

  it("asks the owners about a protected file the operator accepted, and leaves it to the person's yes before main", async () => {
    const { id } = await accepted(OPERATOR, GUARDED);
    const { result, asked } = await merge();
    expect(result).toBe("merged");
    expect(asked).toBeGreaterThan(0);
    expect(await waitsBeforeMain(id)).toEqual([PROTECTED]);
  });

  it("asks the owners again when the result is not the one the operator accepted", async () => {
    const { id } = await accepted(OPERATOR);
    patchSession(id, { reviewRecord: { ...getSessionById(id)!.reviewRecord!, tree: "b".repeat(40) } });
    const { result, asked } = await merge(ESCALATE);
    expect(result).toBe("held");
    expect(asked).toBeGreaterThan(0);
  });

  it.each(["delegate", "operator-by-hand"])("keeps no acceptance of an account that is a %s's", async (kind) => {
    const { id } = await accepted(member(kind), PLAIN);
    expect(getSessionById(id)!.reviewRecord).toMatchObject({ personAccepted: false });
    expect(getSessionById(id)!.reviewRecord!.operatorAccepted).toBeUndefined();
    expect(await merge(ESCALATE)).toMatchObject({ result: "held" });
  });

  describe("a question that needs a person", () => {
    const point = { ownerId: "o", ownerName: "Security", kind: "escalate" as const, text: "NEEDS-PERSON.", needsPerson: true as const };
    const cases: Array<[string, Parameters<typeof answered>[4], string]> = [
      ["about a hard stop", { ruleId: "hard_stop:human_request", action: { otherReason: "THE-AGENT-ASKED" } }, "THE-AGENT-ASKED"],
      ["about a weakened policy", { action: { weakenings: ["docs/security/policy.md"] } }, "docs/security/policy.md"],
      ["about instructions to planners and builders", { action: { instructionVersions: ["v1"], otherReason: "INSTRUCTIONS" } }, "INSTRUCTIONS"],
      ["whose Security review found a weakening", { action: { securityReview: [{ ownerId: "o", decision: "escalate", files: [], weakened: ["docs/security/hosts.md"] }] } }, "docs/security/hosts.md"],
      ["with an owner's point that needs one", { action: { points: [point] } }, "NEEDS-PERSON."]
    ];

    it.each(cases)("%s stays open after the operator's yes, and holds the merge", async (_name, more, text) => {
      const { id, outcome } = await accepted(OPERATOR, PLAIN, more);
      expect(outcome).toContain("needs a person");
      expect(getSessionById(id)!.carriedEscalations).toMatchObject([{ needsPerson: true, text: expect.stringContaining(text) }]);
      // The owners look first since decision 0066; the unanswered point is a reason of the hold, with its words in the details.
      expect(await merge()).toMatchObject({ result: "held" });
      expect(reasonsOf(id)).toContain("unanswered");
      expect(state(id).mustAskHeld!.effects.find(({ key }) => key === "held:unanswered")!.detail).toContain(text);
    });

    it.each(cases)("%s holds the merge when older code stored the operator's yes as a person's", async (_name, more) => {
      const { id } = acceptedBefore(OPERATOR, PLAIN, more);
      expect(await merge()).toMatchObject({ result: "held" });
      expect(reasonsOf(id)).toContain("needs_person");
    });

    it.each(cases)("%s is settled by a person's yes", async (_name, more) => {
      const { id, outcome } = await accepted("u-admin", PLAIN, more);
      expect(outcome).not.toContain("needs a person");
      expect(getSessionById(id)!.carriedEscalations).toBeUndefined();
      expect(await merge()).toEqual({ result: "merged", asked: 0 });
    });

    it("is not settled by the operator's note to the agent, nor twice by its yes, but by a person's", async () => {
      const { id } = executingSession();
      const say = async (by: string, optionId: string, action: object) => {
        if (getSessionById(id)!.status !== "executing") transitionSessionStatus(id, "executing");
        const item = answered(id, "a".repeat(40), by, optionId, { action });
        await runDecisionContinuation(item, { id: optionId, label: "", description: "" }, "note", { id: by, role: "standard" }, { gitMode: "real" });
        return getSessionById(id)!.carriedEscalations ?? [];
      };
      const [entry] = await say(OPERATOR, "keep_going", { points: [point] });
      expect(entry).toMatchObject({ text: "NEEDS-PERSON.", needsPerson: true });
      const { id: _id, at: _at, ...shown } = entry;
      const question = { escalations: [entry.id], points: [], waiting: [shown] };
      expect(await say(OPERATOR, "accept", question)).toEqual([entry]);
      expect(holdForUnanswered(getSessionById(id)!)).toBeDefined();
      expect(await say("u-admin", "accept", question)).toEqual([]);
    });

    it("is accepted by nobody after the operator's yes, and what it showed counts as unanswered", async () => {
      const commit = "a".repeat(40);
      const record = { commit, tree: "b".repeat(40), from: "c".repeat(40), ownersApproved: false, ownerIds: [], personAccepted: true };
      const { id } = executingSession();
      setDecisionOutcome(answered(id, commit, OPERATOR, "accept", { action: { points: [point] } }).id, "Work accepted; done.");
      expect(acceptedBy(getSessionById(id)!, record)).toBeUndefined();
      expect(unansweredPoints(id, [point], commit)).toMatchObject([{ text: "NEEDS-PERSON." }]);
      const later = answered(id, commit, "u-admin", "accept", { action: { points: [point] }, at: new Date(Date.now() + 1000).toISOString() });
      expect(acceptedBy(getSessionById(id)!, record)).toBe("person");
      expect(unansweredPoints(id, [point], commit)).toHaveLength(1);
      setDecisionOutcome(later.id, "Work accepted; done.");
      expect(unansweredPoints(id, [point], commit)).toEqual([]);
    });

    it("asks for nothing more when the operator only sent a note about a hard stop the app finds again", async () => {
      const { id } = executingSession();
      const item = answered(id, "a".repeat(40), OPERATOR, "keep_going", { ruleId: "hard_stop:human_request", action: { otherReason: "STOP" } });
      await runDecisionContinuation(item, { id: "keep_going", label: "", description: "" }, "note", { id: OPERATOR, role: "standard" }, { gitMode: "real" });
      expect(getSessionById(id)!.carriedEscalations).toBeUndefined();
    });

    it("stays open in an older hard stop question when the operator accepts a newer one", async () => {
      const { id } = executingSession();
      const older = requestDecision({ projectId: PROJECT, dedupeKey: `accept:${id}:older`, title: "Older", question: "?", context: "", options: [], ruleId: "hard_stop:human_request", action: { type: "accept_work", sessionId: id, reviewedCommit: "a".repeat(40), points: [], otherReason: "OLDER-STOP" } }).item;
      const item = answered(id, "a".repeat(40), OPERATOR, "accept", { action: { points: [], otherReason: "OLDER-STOP" } });
      await runDecisionContinuation(item, item.decision!.options[0], undefined, { id: OPERATOR, role: "standard" }, { gitMode: "real" });
      expect(getAttentionItem(older.id)!.status).toBe("open");
      expect(getSessionById(id)!.carriedEscalations).toMatchObject([{ needsPerson: true, text: expect.stringContaining("OLDER-STOP") }]);
    });
  });

  describe("work that was held or sent back before", () => {
    const HELD = { integrationState: { status: "changes_requested" as const, attempts: 1, queuedAt: "2030-01-01T00:00:00.000Z", updatedAt: "2030-01-01T00:00:00.000Z", personMustAccept: true } };

    it("keeps what only a new yes of a person lifts", async () => {
      const { id } = await accepted(OPERATOR, PLAIN, {}, { integrationState: { ...HELD.integrationState, reacceptanceRequired: true } });
      expect(state(id).reacceptanceRequired).toBe(true);
      // The owners look first since decision 0066; only a person's yes to a question that says it was kept out lifts it.
      expect(await merge()).toMatchObject({ result: "held" });
      expect(reasonsOf(id)).toContain("kept_out");
    });

    it("is not combined because someone completed the session on its page", async () => {
      setupRepo();
      branchWith("rf/session-a", PLAIN);
      const id = queue("rf/session-a");
      patchSession(id, { integrationState: { ...state(id), personMustAccept: true } });
      expect(await merge()).toMatchObject({ result: "held" });
      expect(reasonsOf(id)).toEqual(["needs_person"]);
    });

    it("still waits for a person after the operator's yes", async () => {
      const { id } = await accepted(OPERATOR, PLAIN, {}, HELD);
      expect(await merge()).toMatchObject({ result: "held" });
      expect(reasonsOf(id)).toEqual(["needs_person"]);
    });

    // Changed on 2026-12-27 (decision 0066, "One place for a held merge"): no question of its own; the day's one question
    // shows each reason, and never asks for a merge by hand.
    it("gives a reason that agrees with the question when it changes a protected file, and never asks for a merge by hand", async () => {
      const { id } = await accepted(OPERATOR, GUARDED, {}, HELD);
      expect(await merge()).toMatchObject({ result: "held" });
      expect(openReviews()).toEqual([]);
      expect(reasonsOf(id)).toEqual(["needs_person"]);
      const effects = state(id).mustAskHeld!.effects;
      // The protected file itself waits before main, where the day's question asks about it again.
      expect(effects.map(({ key }) => key)).toEqual(["held:needs_person"]);
      expect(effects.map(({ what }) => what).join("\n")).not.toMatch(/by hand|merged_by_hand|terminal|revert/i);
    });

    it("leaves the recorded position of rf/integration alone when work that was never held had nothing to combine", async () => {
      const { id } = await accepted("u-admin", PLAIN);
      git(shared(), "branch", "rf/integration", "rf/session-a");
      const at = "c".repeat(40);
      writeMetadataValue(integrationHeadKey(PROJECT), at);
      expect(await merge()).toMatchObject({ result: "merged" });
      expect(state(id)).toMatchObject({ status: "merged" });
      expect(state(id).mergedCommit).toBeUndefined();
      expect(readMetadataValue(integrationHeadKey(PROJECT))).toBe(at);
    });

    it("waits for a person when neither the question's commit nor the one being combined is known", async () => {
      const { id } = await accepted("u-admin", PLAIN, {}, HELD);
      getDb().prepare("UPDATE records SET json = json_remove(json, '$.decision.action.reviewedCommit') WHERE json_extract(json, '$.decision.action.sessionId') = ?").run(id);
      const session = getSessionById(id)!;
      expect(waitsForPerson(session, true, undefined)).toBe(true);
      expect(waitsForPerson(session, false, undefined)).toBe(false);
    });

    it("is reviewed again and combined after a person's yes", async () => {
      const { id } = await accepted("u-admin", PLAIN, {}, { integrationState: { ...HELD.integrationState, reacceptanceRequired: true } });
      expect(state(id).reacceptanceRequired).toBeUndefined();
      const { result, asked } = await merge();
      expect(result).toBe("merged");
      expect(asked).toBeGreaterThan(0);
    });

    describe("whose branch is in rf/integration already", () => {
      const OWN = { ...GUARDED, "lib/auth/added.ts": "export {};\n" };
      /** Combines the branch outside the app, as an agent or somebody on the server could. */
      const byHand = (...how: string[]) => {
        const repo = shared();
        if (!succeeds(repo, "rev-parse", "--verify", "refs/heads/rf/integration")) git(repo, "branch", "rf/integration", defaultBranch());
        git(repo, "checkout", "-q", "rf/integration");
        git(repo, "merge", "-q", "--no-edit", ...(how.length ? how : ["--no-ff"]), "rf/session-a");
        const made = git(repo, "rev-parse", "HEAD");
        git(repo, "checkout", "-q", defaultBranch());
        return made;
      };
      /** One more commit on rf/integration by hand. */
      const onTop = (change: () => void) => {
        git(shared(), "checkout", "-q", "rf/integration");
        change();
        git(shared(), "checkout", "-q", defaultBranch());
        return tip();
      };
      const plainCommit = () => onTop(() => {
        write(shared(), "later.txt", "later\n");
        git(shared(), "add", "-A");
        git(shared(), "commit", "-q", "-m", "later");
      });
      const attempt = async () => {
        const fake = owners(ESCALATE);
        const [{ result }] = await run({ runner: checks().runner, owner: { oneShot: fake.oneShot } });
        return { result, asked: fake.seen.length };
      };
      beforeEach(() => {
        Object.assign(onGitHub, { answer: "yes", asked: [] });
        connectGithubForUserOrg({ userId: autopilotActorUserId(PROJECT)!, githubOrg: getParentRepositoryByProjectId(PROJECT)!.githubOrg, accessToken: "token" });
      });
      const stays = async (id: string, why: string) => {
        const before = tip();
        expect(await attempt()).toEqual({ result: "held", asked: 0 });
        expect(openReviews()[0].detail).toContain(why);
        // Not a question the delegate's trial is given, as the app really asks it.
        expect(eligibilityOf(openReviews()[0])).toEqual({ offered: false, why: "kind" });
        expect(state(id)).toMatchObject({ status: "awaiting_review", personMustAccept: true });
        expect(state(id).mergedCommit).toBeUndefined();
        expect(tip()).toBe(before);
      };

      it("ends as merged after a person's yes, with the commit that brought it in, and asks nobody", async () => {
        const { id } = await accepted("u-admin", OWN, {}, HELD);
        const made = byHand();
        const head = plainCommit();
        writeMetadataValue(integrationHeadKey(PROJECT), "UNTOUCHED");
        expect(await attempt()).toEqual({ result: "merged", asked: 0 });
        expect(state(id)).toMatchObject({ status: "merged", mergedCommit: made });
        expect(state(id).personMustAccept).toBeUndefined();
        expect(openReviews()).toEqual([]);
        expect(tip()).toBe(head);
        // rf/integration is not where a merge of the app's left it.
        expect(getDb().prepare("SELECT value FROM metadata WHERE key = ?").get(integrationHeadKey(PROJECT))).toEqual({ value: "UNTOUCHED" });
        expect(getProjectIntegrationState(PROJECT).mergedSessionIds).toContain(id);
        expect(listAutopilotAudit(PROJECT).filter((entry) => entry.summary === `${id} was in rf/integration already`)).toMatchObject([{ outcome: expect.stringContaining(made.slice(0, 8)) }]);
      });

      it("writes its records commit on top of the one of a later merge; the door refuses the merge made by hand and lets the app's commits after it go", async () => {
        const { id } = await accepted("u-admin", { "lib/held.ts": "export const held = 1;\n" }, {}, HELD);
        // The project keeps the app's log, so each merge of the app ends in a records commit (lib/records/write.ts).
        git(shared(), "branch", "rf/integration", defaultBranch());
        const base = onTop(() => {
          write(shared(), "docs/records/change-log.md", LOG_PRELUDE);
          git(shared(), "add", "-A");
          git(shared(), "commit", "-q", "-m", "the app's log");
        });
        const made = byHand();
        // Another session's work, combined by the app before the held work is looked at again.
        branchWith("rf/session-b", { "lib/other.ts": "export const other = 1;\n" });
        const b = queue("rf/session-b");
        patchSession(b, { integrationState: { ...state(b), queuedAt: "2020-01-01T00:00:00.000Z" } });
        const out = await run({ runner: checks().runner, owner: { oneShot: owners(APPROVE).oneShot } });
        expect(out).toEqual([
          { sessionId: b, result: "merged" },
          { sessionId: id, result: "merged" }
        ]);
        expect(state(id)).toMatchObject({ status: "merged", mergedCommit: made });
        const merged = state(b).mergedCommit!;
        const [first, second] = [listAppLogEntries(PROJECT).find((entry) => entry.sessionId === b)!.recordCommit!, tip()];
        expect(git(shared(), "rev-parse", `${first}^`)).toBe(merged);
        // Nothing was combined for the held work: its records commit sits on the other merge's.
        expect(git(shared(), "rev-parse", `${second}^`)).toBe(first);
        expect(listAppLogEntries(PROJECT).find((entry) => entry.sessionId === id)).toMatchObject({ recordCommit: second });
        const door = (commit: string, main: string) => mayGoToMain({ projectId: PROJECT, commit, main }, { mode: "real" });
        // The merge made by hand is not one the app made, although it ended the held work as merged.
        expect(state(id).mergeMadeByApp).toBe(false);
        expect(await door(second, base)).toMatchObject({ allowed: false, reasons: [expect.stringContaining(`not a merge, revert or records commit the app recorded: ${made.slice(0, 12)}.`)] });
        // Once main is past it, the app's commits after it go.
        expect(await door(second, first)).toMatchObject({ allowed: true, reasons: [] });
      });

      it.each<[string, boolean]>([
        ["exactly", false],
        ["with something added in the merge itself", true]
      ])("ends as merged when a merge made by hand %s brought it in, and the door refuses that merge", async (_name, added) => {
        const { id } = await accepted("u-admin", { "lib/held.ts": "export const held = 1;\n" }, {}, HELD);
        const base = git(shared(), "rev-parse", defaultBranch());
        if (!succeeds(shared(), "rev-parse", "--verify", "refs/heads/rf/integration")) git(shared(), "branch", "rf/integration", defaultBranch());
        const made = added
          ? onTop(() => {
              git(shared(), "merge", "-q", "--no-ff", "--no-commit", "rf/session-a");
              write(shared(), "lib/extra.ts", "export const extra = 1;\n");
              git(shared(), "add", "-A");
              git(shared(), "commit", "-q", "--no-edit");
            })
          : byHand();
        if (added) expect(git(shared(), "show", "--format=", "--name-only", "--first-parent", made)).toContain("lib/extra.ts");
        expect(await attempt()).toEqual({ result: "merged", asked: 0 });
        expect(state(id)).toMatchObject({ status: "merged", mergedCommit: made, mergeMadeByApp: false });
        const verdict = await mayGoToMain({ projectId: PROJECT, commit: tip(), main: base }, { mode: "real" });
        expect(verdict.allowed).toBe(false);
        expect(verdict.reasons[0]).toContain(made.slice(0, 12));
      });

      // Joined with the daily question (6e16c717): held work stays out of main also inside other work, the app's own merge
      // of it included (decision 0066, "Held work carried in by other work"); the stricter meaning is kept.
      it("lets the app's own merge of another session that brought it in be combined, and the door refuses it while the held work waits", async () => {
        const { id } = await accepted("u-admin", { "lib/held.ts": "export const held = 1;\n" }, {}, HELD);
        const base = git(shared(), "rev-parse", defaultBranch());
        // Another session's branch holds the held work and more; the app combines it first.
        branchWith("rf/session-b", { "lib/other.ts": "export const other = 1;\n" }, "rf/session-a");
        const b = queue("rf/session-b");
        patchSession(b, { integrationState: { ...state(b), queuedAt: "2020-01-01T00:00:00.000Z" } });
        const out = await run({ runner: checks().runner, owner: { oneShot: owners(APPROVE).oneShot } });
        // The held work itself is not counted as merged by another session's merge (`whatBroughtIn`); it waits for a person.
        expect(out).toEqual([
          { sessionId: b, result: "merged" },
          { sessionId: id, result: "held" }
        ]);
        expect(state(b)).toMatchObject({ status: "merged", mergeMadeByApp: true });
        expect(state(id).message).toContain(`is the one of ${b}`);
        expect(await mayGoToMain({ projectId: PROJECT, commit: tip(), main: base }, { mode: "real" })).toMatchObject({ allowed: false, reasons: ["It holds work that is still asked about or reviewed."] });
      });

      it("records nothing as the app's own when no records commit is made, in a project that keeps no log, and the door refuses an agent's commit of records files on top", async () => {
        const { id } = await accepted("u-admin", { "lib/held.ts": "export const held = 1;\n" }, {}, HELD);
        const base = git(shared(), "rev-parse", defaultBranch());
        const made = byHand();
        const parked = state(id);
        patchSession(id, { integrationState: { ...parked, status: "changes_requested" } });
        branchWith("rf/session-b", { "lib/other.ts": "export const other = 1;\n" });
        const b = queue("rf/session-b");
        expect(await run({ runner: checks().runner, owner: { oneShot: owners(APPROVE).oneShot } })).toEqual([{ sessionId: b, result: "merged" }]);
        expect(tip()).toBe(state(b).mergedCommit);
        // An agent adds a file to the records folder on top of the app's merge.
        const worktree = integrationPath();
        write(worktree, "docs/records/forged.md", "- an entry the app never wrote\n");
        git(worktree, "add", "-A");
        git(worktree, "commit", "-q", "-m", "records");
        const forged = tip();
        patchSession(id, { integrationState: parked });
        expect(await run({ runner: checks().runner, owner: { oneShot: owners(ESCALATE).oneShot } })).toEqual([{ sessionId: id, result: "merged" }]);
        expect(tip()).toBe(forged);
        const own = listAppLogEntries(PROJECT).filter((entry) => entry.sessionId === id);
        expect(own).toEqual([expect.objectContaining({ status: "database_only", head: forged })]);
        expect(own[0].appCommit).toBeUndefined();
        const door = (commit: string) => mayGoToMain({ projectId: PROJECT, commit, main: base }, { mode: "real" });
        // The merge made by hand before it is refused too.
        expect((await door(forged)).reasons[0]).toContain(`2 steps since main are not a merge, revert or records commit the app recorded: ${made.slice(0, 12)}, ${forged.slice(0, 12)}.`);
        branchWith("rf/session-c", { "lib/third.ts": "export const third = 1;\n" });
        const c = queue("rf/session-c");
        expect(await run({ runner: checks().runner, owner: { oneShot: owners(APPROVE).oneShot } })).toEqual([{ sessionId: c, result: "merged" }]);
        expect((await door(tip())).reasons[0]).toContain(forged.slice(0, 12));
      });

      it("records nothing as the app's own when an agent's commit on top made the records fail, and the door keeps refusing it and what follows", async () => {
        const { id } = await accepted("u-admin", { "lib/held.ts": "export const held = 1;\n" }, {}, HELD);
        git(shared(), "branch", "rf/integration", defaultBranch());
        const base = onTop(() => {
          write(shared(), "docs/records/change-log.md", LOG_PRELUDE);
          git(shared(), "add", "-A");
          git(shared(), "commit", "-q", "-m", "the app's log");
        });
        const made = byHand();
        // The held work waits while another session's work is combined by the app.
        const parked = state(id);
        patchSession(id, { integrationState: { ...parked, status: "changes_requested" } });
        branchWith("rf/session-b", { "lib/other.ts": "export const other = 1;\n" });
        const b = queue("rf/session-b");
        expect(await run({ runner: checks().runner, owner: { oneShot: owners(APPROVE).oneShot } })).toEqual([{ sessionId: b, result: "merged" }]);
        // An agent puts a commit on the app's records commit that turns the log into a link, so no records commit can be made.
        // The app's integration worktree has rf/integration checked out now.
        const worktree = integrationPath();
        rmSync(join(worktree, "docs/records/change-log.md"));
        symlinkSync("../../lib/held.ts", join(worktree, "docs/records/change-log.md"));
        git(worktree, "add", "-A");
        git(worktree, "commit", "-q", "-m", "records");
        const forged = tip();
        patchSession(id, { integrationState: parked });
        expect(await run({ runner: checks().runner, owner: { oneShot: owners(ESCALATE).oneShot } })).toEqual([{ sessionId: id, result: "merged" }]);
        expect(tip()).toBe(forged);
        const own = listAppLogEntries(PROJECT).filter((entry) => entry.sessionId === id);
        expect(own.length).toBeGreaterThan(0);
        expect(own.every((entry) => entry.head === forged && entry.appCommit === undefined && entry.recordCommit === undefined)).toBe(true);
        const door = (commit: string) => mayGoToMain({ projectId: PROJECT, commit, main: base }, { mode: "real" });
        // The merge made by hand before it is refused too.
        expect((await door(forged)).reasons[0]).toContain(`2 steps since main are not a merge, revert or records commit the app recorded: ${made.slice(0, 12)}, ${forged.slice(0, 12)}.`);
        // Work the app combines after it does not make it pass.
        branchWith("rf/session-c", { "lib/third.ts": "export const third = 1;\n" });
        const c = queue("rf/session-c");
        expect(await run({ runner: checks().runner, owner: { oneShot: owners(APPROVE).oneShot } })).toEqual([{ sessionId: c, result: "merged" }]);
        const verdict = await door(tip());
        expect(verdict.allowed).toBe(false);
        expect(verdict.reasons[0]).toContain(forged.slice(0, 12));
      });

      it.each<[string, () => void, string]>([
        ["does not have that merge", () => void (onGitHub.answer = "no"), "rf/integration on GitHub does not have the commit"],
        ["has only a copy of it", () => void (onGitHub.answer = "left out"), "without .github/workflows/x.yml, which the app does not push and the operator applies to main (this clears once rf/integration on GitHub has them)"],
        ["cannot be read", () => void (onGitHub.answer = "unreadable"), "could not read rf/integration on GitHub"],
        ["is not connected", () => void getDb().prepare("DELETE FROM records WHERE type = 'github_authorization'").run(), "it has no GitHub connection"]
      ])("stays held while GitHub %s, and says so", async (_name, change, why) => {
        const { id } = await accepted("u-admin", OWN, {}, HELD);
        const made = byHand();
        change();
        await stays(id, why);
        expect(onGitHub.asked[0] ?? made).toBe(made);
        expect(openReviews()[0].detail).toContain("so the work is not counted as merged");
        expect(openReviews()[0].decision!.options.map((option) => option.id)).toEqual(["send_back", "keep_out"]);
      });

      it("leaves the commit a push goes by where the app's last own merge put it", async () => {
        await accepted("u-admin", OWN, {}, HELD);
        byHand();
        plainCommit();
        const own = git(shared(), "rev-parse", defaultBranch());
        saveProjectIntegrationState(PROJECT, { ...getProjectIntegrationState(PROJECT), head: own });
        const push = vi.fn();
        expect((await run({ runner: checks().runner, push: push as never }))[0]).toMatchObject({ result: "merged" });
        expect(getProjectIntegrationState(PROJECT)).toMatchObject({ head: own, status: "attention" });
        expect(push).not.toHaveBeenCalled();
      });

      it("counts a merge by hand that resolved a conflict", async () => {
        const { id } = await accepted("u-admin", { [AUTH]: "export const a = 'MINE';\n" }, {}, HELD);
        git(shared(), "branch", "rf/integration", defaultBranch());
        onTop(() => {
          write(shared(), AUTH, "export const a = 'THEIRS';\n");
          git(shared(), "commit", "-q", "-a", "-m", "theirs");
          expect(succeeds(shared(), "merge", "--no-ff", "rf/session-a")).toBe(false);
          write(shared(), AUTH, "export const a = 'BOTH';\n");
          git(shared(), "commit", "-q", "-a", "--no-edit");
        });
        expect(await attempt()).toMatchObject({ result: "merged" });
        expect(state(id).mergedCommit).toBe(tip());
      });

      it.each(["the operator's yes", "a completion on the session's page", "a completion older code stored without its answer"])("still waits for a person after %s", async (by) => {
        const { id, item } = await accepted(by === "the operator's yes" ? OPERATOR : "u-admin", OWN, {}, HELD);
        if (by !== "the operator's yes") getDb().prepare("DELETE FROM records WHERE id = ?").run(item.id);
        if (by.includes("page")) getDb().prepare("UPDATE records SET json = json_set(json, '$.completedByDecisionId', null) WHERE id = ?").run(id);
        if (by.includes("older")) withoutCompletion(id);
        byHand();
        expect(personAcceptedCommit(getSessionById(id)!, git(shared(), "rev-parse", "rf/session-a"))).toBe(false);
        await stays(id, "no person accepted the commit");
      });

      it("still waits when a person accepted another commit than the one that is in", async () => {
        const { id } = await accepted("u-admin", OWN, {}, HELD);
        byHand();
        git(shared(), "update-ref", "refs/heads/rf/session-a", defaultBranch());
        await stays(id, "no person accepted the commit");
      });

      it("still waits when something else about it waits for a person", async () => {
        const { id } = await accepted("u-admin", OWN, {}, HELD);
        byHand();
        carryPoints(id, [{ ownerId: "o", ownerName: "Security", kind: "escalate", text: "OPEN-POINT" }]);
        await stays(id, "OPEN-POINT");
      });

      it.each<[string, () => void, string]>([
        ["the merge dropped the work", () => (byHand("--no-ff", "-s", "ours"), void plainCommit()), "or it was nothing"],
        ["the merge dropped one file of it", () => {
          byHand();
          onTop(() => {
            git(shared(), "checkout", "-q", "HEAD^1", "--", PROTECTED);
            git(shared(), "commit", "-q", "--amend", "--no-edit");
          });
        }, PROTECTED],
        ["the merge dropped one file of it, which changed in another way later", () => {
          byHand();
          onTop(() => {
            git(shared(), "checkout", "-q", "HEAD^1", "--", PROTECTED);
            git(shared(), "commit", "-q", "--amend", "--no-edit");
            write(shared(), PROTECTED, "export const t = 'OTHER';\n");
            git(shared(), "commit", "-q", "-a", "-m", "other");
          });
        }, PROTECTED],
        ["a later commit took it out again", () => {
          byHand();
          plainCommit();
          onTop(() => void git(shared(), "revert", "--no-edit", "-m", "1", "HEAD^1"));
        }, PROTECTED],
        ["rf/integration was moved to the branch without a merge", () => void byHand("--ff-only"), "no merge brought it in"]
      ])("is not called merged when %s", async (_name, change, why) => {
        const { id } = await accepted("u-admin", OWN, {}, HELD);
        change();
        await stays(id, why);
      });

      describe("and only moved to it when the agent merged it", () => {
        /** Asked about the work, then the branch moved to rf/integration, which a person accepted. */
        const moved = async (before: () => void, askedAbout: (own: string) => string | undefined = (own) => own) => {
          setupRepo();
          branchWith("rf/session-a", OWN);
          const own = git(shared(), "rev-parse", "rf/session-a");
          before();
          plainCommit();
          git(shared(), "update-ref", "refs/heads/rf/session-a", tip());
          const { id } = executingSession();
          patchSession(id, { branchName: "rf/session-a", ...HELD, reviewRecord: recordFor("rf/session-a") });
          answered(id, askedAbout(own), OPERATOR, "keep_going");
          const item = answered(id, tip());
          await runDecisionContinuation(item, item.decision!.options[0], undefined, { id: "u-admin", role: "admin" }, { gitMode: "real" });
          return id;
        };

        it("ends as merged with the commit that brought in what was asked about before", async () => {
          let made = "";
          const id = await moved(() => void (made = byHand()));
          expect(await attempt()).toEqual({ result: "merged", asked: 0 });
          expect(state(id)).toMatchObject({ status: "merged", mergedCommit: made });
        });

        it("records the person's yes against the commit they accepted, and names the work that was compared", async () => {
          const id = await moved(() => void byHand());
          const work = git(shared(), "rev-parse", "rf/session-a@{1}^{commit}");
          const accepted = git(shared(), "rev-parse", "rf/session-a");
          await attempt();
          expect(state(id).acceptedCommit).toBe(accepted);
          const [{ outcome }] = listAutopilotAudit(PROJECT).filter((entry) => entry.summary === `${id} was in rf/integration already`);
          expect(outcome).toContain(`accepted commit ${accepted.slice(0, 12)}`);
          expect(outcome).toContain(`the app had asked about before, ${work.slice(0, 12)}`);
        });

        it("is not called merged when the accepted commit does not hold the work", async () => {
          const id = await moved(() => void byHand());
          // The branch goes back to where rf/integration was before the merge, and a person accepts that.
          const old = git(shared(), "rev-parse", `${defaultBranch()}^{commit}`);
          git(shared(), "update-ref", "refs/heads/rf/session-a", old);
          getDb().prepare("UPDATE records SET json = json_set(json, '$.decision.action.reviewedCommit', ?) WHERE id = ?").run(old, getSessionById(id)!.completedByDecisionId);
          await stays(id, "does not hold the work the app last asked about");
        });

        it("is not called merged when the work never came in", async () => {
          const never = () => void git(shared(), "branch", "rf/integration", defaultBranch());
          await stays(await moved(never), "no merge brought it in");
        });

        it("is not called merged when the app knows no commit of the work", async () => {
          await stays(await moved(() => void byHand(), () => undefined), "no merge brought it in");
        });
      });

      describe("what an independent review got past", () => {
        const commitOnBranch = (files: Record<string, string>) => {
          git(shared(), "checkout", "-q", "rf/session-a");
          for (const [f, c] of Object.entries(files)) write(shared(), f, c);
          git(shared(), "add", "-A");
          git(shared(), "commit", "-q", "-m", "more");
          git(shared(), "checkout", "-q", defaultBranch());
          return git(shared(), "rev-parse", "rf/session-a");
        };
        const acceptTip = async (by = "u-admin") => {
          const { id } = executingSession();
          patchSession(id, { branchName: "rf/session-a", ...HELD, reviewRecord: recordFor("rf/session-a") });
          const item = answered(id, git(shared(), "rev-parse", "rf/session-a"), by);
          await runDecisionContinuation(item, item.decision!.options[0], undefined, { id: by, role: "admin" }, { gitMode: "real" });
          return id;
        };
        it("is held when a part of the work was merged and reverted before", async () => {
          setupRepo();
          branchWith("rf/session-a", OWN);
          byHand();
          onTop(() => void git(shared(), "revert", "--no-edit", "-m", "1", "HEAD"));
          commitOnBranch({ "lib/auth/small.ts": "export {};\n" });
          byHand();
          const id = await acceptTip();
          const r = await attempt();
          expect(r.result).toBe("held");
          expect(openReviews()[0].detail).toContain("a part of the work was in it before the merge");
        });
        it("is held when another session's merge dropped a part of the work", async () => {
          setupRepo();
          branchWith("rf/session-a", OWN);
          branchWith("rf/session-b", { "other.txt": "b\n" });
          git(shared(), "checkout", "-q", "rf/session-b");
          git(shared(), "merge", "-q", "--no-edit", "-s", "ours", "rf/session-a");
          git(shared(), "checkout", "-q", defaultBranch());
          const b = queue("rf/session-b");
          const fake = owners(APPROVE);
          const out = await run({ runner: checks().runner, owner: { oneShot: fake.oneShot } });
          commitOnBranch({ "lib/auth/small.ts": "export {};\n" });
          git(integrationPath(), "merge", "-q", "--no-edit", "--no-ff", "rf/session-a");
          const id = await acceptTip();
          const r = await attempt();
          expect(r.result).toBe("held");
          expect(openReviews()[0].detail).toContain("a part of the work was in it before the merge");
        });
        it("is held when a file was there before the merge and was taken out later", async () => {
          const { id } = await accepted("u-admin", OWN, {}, HELD);
          git(shared(), "branch", "rf/integration", defaultBranch());
          onTop(() => {
            git(shared(), "checkout", "-q", "rf/session-a", "--", PROTECTED);
            git(shared(), "commit", "-q", "-m", "the protected file first");
          });
          byHand();
          onTop(() => {
            git(shared(), "checkout", "-q", defaultBranch(), "--", PROTECTED);
            git(shared(), "commit", "-q", "-m", "out again");
          });
          const r = await attempt();
          expect(r.result).toBe("held");
          expect(openReviews()[0].detail).toContain("these files are as they were before the merge");
        });
        it("does not record a merge of another session as the one of a session that combined nothing", async () => {
          const { id } = await accepted("u-admin", OWN, {}, HELD);
          branchWith("rf/session-b", { "other.txt": "b\n" });
          git(shared(), "branch", "rf/integration", defaultBranch());
          onTop(() => void git(shared(), "merge", "-q", "--no-ff", "--no-edit", "rf/session-b"));
          const made = byHand();
          const b = queue("rf/session-b");
          patchSession(b, { integrationState: { ...state(b), queuedAt: "2020-01-01T00:00:00.000Z" } });
          const fake = owners(ESCALATE);
          const out = await run({ runner: checks().runner, owner: { oneShot: fake.oneShot } });
          expect(state(id).status).toBe("merged");
        });
        it("is held while another question shows a request of the agent the person did not see", async () => {
          setupRepo();
          branchWith("rf/session-a", OWN);
          byHand();
          const { id } = executingSession();
          const tipA = git(shared(), "rev-parse", "rf/session-a");
          patchSession(id, { branchName: "rf/session-a", ...HELD, reviewRecord: recordFor("rf/session-a") });
          const first = answered(id, tipA);
          const second = requestDecision({ projectId: PROJECT, dedupeKey: `accept:${id}:second`, title: "S", question: "?", context: "", options: [], ruleId: "hard_stop:agent_requested", action: { type: "accept_work", sessionId: id, reviewedCommit: tipA, points: [], otherReason: "I need your decision on X", agentAsked: true } }).item;
          await runDecisionContinuation(first, first.decision!.options[0], undefined, { id: "u-admin", role: "admin" }, { gitMode: "real" });
          const r = await attempt();
          expect(r.result).toBe("held");
          expect(openReviews()[0].detail).toContain("> I need your decision on X");
        });
      });

      describe("and that the app cannot call merged", () => {
        const say = (item: AttentionItem, optionId: string, by = "u-admin") => answerDecision({ itemId: item.id, user: { id: by }, optionId });
        const optionsOf = (item: AttentionItem) => item.decision!.options.map((option) => option.id);
        /** As `answerDecision` carries a person's answer out, with real git. */
        const carryOut = async (item: AttentionItem, optionId: string, by = "u-admin") => {
          const stored = answerDecisionItem(item.id, { optionId, answeredByUserId: by, answeredAt: new Date().toISOString() })!;
          // A no looks at main on GitHub where the work is in rf/integration already (lib/must-ask/held-noes.ts).
          setGitHubMainForTests(() => ({ ok: true, value: git(shared(), "rev-parse", `refs/remotes/origin/${defaultBranch()}`) }));
          try {
            return await runDecisionContinuation(stored, stored.decision!.options.find((option) => option.id === optionId)!, undefined, { id: by }, { gitMode: "real" });
          } finally {
            setGitHubMainForTests(undefined);
          }
        };
        /** A question as older code asked it, with "Already merged by hand". */
        const asOlderCode = (item: AttentionItem) => {
          const decision = { ...item.decision!, options: [...item.decision!.options, { id: "merged_by_hand", label: "Already merged by hand", description: "D." }] };
          getDb().prepare("UPDATE records SET json = json_set(json, '$.decision', json(?)) WHERE id = ?").run(JSON.stringify(decision), item.id);
          return getAttentionItem(item.id)!;
        };

        it.each<[string, (id: string) => void]>([
          ["a fast-forward by hand", () => void byHand("--ff-only")],
          ["a merge in which a file is as it was", () => (byHand(), plainCommit(), onTop(() => void git(shared(), "revert", "--no-edit", "-m", "1", "HEAD^1")))],
          ["a merge recorded for another session", () => patchSession(executingSession().id, { integrationState: { ...HELD.integrationState, status: "merged", mergedCommit: byHand() } })],
          ["something open that waits for a person", (id) => (byHand(), carryPoints(id, [{ ownerId: "o", ownerName: "Security", kind: "escalate", text: "OPEN-POINT" }]))],
          ["work a person kept out", (id) => (byHand(), patchSession(id, { integrationState: { ...state(id), reacceptanceRequired: true } }))]
        ])("offers only to send it back or keep it out, and no step by hand: %s (decision 0066)", async (_name, change) => {
          const { id } = await accepted("u-admin", OWN, {}, HELD);
          change(id);
          const at = tip();
          expect(await attempt()).toEqual({ result: "held", asked: 0 });
          const [item] = openReviews();
          expect(optionsOf(item)).toEqual(["send_back", "keep_out"]);
          // The question stores the commit it is about, so that a no holds for it whatever the work does next.
          expect((item.decision!.action as { commit?: string }).commit).toMatch(/^[0-9a-f]{40}$/);
          expect((item.decision!.action as { commit?: string }).commit).toBe(state(id).triedCommit);
          expect(`${item.title}\n${item.detail}\n${item.decision!.options.map(({ label, description }) => `${label} ${description}`).join("\n")}`).not.toMatch(/by hand|terminal|\bgit\b|revert|compare/i);
          // Sessions and commits only in the details.
          expect(item.detail).not.toContain(id);
          expect(item.decision!.details).toContain(id);
          expect(await carryOut(item, "keep_out")).toContain("Kept out");
          expect(state(id).status).toBe("escalated");
          expect(state(id).mergedByHand).toBeUndefined();
          expect(getProjectIntegrationState(PROJECT).mergedSessionIds ?? []).not.toContain(id);
          expect(tip()).toBe(at);
        });

        it("takes no statement that it was merged by hand from a question of older code: nothing changes, and the question is open again without it", async () => {
          const { id } = await accepted("u-admin", OWN, {}, HELD);
          byHand("--ff-only");
          await attempt();
          const item = asOlderCode(openReviews()[0]);
          const before = state(id);
          expect(await carryOut(item, "merged_by_hand")).toBe("That answer is no longer offered; nothing was changed. The question is open again without it.");
          expect(state(id)).toEqual(before);
          expect(state(id).mergedByHand).toBeUndefined();
          const [again] = openReviews();
          expect(again.id).not.toBe(item.id);
          expect(optionsOf(again)).toEqual(["send_back", "keep_out"]);
          expect((again.decision!.action as { tree: string }).tree).toBe((item.decision!.action as { tree: string }).tree);
          // Then an answer to the open question is carried out as usual.
          expect(await carryOut(again, "keep_out")).toContain("Kept out");
          expect(state(id).status).toBe("escalated");
        });

        it("refuses that answer of older code to the operator, as before", async () => {
          getDb()
            .prepare("INSERT INTO records (type, id, json, created_at, updated_at) VALUES ('project_member', 'pm-operator', ?, '', '')")
            .run(JSON.stringify({ id: "pm-operator", projectId: PROJECT, userId: OPERATOR }));
          const { id } = await accepted("u-admin", OWN, {}, HELD);
          byHand("--ff-only");
          await attempt();
          const item = asOlderCode(openReviews()[0]);
          expect(await say(item, "merged_by_hand", OPERATOR)).toMatchObject({ ok: false, error: "needs_person" });
          expect(getAttentionItem(item.id)!.status).toBe("open");
          expect(await carryOut(item, "merged_by_hand", OPERATOR)).toContain("no longer offered");
          expect(state(id)).toMatchObject({ status: "awaiting_review", personMustAccept: true });
          expect(state(id).mergedByHand).toBeUndefined();
        });
      });

      it("is not called merged by the merge of another session", async () => {
        const { id } = await accepted("u-admin", OWN, {}, HELD);
        const made = byHand();
        const other = executingSession().id;
        patchSession(other, { integrationState: { ...HELD.integrationState, status: "merged", mergedCommit: made } });
        await stays(id, `is the one of ${other}`);
      });
    });
  });

  describe("a yes stored by older code as a person's", () => {
    it.each<[string, string, Parameters<typeof answered>[4]]>([
      ["given by the operator's account", OPERATOR, {}],
      ["given through the admin account while the operator used it", "u-admin", { at: BEFORE }],
      ["given through the admin account at a time that cannot be read", "u-admin", { at: "unknown" }]
    ])("is the operator's when %s, and is not rewritten", async (_name, by, more) => {
      const { id, item } = acceptedBefore(by, PLAIN, more);
      const stored = [storedItem(item.id), getSessionById(id)!.reviewRecord];
      expect(await merge(ESCALATE)).toMatchObject({ result: "held" });
      expect([storedItem(item.id), getSessionById(id)!.reviewRecord]).toEqual(stored);
    });

    it("is a person's when given through the admin account later", async () => {
      acceptedBefore("u-admin", PLAIN, { at: "2026-12-26T03:16:00.000Z" });
      expect(await merge(ESCALATE)).toEqual({ result: "merged", asked: 0 });
    });

    it("counts for nothing without an answer to this commit", async () => {
      setupRepo();
      branchWith("rf/session-a", PLAIN);
      const id = queue("rf/session-a");
      patchSession(id, { reviewRecord: recordFor("rf/session-a", { personAccepted: true }) });
      answered(id, "e".repeat(40));
      withoutCompletion(id);
      expect(await merge(ESCALATE)).toMatchObject({ result: "held" });
    });

    it("counts for nothing when the record does not say a person accepted it", async () => {
      const { id } = acceptedBefore("u-admin", PLAIN);
      patchSession(id, { reviewRecord: { ...getSessionById(id)!.reviewRecord!, personAccepted: false, operatorAccepted: true } });
      expect(await merge(ESCALATE)).toMatchObject({ result: "held" });
    });

    it("counts for nothing when a later answer sent the work back", async () => {
      const { id } = acceptedBefore("u-admin", PLAIN);
      const later = answered(id, recordFor("rf/session-a").commit, "u-admin", "keep_going", { at: new Date(Date.now() + 1000).toISOString() });
      setDecisionOutcome(later.id, "Your note was sent to the agent.");
      expect(await merge(ESCALATE)).toMatchObject({ result: "held" });
    });
  });

  describe("ways around it", () => {
    it("a restart: a merge that starts over reads the same stored answer", async () => {
      const { id } = await accepted(OPERATOR, PLAIN);
      patchSession(id, { integrationState: { ...state(id), status: "merging" } });
      runDataUpgrades();
      enqueueIntegration(id);
      patchSession(id, { integrationState: { ...state(id), status: "queued" } });
      expect(await merge(ESCALATE)).toMatchObject({ result: "held" });
    });

    it.each(["operator", "delegate"])("an account that became a %s's after its yes is no person's any more", async (kind) => {
      const by = member();
      await accepted(by, PLAIN);
      setKind(by, kind);
      expect(await merge(ESCALATE)).toMatchObject({ result: "held" });
    });

    it("an account that became a person's after its yes", async () => {
      const by = member("delegate");
      const { id } = await accepted(by, PLAIN);
      setKind(by, "person");
      patchSession(id, { reviewRecord: { ...getSessionById(id)!.reviewRecord!, personAccepted: true } });
      expect(await merge(ESCALATE)).toMatchObject({ result: "held" });
    });

    it("the operator's own account changed to a person's", async () => {
      setKind(OPERATOR, "person");
      const { id } = await accepted(OPERATOR, PLAIN);
      expect(getSessionById(id)!.reviewRecord).toMatchObject({ personAccepted: false });
      expect(await merge(ESCALATE)).toMatchObject({ result: "held" });
    });

    it("a deleted account", async () => {
      const by = member();
      await accepted(by, PLAIN);
      getDb().prepare("DELETE FROM records WHERE type = 'user' AND id = ?").run(by);
      expect(await merge(ESCALATE)).toMatchObject({ result: "held" });
    });
  });
});

describe("the review of a merge, with real git", () => {
  it("has the merged change reviewed before any check, reading documents from before the merge", async () => {
    setupRepo();
    const before = git(shared(), "rev-parse", "HEAD");
    const notes = "docs/security/notes.md";
    branchWith("rf/session-a", { [AUTH]: "export const a = 'MERGED-LINE';\n", [notes]: "# Notes\nMore rules: ask first.\n" });
    const id = queue("rf/session-a");
    const { runner, calls } = checks();
    const reads: Array<{ head: string; merged: boolean; checks: number }> = [];
    const approved = { ...APPROVE, weakeningVerdicts: [{ file: notes, verdict: "does_not_weaken", reason: "It adds a rule." }] };
    const fake = owners(approved, (input) => reads.push({ head: git(input.cwd!, "rev-parse", "HEAD"), merged: existsSync(join(input.cwd!, notes)), checks: calls.length }));
    expect(await run({ runner, owner: { oneShot: fake.oneShot } })).toMatchObject([{ result: "merged" }]);
    expect(reads[0]).toEqual({ head: before, merged: false, checks: 0 });
    expect(fake.seen[0].prompt).toContain("MERGED-LINE");
    expect(tip()).toBe(state(id).mergedCommit);
    expect(git(integrationPath(), "symbolic-ref", "HEAD")).toBe("refs/heads/rf/integration");
  });

  it("refuses a change-log line before any owner is asked, since the change log is frozen", async () => {
    const repo = setupRepo();
    const log = "docs/security/change-log.md";
    write(repo, log, "# Security change log\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "change log");
    git(repo, "update-ref", `refs/remotes/origin/${defaultBranch()}`, "HEAD");
    branchWith("rf/session-a", { [log]: "# Security change log\n- 2026-12-25, s-a: neither loosens nor tightens.\n" });
    const id = queue("rf/session-a");
    const fake = owners({ ...APPROVE, weakeningVerdicts: [{ file: log, verdict: "does_not_weaken", reason: "Nothing is loosened.", changeLog: "none_or_not_built" }] });
    expect(await run({ runner: checks().runner, owner: { oneShot: fake.oneShot } })).toMatchObject([{ result: "changes_requested" }]);
    expect(fake.seen).toHaveLength(0);
    expect(state(id).message).toContain("only the app writes");
  });

  it("no longer cites an accepted finished work after the review of the merge sent it back", async () => {
    setupRepo();
    branchWith("rf/session-a", { [AUTH]: "export const a = 2;\n" });
    // Accepted by a person, with another tree on record so the merge is reviewed again.
    const id = queue("rf/session-a", { personAccepted: true, tree: "b".repeat(40) });
    const { item } = requestDecision({
      projectId: PROJECT,
      dedupeKey: `accept:${id}:t`,
      title: "Review finished work",
      question: "Accept it?",
      context: "This change weakens a security policy, or may.",
      options: [],
      ruleId: "session_acceptance",
      action: { type: "accept_work", sessionId: id, reviewedCommit: git(shared(), "rev-parse", "rf/session-a") }
    });
    answerDecisionItem(item.id, { optionId: "accept", answeredByUserId: "u-admin", answeredAt: new Date().toISOString() });
    const log = "docs/security/change-log.md";
    const cite = async () => {
      const verdict = { ...APPROVE, weakeningVerdicts: [{ file: log, verdict: "does_not_weaken", reason: `Accepted in ${item.id}.`, changeLog: "accepted", acceptedDecision: item.id }] };
      const diffs = { [log]: `--- a/${log}\n+++ b/${log}\n@@ -1 +1,2 @@\n context\n+- s-a: loosens the stop, accepted.\n` };
      const match = ownerMatches(PROJECT, [log]).find((entry) => (entry.playbook as { templateKey?: string }).templateKey === "security-owner")!;
      handOver();
      return (await reviewChangeAsOwner(id, match, { files: [log], diffs }, { oneShot: owners(verdict).oneShot, repoRoot: "/nonexistent", gitMode: "real" })).decision;
    };
    expect(await cite()).toBe("approve");
    expect(await run({ runner: checks().runner, owner: { oneShot: owners(CHANGES).oneShot } })).toMatchObject([{ result: "changes_requested" }]);
    expect(await cite()).toBe("escalate");
  });

  it("is not held to the session's folder: the reviewers read the integration worktree", async () => {
    setupRepo();
    branchWith("rf/session-a", { [AUTH]: "export const a = 2;\n" });
    queue("rf/session-a");
    const fake = owners();
    // Real git mode for the reviews too, as in production; the session has no folder at any judged commit.
    expect(await run({ runner: checks().runner, owner: { oneShot: fake.oneShot, gitMode: "real" } as IntegrationDeps["owner"] })).toMatchObject([{ result: "merged" }]);
    expect(fake.seen.length).toBeGreaterThan(0);
    for (const input of fake.seen) expect(input.cwd).toBe(integrationPath());
  });

  it("shows the owners a resolved conflict, not only the branch", async () => {
    setupRepo();
    branchWith("rf/session-a", { "IMPLEMENTATION_PLAN.md": "# Plan\n- [ ] one\n- [ ] from a\n" });
    branchWith("rf/session-b", { "IMPLEMENTATION_PLAN.md": "# Plan\n- [ ] one\n- [ ] from b\n" });
    queue("rf/session-a");
    const b = queue("rf/session-b", { ownersApproved: true, ownerIds: ownerIds() });
    const fake = owners();
    expect((await run({ runner: checks().runner, owner: { oneShot: fake.oneShot } })).map((outcome) => outcome.result)).toEqual(["merged", "merged"]);
    // Approved as a branch, but the merged tree is another one.
    const prompt = fake.seen.at(-1)!.prompt;
    expect(prompt).toContain("+- [ ] from b");
    expect(state(b).status).toBe("merged");
    expect(readFileSync(join(integrationPath(), "IMPLEMENTATION_PLAN.md"), "utf8")).toContain("from a\n- [ ] from b");
  });

  it("skips the owners only for the exact tree they, or a person, approved", async () => {
    setupRepo();
    branchWith("rf/session-a", { [AUTH]: "export const a = 2;\n" });
    queue("rf/session-a", { ownersApproved: true, ownerIds: ownerIds() });
    const fake = owners();
    expect(await run({ runner: checks().runner, owner: { oneShot: fake.oneShot } })).toMatchObject([{ result: "merged" }]);
    expect(fake.seen).toHaveLength(0);
  });

  describe("an approval recorded without this version's review method", () => {
    it.each([["older code stored none", undefined], ["another version's", REVIEW_METHOD + 1]])("spares no owner at the merge: %s", async (_name, method) => {
      setupRepo();
      branchWith("rf/session-a", { [AUTH]: "export const a = 2;\n" });
      const id = queue("rf/session-a", { ownersApproved: true, ownerIds: ownerIds(), approvedBy: ownerIds(), method });
      const fake = owners();
      expect(await run({ runner: checks().runner, owner: { oneShot: fake.oneShot } })).toMatchObject([{ result: "merged" }]);
      expect(fake.seen).toHaveLength(ownerMatches(PROJECT, [AUTH]).length);
      // Asked once, nothing is left for a person, and nothing asks again.
      expect(openReviews()).toEqual([]);
      expect(state(id).status).toBe("merged");
      expect(await run({ runner: checks().runner, owner: { oneShot: fake.oneShot } })).toEqual([]);
    });

    it("holds the work for a person only when an owner now asks for one", async () => {
      setupRepo();
      branchWith("rf/session-a", { [AUTH]: "export const a = 2;\n" });
      queue("rf/session-a", { ownersApproved: true, ownerIds: ownerIds(), method: undefined });
      expect(await run({ runner: checks().runner, owner: { oneShot: owners(ESCALATE).oneShot } })).toMatchObject([{ result: "held" }]);
    });

    it("leaves a person's acceptance of this very result as it is", async () => {
      setupRepo();
      branchWith("rf/session-a", { [AUTH]: "export const a = 2;\n" });
      queue("rf/session-a", { ownersApproved: true, personAccepted: true, ownerIds: ownerIds(), method: undefined });
      const fake = owners(ESCALATE);
      expect(await run({ runner: checks().runner, owner: { oneShot: fake.oneShot } })).toMatchObject([{ result: "merged" }]);
      expect(fake.seen).toEqual([]);
    });
  });

  it.each([
    ["an owner that did not approve", { ownersApproved: true, ownerIds: ["someone-else"] }],
    ["no approval", {}],
    ["another tree", { ownersApproved: true, personAccepted: true, tree: "b".repeat(40) }],
    ["no tree", { ownersApproved: true, personAccepted: true, tree: "" }]
  ])("reviews again with %s", async (_name, record) => {
    setupRepo();
    branchWith("rf/session-a", { [AUTH]: "export const a = 2;\n" });
    queue("rf/session-a", { ownerIds: ownerIds(), ...record });
    const fake = owners();
    await run({ runner: checks().runner, owner: { oneShot: fake.oneShot } });
    expect(fake.seen.length).toBeGreaterThan(0);
  });

  it("reviews again when the work was judged from a commit the integration branch does not hold", async () => {
    setupRepo();
    branchWith("feature", { [AUTH]: "export const a = 'NEVER-REVIEWED';\n" });
    branchWith("rf/session-a", { "lib/auth/other.ts": "export {};\n" }, "feature");
    queue("rf/session-a", { from: git(shared(), "rev-parse", "feature"), ownersApproved: true, personAccepted: true, ownerIds: ownerIds() });
    const fake = owners();
    await run({ runner: checks().runner, owner: { oneShot: fake.oneShot } });
    expect(fake.seen[0].prompt).toContain("NEVER-REVIEWED");
  });

  it("combines a protected code file, which then waits before main for the person's own yes in the day's question (decision 0066)", async () => {
    setupRepo();
    branchWith("rf/session-a", { [PROTECTED]: "export const t = 2;\n" });
    const a = queue("rf/session-a", { ownersApproved: true, ownerIds: ownerIds() });
    expect(await run({ runner: checks().runner, owner: { oneShot: owners().oneShot } })).toMatchObject([{ result: "merged" }]);
    expect(openReviews()).toEqual([]);
    expect(await waitsBeforeMain(a)).toEqual([PROTECTED]);
  });

  it("holds a protected file that takes effect when combined for the day's question, without a question of its own, whoever accepted the work", async () => {
    setupRepo();
    branchWith("rf/session-a", { [POLICY]: "# Policy\nNEW-POLICY\n" });
    const before = git(shared(), "rev-parse", "HEAD");
    const a = queue("rf/session-a", { ownersApproved: true, ownerIds: ownerIds(), personAccepted: true });
    const { runner, calls } = checks();
    const fake = owners();
    expect(await run({ runner, owner: { oneShot: fake.oneShot } })).toMatchObject([{ result: "held" }]);
    expect(calls).toEqual([]);
    // The owners look at the combined result after the person's yes.
    expect(fake.seen).toEqual([]);
    expect(tip()).toBe(before);
    expect(state(a)).toMatchObject({ status: "awaiting_review", mustAskHeld: { effects: [{ key: `protected:${POLICY}` }] } });
    expect(openReviews()).toEqual([]);
  });

  // Changed on 2026-12-27 (decision 0066, "One place for a held merge"): a held merge has no question of its own any more.
  // Every reason it is held is stored with the hold for the day's one question, in the app's own plain words.
  describe("what a held merge tells the person", () => {
    const heldFor = async (files: Record<string, string>, prepare: (id: string) => void = () => undefined) => {
      setupRepo();
      branchWith("rf/session-a", files);
      const id = queue("rf/session-a");
      prepare(id);
      expect(await run({ runner: checks().runner, owner: { oneShot: owners(ESCALATE).oneShot } })).toMatchObject([{ result: "held" }]);
      expect(openReviews()).toEqual([]);
      return { id, effects: state(id).mustAskHeld!.effects };
    };
    const ways: Array<[string, (id: string) => void, string[]]> = [
      ["its owners were asked", () => undefined, ["escalated"]],
      ["nobody answered what its owners asked", (id) => void carryPoints(id, [{ ownerId: "o", ownerName: "Security", kind: "escalate", text: "WAITS" }]), ["unanswered", "escalated"]],
      ["a person kept it out before", (id) => void patchSession(id, { integrationState: { ...state(id), personMustAccept: true, reacceptanceRequired: true } }), ["kept_out", "needs_person", "escalated"]]
    ];
    const NO_HAND_STEP = /by hand|terminal|\bgit\b|revert|compare|rf\/integration/i;

    it.each(ways.flatMap(([name, prepare, kinds]) => [[`${name}, with a protected file`, prepare, kinds, PROTECTED], [`${name}, with other work`, prepare, kinds, AUTH]] as const))("is held for the day's one question, each reason in plain words with no step by hand, after %s (decision 0066)", async (_name, prepare, kinds, file) => {
      const { id, effects } = await heldFor({ [file]: "export const t = 2;\n" }, prepare);
      expect(reasonsOf(id)).toEqual(expect.arrayContaining([...kinds]));
      for (const { what } of effects) expect(what).not.toMatch(NO_HAND_STEP);
      // What the agent is told if the person sends it back.
      expect(state(id).reviewRequests?.length).toBeGreaterThan(0);
    });

    it("says what came up during the merge", async () => {
      setupRepo();
      branchWith("rf/session-a", { [PROTECTED]: "export const t = 2;\n" });
      const id = queue("rf/session-a", { ownersApproved: true, personAccepted: true });
      const { runner } = checks();
      const during: typeof runner = async (input) => (carryPoints(id, [{ ownerId: "o", ownerName: "Security", kind: "escalate", text: "LATE" }]), runner(input));
      expect(await run({ runner: during, owner: { oneShot: owners().oneShot } })).toMatchObject([{ result: "held" }]);
      expect(reasonsOf(id)).toEqual(["unanswered"]);
      const late = state(id).mustAskHeld!.effects.find(({ key }) => key === "held:unanswered")!;
      expect(late.detail).toContain("LATE");
      expect(late.what).not.toMatch(NO_HAND_STEP);
    });
  });

  it("asks the owners again when the tree changed after a person accepted it and it touches a protected file, which waits before main", async () => {
    setupRepo();
    branchWith("rf/session-a", { [PROTECTED]: "export const t = 2;\n" });
    const stale = recordFor("rf/session-a", { personAccepted: true });
    git(shared(), "checkout", "-q", "rf/session-a");
    write(shared(), PROTECTED, "export const t = 'resolved';\n");
    git(shared(), "commit", "-qam", "resolve");
    git(shared(), "checkout", "-q", defaultBranch());
    const id = queue("rf/session-a", stale);
    const fake = owners();
    expect(await run({ runner: checks().runner, owner: { oneShot: fake.oneShot } })).toMatchObject([{ result: "merged" }]);
    expect(fake.seen.length).toBeGreaterThan(0);
    expect(await waitsBeforeMain(id)).toEqual([PROTECTED]);
  });

  it("treats its own skip rules as a protected file", () => {
    expect(diffHardStopPaths(["lib/integration-review.ts", "lib/integration-state.ts"])).toEqual(["lib/integration-review.ts"]);
  });

  it("sends requested changes back and moves nothing", async () => {
    setupRepo();
    branchWith("rf/session-a", { [AUTH]: "export const a = 2;\n" });
    const id = queue("rf/session-a", {});
    const before = git(shared(), "rev-parse", "HEAD");
    const { runner, calls } = checks();
    expect(await run({ runner, owner: { oneShot: owners(CHANGES).oneShot } })).toMatchObject([{ result: "changes_requested" }]);
    expect(calls).toEqual([]);
    expect(tip()).toBe(before);
    expect(state(id)).toMatchObject({ status: "changes_requested", attempts: 1, reviewRequests: ["Security: Add the missing check."] });
    expect(getSessionById(id)!.reviewRecord).toBeUndefined();
    expect(getSessionById(id)!.status).toBe("executing");
    expect(agentStart.mock.calls[0][0].message).toContain("Add the missing check.");
    expect(agentStart.mock.calls[0][0].message).toContain("git merge rf/integration");
    expect(agentStart.mock.calls[0][0].message).toMatch(/other cases of that rule/);
  });

  it("stops sending work back after the retry limit", async () => {
    setupRepo();
    branchWith("rf/session-a", { [AUTH]: "export const a = 2;\n" });
    const id = queue("rf/session-a");
    patchSession(id, { integrationState: { ...state(id), attempts: MAX_INTEGRATION_RETRIES } });
    expect(await run({ runner: checks().runner, owner: { oneShot: owners(CHANGES).oneShot } })).toMatchObject([{ result: "escalated" }]);
    expect(agentStart).not.toHaveBeenCalled();
  });

  // Changed on 2026-12-27 (decision 0066): held for the day's one question with its reason, not in a question of its own.
  it.each([
    ["an owner that escalates", ESCALATE, "escalated"],
    ["a review that throws", (): never => { throw new Error("boom"); }, "not_reviewed"],
    ["an unusable verdict", { decision: "maybe" }, "not_reviewed"]
  ])("holds the work for %s, with its reason, and still combines the others", async (_name, verdict, kind) => {
    setupRepo();
    branchWith("rf/session-a", { [AUTH]: "export const a = 2;\n" });
    branchWith("rf/session-b", { "b.txt": "b\n" });
    const a = queue("rf/session-a");
    const b = queue("rf/session-b");
    const fake = owners(verdict as Verdict);
    const push = vi.fn(() => ({ ok: true as const, value: { pushed: true, branch: "rf/integration", commits: 1 } }));
    const deps = { runner: checks().runner, owner: { oneShot: fake.oneShot }, push: push as never };
    expect((await run(deps)).map((outcome) => outcome.result)).toEqual(["held", "merged"]);
    expect(await run(deps)).toEqual([]);
    expect(openReviews()).toEqual([]);
    expect(reasonsOf(a)).toEqual([kind]);
    expect(state(a).status).toBe("awaiting_review");
    expect(state(b).status).toBe("merged");
    expect(git(shared(), "ls-tree", "--name-only", "rf/integration")).toContain("b.txt");
    expect(git(shared(), "show", `rf/integration:${AUTH}`)).toBe("export const a = 1;");
  });

  it("does not move the branch when a check fails", async () => {
    setupRepo();
    branchWith("rf/session-a", { "a.txt": "a\n" });
    queue("rf/session-a");
    const before = git(shared(), "rev-parse", "HEAD");
    expect(await run({ runner: checks({ fail: true }).runner })).toMatchObject([{ result: "checks_failed" }]);
    expect(tip()).toBe(before);
    expect(git(integrationPath(), "symbolic-ref", "HEAD")).toBe("refs/heads/rf/integration");
  });

  it("combines nothing when the branch moved while the merge was checked", async () => {
    setupRepo();
    branchWith("rf/session-a", { "a.txt": "a\n" });
    const id = queue("rf/session-a");
    let moved = "";
    const during = () => {
      moved = git(shared(), "commit-tree", "-p", "rf/integration", "-m", "elsewhere", "rf/integration^{tree}");
      git(shared(), "update-ref", "refs/heads/rf/integration", moved);
    };
    expect(await run({ runner: checks({ during }).runner })).toMatchObject([{ result: "refused" }]);
    expect(tip()).toBe(moved);
    expect(state(id)).toMatchObject({ status: "queued", attempts: 0 });
    expect(agentStart).not.toHaveBeenCalled();
    expect(getProjectIntegrationState(PROJECT)).toMatchObject({ status: "attention" });
    expect(attention(MOVE_REFUSED)).toHaveLength(1);
  });

  it("raises an item when the branch became a symbolic ref during the checks, and writes neither ref", async () => {
    setupRepo();
    branchWith("rf/session-a", { "a.txt": "a\n" });
    queue("rf/session-a");
    const main = git(shared(), "rev-parse", defaultBranch());
    const during = () => void git(shared(), "symbolic-ref", "refs/heads/rf/integration", `refs/heads/${defaultBranch()}`);
    expect(await run({ runner: checks({ during }).runner })).toMatchObject([{ result: "refused" }]);
    expect(git(shared(), "rev-parse", defaultBranch())).toBe(main);
    expect(attention(MOVE_REFUSED)).toHaveLength(1);
  });

  it("starts again after a run that stopped mid-review, keeping ignored files and listing what it removes", async () => {
    setupRepo();
    branchWith("rf/session-a", { "a.txt": "a\n" });
    queue("rf/session-a");
    await run({ runner: checks().runner });
    const path = integrationPath();
    const before = tip();
    // As a stopped run leaves it: detached at an unapproved merge, the branch unmoved.
    git(path, "checkout", "-q", "--detach");
    write(path, "stray.txt", "x\n");
    git(path, "add", "stray.txt");
    git(path, "commit", "-qm", "unapproved");
    write(shared(), ".git/info/exclude", "ignored.log\n.env\n.env.*\n");
    write(path, "ignored.log", "keep\n");
    write(path, ".env", "keep\n");
    write(path, "nested/.env.local", "keep\n");
    write(path, "nested/leftover.txt", "go\n");
    write(path, "foo.env", "go\n");
    mkdirSync(join(path, "hollow"));
    for (let index = 0; index < 60; index += 1) write(path, `junk/file-number-${index}.txt`, "go\n");

    branchWith("rf/session-b", { "b.txt": "b\n" });
    queue("rf/session-b");
    expect(await run({ runner: checks().runner })).toMatchObject([{ result: "merged" }]);
    expect(git(shared(), "rev-parse", "rf/integration^")).toBe(before);
    expect(existsSync(join(path, "stray.txt"))).toBe(false);
    for (const kept of ["ignored.log", ".env", "nested/.env.local"]) expect(existsSync(join(path, kept)), kept).toBe(true);
    expect(existsSync(join(path, "nested/leftover.txt"))).toBe(false);
    expect(existsSync(join(path, "junk"))).toBe(false);
    const listed = listAutopilotAudit(PROJECT, 500).filter((entry) => entry.summary.startsWith("Removed untracked files")).map((entry) => entry.outcome).join(", ");
    expect(listed).toContain("nested/leftover.txt");
    expect(listed).toContain("hollow/");
    for (let index = 0; index < 60; index += 1) expect(listed).toContain(`junk/file-number-${index}.txt`);
    // An environment name alone keeps nothing: not ignored, so removed and listed.
    expect(existsSync(join(path, "foo.env"))).toBe(false);
    expect(listed.split(", ")).toContain("foo.env");
    for (const kept of [".env", "nested/.env.local"]) expect(listed.split(", ")).not.toContain(kept);
  });

  it("asks about the same result again after it was kept out and retried", async () => {
    setupRepo();
    branchWith("rf/session-a", { [AUTH]: "export const a = 2;\n" });
    const id = queue("rf/session-a");
    const deps = { runner: checks().runner, owner: { oneShot: owners(ESCALATE).oneShot } };
    await run(deps);
    await answerHeld("keep_out");
    expect(state(id).status).toBe("escalated");
    enqueueIntegration(id, { resetAttempts: true });
    await run(deps);
    expect(state(id).status).toBe("awaiting_review");
    expect(reasonsOf(id)).toEqual(expect.arrayContaining(["kept_out", "escalated"]));
  });

  // Changed on 2026-12-27 (decision 0066): the question about a held merge is the day's one question that shows it.
  it("has the session header find the day's question about a held merge, in every round", async () => {
    setupRepo();
    branchWith("rf/session-a", { [AUTH]: "export const a = 2;\n" });
    const id = queue("rf/session-a");
    const deps = { runner: checks().runner, owner: { oneShot: owners(ESCALATE).oneShot } };
    await run(deps);
    updateRun(ensureDeliveryRun(getSessionById(id)!).id, (fresh) => {
      fresh.states.integrate = { status: "running", attempts: 1, rounds: 0 };
    });
    const header = () => sessionStepSentence(getSessionById(id)!);
    const waiting = "Integrate: waiting for an answer. The question is on the Dashboard.";
    const [first] = await dayQuestions();
    expect(header()).toBe(waiting);

    await answerHeld("keep_out");
    enqueueIntegration(id, { resetAttempts: true });
    await run(deps);
    // The same work held again, now also because it was kept out: the next day's question shows it.
    withdrawDecision(PROJECT, first.decision!.dedupeKey);
    const [second] = await dayQuestions(new Date(Date.now() + 86_400_000));
    expect(second.id).not.toBe(first.id);
    expect(header()).toBe(waiting);

    withdrawDecision(PROJECT, second.decision!.dedupeKey);
    expect(header()).toBe("Integrate: the question is closed; the workflow has not moved on yet.");
  });

  /** A branch whose merge an owner escalated; `again` retries it with owners who now approve. */
  async function escalated(before?: (id: string) => void) {
    setupRepo();
    branchWith("rf/session-a", { [AUTH]: "export const a = 2;\n" });
    const id = queue("rf/session-a");
    before?.(id);
    const main = git(shared(), "rev-parse", "HEAD");
    const first = await run({ runner: checks().runner, owner: { oneShot: owners(before ? CHANGES : ESCALATE).oneShot } });
    const approving = owners();
    const again = async () => {
      enqueueIntegration(id, { resetAttempts: true });
      return run({ runner: checks().runner, owner: { oneShot: approving.oneShot } });
    };
    return { id, main, first, again };
  }
  // Since decision 0066 a held merge is answered in the day's one question, which hands the answer to the integration
  // worker as here; "keep_out" stands for the answer of a question of older code.
  const answer = (optionId: string) => answerHeld(optionId);
  const expectStillHeld = (id: string, main: string, kind = "kept_out") => {
    expect(state(id).status).toBe("awaiting_review");
    expect(tip()).toBe(main);
    expect(openReviews()).toEqual([]);
    expect(reasonsOf(id)).toContain(kind);
  };
  const unreachable = () => agentStart.mockResolvedValueOnce({ ok: false, reason: "no agent" } as never);

  it("does not combine work a person kept out when the owners approve on a retry, however often", async () => {
    const { id, main, again } = await escalated();
    await answer("keep_out");
    for (let round = 0; round < 2; round += 1) {
      expect(await again()).toMatchObject([{ result: "held" }]);
      expectStillHeld(id, main);
      await answer("keep_out");
    }
  });

  it.each([
    ["the agent could not be started", () => unreachable()],
    ["it was out of tries", (id: string) => patchSession(id, { integrationState: { ...state(id), attempts: MAX_INTEGRATION_RETRIES } })]
  ])("does not combine work on a retry after \"Send it back\" when %s", async (_name, block) => {
    const { id, main, again } = await escalated();
    block(id);
    await answer("send_back");
    expect(state(id).status).toBe("escalated");
    expect(await again()).toMatchObject([{ result: "held" }]);
    expectStillHeld(id, main);
    expect(state(id).reviewRequests).toEqual(["Security: A person should look.", "Security recommends: Look."]);
    expect(reasonsOf(id)).toEqual(["kept_out", "needs_person"]);
  });

  it("does not combine work on a retry after requested changes could not reach the agent", async () => {
    unreachable();
    const { id, main, first, again } = await escalated(() => {});
    expect(first).toMatchObject([{ result: "escalated" }]);
    expect(await again()).toMatchObject([{ result: "held" }]);
    expectStillHeld(id, main);
  });

  it("shows a person every request when they could not be sent back, although the agent gets the first ones only", async () => {
    unreachable();
    setupRepo();
    branchWith("rf/session-a", { [AUTH]: "export const a = 2;\n" });
    const id = queue("rf/session-a");
    const reasons = Array.from({ length: 15 }, (_, at) => `REQUEST-${at + 1} of Security.`);
    expect(await run({ runner: checks().runner, owner: { oneShot: owners({ ...CHANGES, reasons }).oneShot } })).toMatchObject([{ result: "escalated" }]);
    expect(agentStart.mock.calls[0][0].message).toContain("more reasons omitted");
    const item = listAttentionItems({ status: "open" }).find((entry) => entry.title.includes("could not be resumed"))!;
    enqueueIntegration(id);
    expect(await run({ runner: checks().runner, owner: { oneShot: owners().oneShot } })).toMatchObject([{ result: "held" }]);
    for (const keepOut of [false, true]) {
      if (keepOut) {
        await answer("keep_out");
        enqueueIntegration(id);
        expect(await run({ runner: checks().runner, owner: { oneShot: owners().oneShot } })).toMatchObject([{ result: "held" }]);
      }
      // Shown in the day's question under the reason that it was kept out, every request whole.
      const kept = state(id).mustAskHeld!.effects.find(({ key }) => key === "held:kept_out")!;
      for (const reason of reasons) {
        expect(item.detail).toContain(reason);
        expect(kept.detail).toContain(reason);
      }
      expect(kept.detail).not.toContain("omitted");
    }
  });

  it("tells the agent whose question it is when a held merge that waited for a person goes back, also after \"Keep it out\" and however long it is", async () => {
    setupRepo();
    branchWith("rf/session-a", { [AUTH]: "export const a = 2;\n" });
    const id = queue("rf/session-a", { ownersApproved: true, personAccepted: true });
    const long = `LONG-CONCERN ${"about the retention period. ".repeat(150)}`;
    carryPoints(id, [
      { ownerId: "o", ownerName: "Security", kind: "escalate", text: long },
      { ownerId: "a", ownerName: "Architect", kind: "request", text: "Use the helper." }
    ]);
    const deps = { runner: checks().runner, owner: { oneShot: owners().oneShot } };
    expect(await run(deps)).toMatchObject([{ result: "held" }]);
    // A person reads the question without the note to the agent.
    const unanswered = state(id).mustAskHeld!.effects.find(({ key }) => key === "held:unanswered")!;
    expect(unanswered.detail).toContain("LONG-CONCERN");
    expect(unanswered.detail).not.toContain("Do not answer it yourself");
    await answer("keep_out");
    enqueueIntegration(id, { resetAttempts: true });
    expect(await run(deps)).toMatchObject([{ result: "held" }]);
    await answer("send_back");
    const lines = agentStart.mock.calls.map(([input]) => input.message).pop()!.split("\n");
    expect(lines.find((line: string) => line.includes("LONG-CONCERN"))).toMatch(/\[For a person, who is asked when your work returns\. Do not answer it yourself;.*\]$/);
    expect(lines.find((line: string) => line.includes("Use the helper."))).not.toContain("For a person");
  });

  it("combines sent-back work once a person has accepted it as finished work, and not before", async () => {
    const { id, again } = await escalated();
    await answer("send_back");
    // Completed some other way, with no acceptance of finished work.
    transitionSessionStatus(id, "completed");
    expect(await again()).toMatchObject([{ result: "held" }]);
    await answer("send_back");
    patchSession(id, { reviewRecord: recordFor("rf/session-a") });
    const item = answered(id, git(shared(), "rev-parse", "rf/session-a"));
    await runDecisionContinuation(item, { id: "accept", label: "Accept", description: "" }, undefined, { id: "u-admin", role: "admin" }, { gitMode: "real" });
    expect(await run({ runner: checks().runner, owner: { oneShot: owners().oneShot } })).toMatchObject([{ result: "merged" }]);
  });

  describe("after a merge was held, a person accepting the finished work does not combine it alone", () => {
    /** Accepts the session's work on a finished-work decision that names the commit its branch is at. */
    async function acceptFinished(id: string, branch: string) {
      patchSession(id, { reviewRecord: recordFor(branch) });
      const item = answered(id, git(shared(), "rev-parse", branch));
      await runDecisionContinuation(item, { id: "accept", label: "Accept", description: "" }, undefined, { id: "u-admin", role: "admin" }, { gitMode: "real" });
      expect(getSessionById(id)!.reviewRecord!.personAccepted).toBe(true);
      expect(getSessionById(id)!.status).toBe("completed");
    }
    async function held(files: Record<string, string>, verdict: Verdict) {
      setupRepo();
      branchWith("rf/session-a", files);
      const id = queue("rf/session-a");
      const main = git(shared(), "rev-parse", "HEAD");
      expect(await run({ runner: checks().runner, owner: { oneShot: owners(verdict).oneShot } })).toMatchObject([{ result: "held" }]);
      return { id, main };
    }
    async function expectReviewedAndHeld(main: string, id: string, verdict: Verdict) {
      const fake = owners(verdict);
      expect(await run({ runner: checks().runner, owner: { oneShot: fake.oneShot } })).toMatchObject([{ result: "held" }]);
      expect(fake.seen.length).toBeGreaterThan(0);
      expect(tip()).toBe(main);
      expect(state(id).status).toBe("awaiting_review");
    }
    const answer = (optionId: string) => answerHeld(optionId);

    it.each(["send_back", "keep_out"])("asks the owners about the exact merge again after \"%s\"", async (option) => {
      const { id, main } = await held({ [AUTH]: "export const a = 2;\n" }, ESCALATE);
      await answer(option);
      if (option === "keep_out") transitionSessionStatus(id, "executing");
      await acceptFinished(id, "rf/session-a");
      await expectReviewedAndHeld(main, id, ESCALATE);
    });

    // Changed on 2026-12-27 (decision 0066, "The owners first"): the owners are asked before the merge is held for the
    // day's question, so Security judges the policy here, and they are not asked again for the same commit and result.
    it.each([["with a person's acceptance of this very commit on record", false], ["when the session was resumed and a person accepted it again", true]] as const)("keeps a protected file that takes effect when combined waiting for the day's question, the owners asked once before it %s", async (_name, resumed) => {
      const judged = { ...APPROVE, weakeningVerdicts: [{ file: POLICY, verdict: "does_not_weaken", reason: "It adds a rule.", changeLog: "none_or_not_built" }] };
      const { id, main } = await held({ [POLICY]: "# Policy\nNEW-POLICY\n" }, judged as Verdict);
      expect(openReviews()).toEqual([]);
      if (resumed) {
        transitionSessionStatus(id, "executing");
        await acceptFinished(id, "rf/session-a");
      } else {
        patchSession(id, { reviewRecord: recordFor("rf/session-a", { personAccepted: true, ownersApproved: true, ownerIds: ownerIds() }) });
        answered(id, git(shared(), "rev-parse", "rf/session-a"));
      }
      enqueueIntegration(id, { resetAttempts: true });
      const fake = owners(judged as Verdict);
      expect(await run({ runner: checks().runner, owner: { oneShot: fake.oneShot } })).toMatchObject([{ result: "held" }]);
      // Only the person's own yes in the day's question combines it; the owners looked at this commit and result already.
      expect(fake.seen).toEqual([]);
      expect(tip()).toBe(main);
      expect(state(id)).toMatchObject({ status: "awaiting_review", mustAskHeld: { effects: expect.arrayContaining([expect.objectContaining({ key: `protected:${POLICY}` })]) } });
    });

    it.each([["of the same change", "same", false], ["of another commit of rf/integration", "e".repeat(40), true], ["one that names none, stored by older code", undefined, true]] as const)("reuses the owners' approval stored with the hold only when it is %s", async (_name, base, asked) => {
      const judged = { ...APPROVE, weakeningVerdicts: [{ file: POLICY, verdict: "does_not_weaken", reason: "It adds a rule.", changeLog: "none_or_not_built" }] };
      const { id } = await held({ [POLICY]: "# Policy\nNEW-POLICY\n" }, judged as Verdict);
      const hold = state(id).mustAskHeld!;
      expect(hold.owners).toMatchObject({ verdict: "approved", base: hold.base });
      const { base: stored, ...rest } = hold.owners!;
      const kept = { ...rest, ...(base === "same" ? { base: stored } : base ? { base } : {}) };
      // Neither the approval stored before the checks nor the owners' stored answers stand in for it here.
      patchSession(id, { integrationState: { ...state(id), mergeOwners: undefined, mustAskHeld: { ...hold, owners: kept } } });
      writeMetadataValue(integrationOwnerAnswersKey(id), JSON.stringify({}));
      enqueueIntegration(id, { resetAttempts: true });
      const fake = owners(judged as Verdict);
      expect(await run({ runner: checks().runner, owner: { oneShot: fake.oneShot } })).toMatchObject([{ result: "held" }]);
      expect(fake.seen.length > 0).toBe(asked);
    });
  });

  describe("when the Quality Manager and the other owners answer differently", () => {
    beforeEach(() => {
      const { templateKey, ...fields } = QUALITY_MANAGER_TEMPLATE;
      const agentId = "a-fullstack";
      expect(createPlaybook({ ...fields, enabled: true, projectId: PROJECT, agentId }, { id: "pb-quality-in-test", templateKey }).ok).toBe(true);
    });

    const FINDING = { file: AUTH, line: 1, input: "no session", problem: "QUALITY-FINDING", fix: "Check it." };
    const qualityChanges = () => ({ decision: "request_changes" as const, summary: "Broken.", findings: [FINDING] });
    const areaChanges = () => changes("AREA-CHANGE");
    const escalate = (word: string) => () => ({ decision: "escalate" as const, summary: word, recommendation: "Look." });
    type Verdicts = Parameters<typeof ownerVerdicts>[0];

    async function review(files: Record<string, string>, verdicts: Verdicts) {
      setupRepo();
      branchWith("rf/session-a", files);
      const id = queue("rf/session-a");
      const main = git(shared(), "rev-parse", "HEAD");
      const outcome = await run({ runner: checks().runner, owner: { oneShot: ownerVerdicts({ architect: approve, security: approve, ...verdicts }) } });
      expect(tip()).toBe(main);
      return { id, outcome };
    }
    const plain = { [AUTH]: "export const a = 2;\n" };

    // Changed on 2026-12-27 (decision 0066, "One place for a held merge"): a request for changes goes back to the agent
    // first, also when content cannot be read; a yes in the day's question never answers it. The part that cannot be read
    // is found again when the changed work is merged.
    it("sends the work back when it asks for changes, also when content cannot be read", async () => {
      const { id, outcome } = await review({ [AUTH]: "export const a = 2; // \u0000\n" }, { quality: qualityChanges });
      expect(outcome).toMatchObject([{ result: "changes_requested" }]);
      expect(agentStart.mock.calls[0][0].message).toContain("QUALITY-FINDING");
      expect(state(id).mustAskHeld).toBeUndefined();
    });

    it.each<[string, Record<string, string>, Verdicts, string, string]>([
      ["it asks for changes and an area owner escalates", plain, { quality: qualityChanges, security: escalate("AREA-ESCALATION") }, "QUALITY-FINDING", "Security asked for a person: AREA-ESCALATION"],
      // A protected file no longer holds the merge for a person here: it waits before main for the day's question (decision 0066).
      ["it asks for changes to a merge of a protected file and an area owner escalates", { [PROTECTED]: "export const t = 2;\n", ...plain }, { quality: qualityChanges, security: escalate("AREA-ESCALATION") }, "QUALITY-FINDING", "Security asked for a person: AREA-ESCALATION"],
      ["it escalates and an area owner asks for changes", plain, { quality: escalate("QUALITY-ESCALATION"), security: areaChanges }, "AREA-CHANGE", "Quality Manager asked for a person: QUALITY-ESCALATION"],
      ["it is unavailable and an area owner asks for changes", plain, { quality: undefined, security: areaChanges }, "AREA-CHANGE", "Quality Manager could not review it: "],
      ["an area owner asks for changes and another escalates", { "lib/mock-db.ts": "export const db = 2;\n" }, { quality: approve, architect: escalate("AREA-ESCALATION"), security: areaChanges }, "AREA-CHANGE", "Architect asked for a person: AREA-ESCALATION"],
      ["an area owner asks for changes and another is unavailable", { "lib/mock-db.ts": "export const db = 2;\n" }, { quality: approve, architect: undefined, security: areaChanges }, "AREA-CHANGE", "Architect could not review it: "]
    ])("sends both back, and a person accepts the result, when %s", async (_name, files, verdicts, request, forPerson) => {
      const { id, outcome } = await review(files, verdicts);
      expect(outcome).toMatchObject([{ result: "changes_requested" }]);
      expect(openReviews()).toEqual([]);
      const message = agentStart.mock.calls[0][0].message!;
      for (const text of [request, forPerson]) {
        expect(message).toContain(text);
        expect(state(id).reviewRequests!.join("\n")).toContain(text);
      }
      // Kept outside the integration state, which a new queueing rewrites, and as strict afterwards as held work.
      expect(getSessionById(id)!.carriedEscalations).toMatchObject([{ text: expect.any(String) }]);
      expect(state(id).personMustAccept).toBe(true);
    });

    it("still sends the work back when only it asks for changes and nothing needs a person", async () => {
      const { outcome } = await review(plain, { quality: qualityChanges });
      expect(outcome).toMatchObject([{ result: "changes_requested" }]);
      expect(agentStart).toHaveBeenCalledTimes(1);
    });
  });

  // Changed on 2026-12-27 (decision 0066): answered in the day's one question, which shows the held merge.
  it("sends held work back on a person's answer, ignores a stale one and refuses an outsider", async () => {
    setupRepo();
    branchWith("rf/session-a", { [AUTH]: "export const a = 2;\n" });
    const id = queue("rf/session-a");
    await run({ runner: checks().runner, owner: { oneShot: owners(ESCALATE).oneShot } });
    const [item] = await dayQuestions();
    const back = item.decision!.options.find(({ label }) => label === "Send it back")!;
    expect(await answerDecision({ itemId: item.id, user: inviteUser("outsider@t.invalid", "standard"), optionId: back.id })).toEqual({ ok: false, error: "forbidden" });
    expect(state(id).status).toBe("awaiting_review");
    // A stale yes is not carried out, and says so: never reported as done (team-lead's review of a85b5824). A stale no is
    // kept for its commit (decision 0066, "One rule for every no"; tests/must-ask-gate.test.ts).
    expect(await answerIntegrationReview(id, "b".repeat(40), "allow")).toMatchObject({ done: false, outcome: "not_waiting" });
    expect(state(id).status).toBe("awaiting_review");
    await answerDecision({ itemId: item.id, user: { id: "u-admin", role: "admin" }, optionId: back.id });
    expect(state(id).status).toBe("changes_requested");
    expect(getSessionById(id)!.status).toBe("executing");
    expect(agentStart.mock.calls[0][0].message).toContain("A person should look.");
    expect(state(id).personMustAccept).toBe(true);
  });

  it("records a person's acceptance only while the branch is at the commit they were shown", async () => {
    setupRepo();
    branchWith("rf/session-a", { "a.txt": "a\n" });
    const accept = async (reviewedCommit: string) => {
      const session = executingSession();
      patchSession(session.id, { branchName: "rf/session-a", reviewRecord: recordFor("rf/session-a") });
      const item = answered(session.id, reviewedCommit);
      await runDecisionContinuation(item, { id: "accept", label: "Accept", description: "" }, undefined, { id: "u-admin", role: "admin" }, { gitMode: "real" });
      return getSessionById(session.id)!.reviewRecord!.personAccepted;
    };
    expect(await accept("b".repeat(40))).toBe(false);
    const shown = git(shared(), "rev-parse", "rf/session-a");
    expect(await accept(shown)).toBe(true);
    git(shared(), "update-ref", "refs/heads/rf/session-a", "HEAD");
    expect(await accept(shown)).toBe(false);
  });

  it("drops the approval record when a person sends the work back", async () => {
    setupRepo();
    branchWith("rf/session-a", { "a.txt": "a\n" });
    const session = executingSession();
    patchSession(session.id, { reviewRecord: recordFor("rf/session-a", { ownersApproved: true }) });
    const item = answered(session.id, undefined, "u-admin", "keep_going");
    await runDecisionContinuation(item, { id: "keep_going", label: "Go on", description: "" }, "more", { id: "u-admin", role: "admin" });
    expect(getSessionById(session.id)!.reviewRecord).toBeUndefined();
  });

  it("has the owner of a file with a non-ASCII name review it", async () => {
    setupRepo();
    branchWith("rf/session-a", { "lib/auth/\u00e9.ts": "export const hidden = 'NON-ASCII-LINE';\n" });
    queue("rf/session-a");
    const fake = owners();
    await run({ runner: checks().runner, owner: { oneShot: fake.oneShot } });
    expect(fake.seen.map((input) => input.prompt).join("\n")).toContain("NON-ASCII-LINE");
  });

  it.each([
    ["a binary file", "export const a = 2; // \u0000\n"],
    ["a diff too long to show", `export const a = 2;\n${"// filler line\n".repeat(5000)}`],
    ["a name git quotes", undefined]
  ])("holds %s in an owner's area even when the owners approve", async (_name, content) => {
    setupRepo();
    branchWith("rf/session-a", content === undefined ? { 'lib/auth/a"b.ts': "x\n" } : { [AUTH]: content });
    const id = queue("rf/session-a");
    expect(await run({ runner: checks().runner, owner: { oneShot: owners().oneShot } })).toMatchObject([{ result: "held" }]);
    expect(state(id).status).toBe("awaiting_review");
  });

  it("shows the diff although repository config hides it", async () => {
    setupRepo();
    branchWith("rf/session-a", { [AUTH]: "export const a = 'ATTRIBUTE-LINE';\n" });
    write(shared(), ".git/no-diff", "* -diff\n");
    git(shared(), "config", "core.attributesFile", join(shared(), ".git/no-diff"));
    queue("rf/session-a");
    const fake = owners();
    await run({ runner: checks().runner, owner: { oneShot: fake.oneShot } });
    expect(fake.seen[0].prompt).toContain("+export const a = 'ATTRIBUTE-LINE';");
  });

  it("reviews again when the branch dropped other accepted work after its approval", async () => {
    setupRepo();
    branchWith("rf/session-a", { [AUTH]: "export const a = 2;\n" });
    const approved = recordFor("rf/session-a", { personAccepted: true });
    branchWith("rf/session-y", { "lib/auth/y.ts": "export {};\n" });
    queue("rf/session-y");
    await run({ runner: checks().runner, owner: { oneShot: owners().oneShot } });
    git(shared(), "checkout", "-q", "rf/session-a");
    git(shared(), "merge", "-q", "-s", "ours", "--no-edit", "rf/integration");
    git(shared(), "checkout", "-q", defaultBranch());
    queue("rf/session-a", approved);
    const fake = owners(ESCALATE);
    expect(await run({ runner: checks().runner, owner: { oneShot: fake.oneShot } })).toMatchObject([{ result: "held" }]);
    expect(git(shared(), "ls-tree", "-r", "--name-only", "rf/integration")).toContain("lib/auth/y.ts");
  });

  it("does not let a branch replace a local environment file", async () => {
    setupRepo();
    branchWith("rf/session-a", { "a.txt": "a\n" });
    queue("rf/session-a");
    await run({ runner: checks().runner });
    write(shared(), ".git/info/exclude", ".env\n");
    write(integrationPath(), ".env", "LOCAL\n");
    git(shared(), "checkout", "-q", "-b", "rf/session-b", defaultBranch());
    write(shared(), ".env", "FROM-BRANCH\n");
    git(shared(), "add", "-f", ".env");
    git(shared(), "commit", "-qm", "env");
    git(shared(), "checkout", "-q", "-f", defaultBranch());
    queue("rf/session-b");
    expect(await run({ runner: checks().runner })).toMatchObject([{ result: "conflict" }]);
    expect(readFileSync(join(integrationPath(), ".env"), "utf8")).toBe("LOCAL\n");
  });

  it("keeps a token an owner wrote out of the log, the decision, the audit list and the message", async () => {
    setupRepo();
    branchWith("rf/session-a", { [AUTH]: "export const a = 2;\n" });
    branchWith("rf/session-b", { [AUTH]: "export const a = 3;\n" });
    const token = `ghp_${"A1b2C3d4".repeat(5)}`;
    queue("rf/session-a");
    await run({ runner: checks().runner, owner: { oneShot: owners({ ...ESCALATE, summary: `Saw ${token} here.`, recommendation: `Rotate ${token}.` }).oneShot } });
    queue("rf/session-b");
    await run({ runner: checks().runner, owner: { oneShot: owners({ ...CHANGES, summary: `Saw ${token}.`, reasons: [`Remove ${token} now.`] }).oneShot } });
    // The log file is written in order, so once this line is in it, every line logged before it is too.
    const marker = `end of the token test ${process.pid}-${Date.now()}`;
    getLogger("test.integration_review").info(marker);
    const logs = process.env.RF_LOG_DIR!;
    const readLogs = () => readdirSync(logs).filter((name) => name.endsWith(".log")).map((name) => readFileSync(join(logs, name), "utf8")).join("\n");
    const written = await vi.waitFor(() => {
      const text = readLogs();
      expect(text).toContain(marker);
      return text;
    }, { timeout: 10_000 });
    expect(written).toContain("integration review finished");
    for (const text of [written, JSON.stringify(openReviews()), JSON.stringify(listAutopilotAudit(PROJECT, 500)), agentStart.mock.calls.map((call) => call[0].message).join("\n")]) {
      expect(text).not.toContain(token);
    }
    expect(agentStart.mock.calls[0][0].message).toContain("Remove");
  });
});

// Team-lead's paths (c) and (d) on f910d0ed: a try that failed after the owners' review (the merge's checkout, or a grafts
// file written by the checks) was reviewed again, and paid for, on every scan.
describe("a try that fails after the owners approved it", () => {
  const UNCHECKED = "The app could not check a piece of finished work";
  const grafts = () => join(shared(), ".git", "info", "grafts");
  /** The branch's own test script writes a grafts file, as an agent could; it is gone again before the next scan. */
  const writesGrafts = () => checks({ during: () => {
    mkdirSync(dirname(grafts()), { recursive: true });
    writeFileSync(grafts(), `${git(shared(), "rev-parse", defaultBranch())}\n`);
  } });
  const later = (id: string, hours: number) => patchSession(id, { integrationState: { ...state(id), updatedAt: new Date(Date.now() - hours * 3_600_000).toISOString() } });

  afterEach(() => {
    failMergeCheckout.on = false;
  });

  it.each([
    ["a script in the checks writes a grafts file", "refused"],
    ["the merge cannot be checked out after the review", "failed"]
  ] as const)("reviews once in ten scans when %s, waits after the third failure, and tells the person once", async (how, result) => {
    setupRepo();
    branchWith("rf/session-a", { [AUTH]: "export const a = 2;\n" });
    const id = queue("rf/session-a");
    // Armed once an owner is asked: the owners' own reading of the merge checks out too.
    const fake = owners(APPROVE, () => void (failMergeCheckout.on = how.includes("checked out")));
    const outcomes: string[][] = [];
    for (let scan = 0; scan < 10; scan += 1) {
      outcomes.push((await run({ runner: writesGrafts().runner, owner: { oneShot: fake.oneShot } })).map((outcome) => outcome.result));
      if (existsSync(grafts())) rmSync(grafts());
    }
    expect(fake.seen.length).toBeGreaterThan(0);
    const reviewed = fake.seen.length;
    // Three tries, the owners asked in the first only; then no try until the wait is over.
    expect(outcomes).toEqual([[result], [result], [result], [], [], [], [], [], [], []]);
    expect(state(id)).toMatchObject({ status: "queued", unchecked: { failures: 3, noticed: true, afterReview: true }, mergeOwners: { verdict: "approved" } });
    expect(attention(UNCHECKED)).toHaveLength(1);
    later(id, 1.1);
    expect((await run({ runner: writesGrafts().runner, owner: { oneShot: fake.oneShot } })).map((outcome) => outcome.result)).toEqual([result]);
    if (existsSync(grafts())) rmSync(grafts());
    expect(fake.seen).toHaveLength(reviewed);
    expect(state(id).unchecked).toEqual({ failures: 4, noticed: true, afterReview: true });
    // The next wait is twice as long.
    later(id, 1.1);
    expect(await run({ runner: writesGrafts().runner, owner: { oneShot: fake.oneShot } })).toEqual([]);
    expect(attention(UNCHECKED)).toHaveLength(1);
    // Once nothing fails any more, the work is combined on the stored approval.
    failMergeCheckout.on = false;
    later(id, 2.1);
    expect(await run({ runner: checks().runner, owner: { oneShot: fake.oneShot } })).toMatchObject([{ result: "merged" }]);
    expect(fake.seen).toHaveLength(reviewed);
    expect(state(id)).toMatchObject({ status: "merged", mergeOwners: { verdict: "approved" } });
    expect(state(id).unchecked).toBeUndefined();
  });

  it("reviews a new commit, and a new result, again", async () => {
    setupRepo();
    branchWith("rf/session-a", { [AUTH]: "export const a = 2;\n" });
    const id = queue("rf/session-a");
    const fake = owners(APPROVE, () => void (failMergeCheckout.on = true));
    expect(await run({ owner: { oneShot: fake.oneShot }, runner: checks().runner })).toMatchObject([{ result: "failed" }]);
    const once = fake.seen.length;
    expect(once).toBeGreaterThan(0);
    // Only an approval is reused: a stored answer of any other kind, for the very same commit and result, is asked again.
    patchSession(id, { integrationState: { ...state(id), mergeOwners: { ...state(id).mergeOwners!, verdict: "not_approved" } } });
    failMergeCheckout.on = false;
    expect(await run({ owner: { oneShot: fake.oneShot }, runner: checks().runner })).toMatchObject([{ result: "failed" }]);
    expect(fake.seen).toHaveLength(2 * once);
    // A new commit on the branch, even one that changes nothing, and so gives the same result: its own review.
    git(shared(), "checkout", "-q", "rf/session-a");
    git(shared(), "commit", "-q", "--allow-empty", "-m", "nothing");
    git(shared(), "checkout", "-q", defaultBranch());
    failMergeCheckout.on = false;
    expect(await run({ owner: { oneShot: fake.oneShot }, runner: checks().runner })).toMatchObject([{ result: "failed" }]);
    expect(fake.seen).toHaveLength(3 * once);
    git(shared(), "checkout", "-q", "rf/session-a");
    write(shared(), AUTH, "export const a = 3;\n");
    git(shared(), "commit", "-qam", "more");
    git(shared(), "checkout", "-q", defaultBranch());
    failMergeCheckout.on = false;
    expect(await run({ owner: { oneShot: fake.oneShot }, runner: checks().runner })).toMatchObject([{ result: "failed" }]);
    expect(fake.seen).toHaveLength(4 * once);
    expect(state(id).unchecked).toEqual({ failures: 1, afterReview: true });
    // A new result: other work is combined first, on a run where nothing fails.
    const fresh = owners();
    failMergeCheckout.on = false;
    branchWith("rf/session-o", { "other.txt": "o\n" });
    const other = queue("rf/session-o");
    patchSession(other, { integrationState: { ...state(other), queuedAt: new Date(Date.UTC(2000, 0, 1)).toISOString() } });
    expect((await run({ owner: { oneShot: fresh.oneShot }, runner: checks().runner })).map((outcome) => outcome.result)).toEqual(["merged", "merged"]);
    expect(fresh.seen.length).toBeGreaterThan(0);
  });
});

describe("an approval of the owners is reused only for the same change", () => {
  afterEach(() => {
    failMergeCheckout.on = false;
  });

  it("reviews the same commit and result again when its approval was of another commit of rf/integration, or names none", async () => {
    setupRepo();
    branchWith("rf/session-a", { [AUTH]: "export const a = 2;\n" });
    const id = queue("rf/session-a");
    const fake = owners(APPROVE, () => void (failMergeCheckout.on = true));
    expect(await run({ owner: { oneShot: fake.oneShot }, runner: checks().runner })).toMatchObject([{ result: "failed" }]);
    const once = fake.seen.length;
    expect(once).toBeGreaterThan(0);
    const first = state(id).mergeOwners!;
    expect(first).toMatchObject({ verdict: "approved", base: git(integrationPath(), "rev-parse", "HEAD").trim() });
    // The same commit and result again: reused.
    failMergeCheckout.on = true;
    expect(await run({ owner: { oneShot: fake.oneShot }, runner: checks().runner })).toMatchObject([{ result: "failed" }]);
    expect(fake.seen).toHaveLength(once);
    // An approval of the same commit and result combined with another commit of rf/integration: another change.
    patchSession(id, { integrationState: { ...state(id), mergeOwners: { ...first, base: "e".repeat(40) } } });
    failMergeCheckout.on = false;
    expect(await run({ owner: { oneShot: fake.oneShot }, runner: checks().runner })).toMatchObject([{ result: "failed" }]);
    expect(fake.seen).toHaveLength(2 * once);
    expect(state(id).mergeOwners).toMatchObject({ commit: first.commit, tree: first.tree, base: first.base });
    // An approval stored by older code, which names no commit of rf/integration, is not reused either.
    const { base: _base, ...older } = state(id).mergeOwners!;
    patchSession(id, { integrationState: { ...state(id), mergeOwners: older } });
    failMergeCheckout.on = false;
    expect(await run({ owner: { oneShot: fake.oneShot }, runner: checks().runner })).toMatchObject([{ result: "failed" }]);
    expect(fake.seen).toHaveLength(3 * once);
  });
});

describe("rf/integration while a merge is tried (it-787)", () => {
  it.each([
    ["every check passes", undefined],
    ["the type check fails", { script: "typecheck" }],
    ["the tests fail", { script: "test" }],
    ["lint fails", { script: "lint" }],
    ["lint times out", { script: "lint", timedOut: true }]
  ])("has not moved during any check when %s, and nothing else can take it", async (_name, failing) => {
    setupRepo();
    branchWith("rf/session-a", { "a.txt": "a\n" });
    queue("rf/session-a");
    const before = git(shared(), "rev-parse", "HEAD");
    const during: Array<{ tip: string; head: string; checkedOut: boolean; forced: boolean }> = [];
    const { runner, seen } = watching(() => {
      during.push({
        tip: tip(),
        head: git(integrationPath(), "rev-parse", "--abbrev-ref", "HEAD"),
        checkedOut: succeeds(shared(), "checkout", "-q", "rf/integration"),
        forced: succeeds(shared(), "branch", "-f", "rf/integration", "rf/session-a")
      });
    }, failing);
    expect(await run({ runner })).toMatchObject([{ result: failing ? "checks_failed" : "merged" }]);
    const ran = ["typecheck", "test", "lint"];
    expect(seen).toEqual(failing ? ran.slice(0, ran.indexOf(failing.script) + 1) : ran);
    expect(during).toEqual(seen.map(() => ({ tip: before, head: "HEAD", checkedOut: false, forced: false })));
    if (failing) expect(tip()).toBe(before);
    else expect(git(shared(), "rev-parse", "rf/integration^1")).toBe(before);
    expect(git(integrationPath(), "symbolic-ref", "HEAD")).toBe("refs/heads/rf/integration");
    expect(existsSync(holdPath())).toBe(false);
    expect(git(shared(), "worktree", "list", "--porcelain")).not.toContain("integration-hold");
  });

  it("gets the recorded merge commit although a check moved the worktree's HEAD", async () => {
    setupRepo();
    branchWith("rf/session-a", { "a.txt": "a\n" });
    const id = queue("rf/session-a");
    const { runner } = watching(() => void git(integrationPath(), "checkout", "-q", "--detach", defaultBranch()));
    expect(await run({ runner })).toMatchObject([{ result: "merged" }]);
    expect(tip()).toBe(state(id).mergedCommit);
    expect(git(shared(), "rev-parse", "rf/integration^2")).toBe(git(shared(), "rev-parse", "rf/session-a"));
  });

  it("recovers the holder a stopped run left", async () => {
    setupRepo();
    branchWith("rf/session-a", { "a.txt": "a\n" });
    queue("rf/session-a");
    await run({ runner: checks().runner });
    git(shared(), "worktree", "add", "-q", "--force", "--no-checkout", holdPath(), "rf/integration");
    branchWith("rf/session-b", { "b.txt": "b\n" });
    queue("rf/session-b");
    expect(await run({ runner: checks().runner })).toMatchObject([{ result: "merged" }]);
    expect(existsSync(holdPath())).toBe(false);
  });

  it.each([
    ["a link to another worktree", (other: string) => symlinkSync(other, holdPath())],
    ["a folder that is not the app's holder", () => write(holdPath(), "mine.txt", "x\n")],
    ["a file", () => writeFileSync(holdPath(), "x\n")]
  ])("merges nothing and removes nothing while the holder's path is %s", async (_name, occupy) => {
    setupRepo();
    branchWith("rf/session-a", { "a.txt": "a\n" });
    const other = join(getSystemSettings().sourceCodeRoot, PROJECT, "other");
    git(shared(), "worktree", "add", "-q", "-b", "rf/other", other);
    git(shared(), "branch", "rf/integration");
    const id = queue("rf/session-a");
    const before = git(shared(), "rev-parse", "HEAD");
    handOver();
    occupy(other);
    const { runner, calls } = checks();
    expect(await run({ runner })).toEqual([]);
    expect(calls).toEqual([]);
    expect(state(id).status).toBe("queued");
    expect(tip()).toBe(before);
    expect(existsSync(join(other, "package.json"))).toBe(true);
    expect(existsSync(holdPath())).toBe(true);
    expect(attention("The integration branch could not be prepared")).toHaveLength(1);
  });

  it("merges nothing when the holder cannot be made", async () => {
    setupRepo();
    branchWith("rf/session-a", { "a.txt": "a\n" });
    // A locked registration without its folder: git will not add the holder again.
    git(shared(), "worktree", "add", "-q", "--detach", "--lock", holdPath());
    rmSync(holdPath(), { recursive: true });
    const id = queue("rf/session-a");
    const before = git(shared(), "rev-parse", "HEAD");
    const { runner, calls } = checks();
    expect(await run({ runner })).toMatchObject([{ result: "refused" }]);
    expect(calls).toEqual([]);
    expect(tip()).toBe(before);
    expect(state(id)).toMatchObject({ status: "queued", attempts: 0 });
    expect(agentStart).not.toHaveBeenCalled();
    expect(attention(HOLD_FAILED)).toHaveLength(1);
  });

  describe("and pushing it", () => {
    const connect = () => connectGithubForUserOrg({ userId: autopilotActorUserId(PROJECT)!, githubOrg: getParentRepositoryByProjectId(PROJECT)!.githubOrg });
    const pushed = () =>
      vi.fn((_input: { branch?: string; expectedCommit?: string }) => ({ ok: true as const, value: { pushed: true as const, branch: "rf/integration", commits: 1 } }));

    async function mergedAndPushed() {
      setupRepo();
      connect();
      branchWith("rf/session-a", { "a.txt": "a\n" });
      queue("rf/session-a");
      const push = pushed();
      expect(await run({ runner: checks().runner, push: push as never })).toMatchObject([{ result: "merged" }]);
      return push;
    }

    it("names the branch and the commit that passed the checks", async () => {
      const push = await mergedAndPushed();
      expect(push.mock.calls.map(([input]) => [input.branch, input.expectedCommit])).toEqual([["rf/integration", tip()]]);
    });

    it.each([
      ["the worktree is on another branch", () => void git(integrationPath(), "checkout", "-q", "-b", "rf/elsewhere")],
      ["the worktree is detached", () => void git(integrationPath(), "checkout", "-q", "--detach")],
      ["the branch moved", () => void git(shared(), "update-ref", "refs/heads/rf/integration", "rf/session-a")],
      ["the branch is a symbolic ref", () => void git(shared(), "symbolic-ref", "refs/heads/rf/integration", "refs/heads/rf/session-a")],
      ["the worktree is gone", () => rmSync(integrationPath(), { recursive: true })],
      // The link leads to the real worktree, still on the branch at the passed commit: only the folder check refuses.
      ["the worktree's folder was replaced by a link to another folder", () => {
        const elsewhere = `${integrationPath()}-moved`;
        renameSync(integrationPath(), elsewhere);
        symlinkSync(elsewhere, integrationPath());
      }],
      ["the app has no record of the commit that passed", () => {
        const { status, mergedSessionIds, queuedSessionIds } = getProjectIntegrationState(PROJECT);
        saveProjectIntegrationState(PROJECT, { status, mergedSessionIds, queuedSessionIds });
      }]
    ])("pushes nothing and raises an item when %s", async (_name, disturb) => {
      await mergedAndPushed();
      disturb();
      const push = pushed();
      await run({ push: push as never });
      expect(push).not.toHaveBeenCalled();
      expect(attention(NOT_PUSHED)).toHaveLength(1);
      expect(getProjectIntegrationState(PROJECT).status).toBe("attention");
    });

    it.each([
      ["reset to the default branch", () => void git(shared(), "update-ref", "refs/heads/rf/integration", defaultBranch())],
      ["deleted", () => void git(shared(), "update-ref", "-d", "refs/heads/rf/integration")]
    ])("does not report nothing to push when the branch was %s before the push", async (_name, disturb) => {
      await mergedAndPushed();
      const passed = tip();
      disturb();
      handOver();
      const result = pushSessionBranch({
        projectId: PROJECT,
        parentRepositoryPath: shared(),
        githubOrg: "o",
        githubRepoName: "r",
        defaultBranch: defaultBranch(),
        fallbackBranch: "rf/integration",
        branch: "rf/integration",
        expectedCommit: passed,
        accessToken: "t",
        mode: "real"
      });
      expect(result).toMatchObject({ ok: false, errorDescription: PUSH_BRANCH_MOVED });
    });

    it("raises the item, and does not call the branch ready, when the push finds it moved", async () => {
      setupRepo();
      connect();
      branchWith("rf/session-a", { "a.txt": "a\n" });
      queue("rf/session-a");
      const push = vi.fn(() => ({ ok: false as const, error: "git_failure" as const, errorDescription: PUSH_BRANCH_MOVED }));
      await run({ runner: checks().runner, push: push as never });
      expect(attention(NOT_PUSHED)).toHaveLength(1);
      expect(getProjectIntegrationState(PROJECT).status).toBe("attention");
      expect(attention(`rf/integration is ready to merge into ${defaultBranch()}`)).toEqual([]);
    });
  });
});

describe("what finished work records and shows", () => {
  const COMMIT = "a".repeat(40);
  /** `fakeRunner`, with object ids for the questions about what is judged. */
  function judging(commit = COMMIT) {
    const fake = fakeRunner({ commit, changedFiles: "lib/auth/session.ts\n" });
    const runner: CheckoutRunner = async (input) => {
      const args = input.args.filter((arg) => arg !== "--no-replace-objects");
      if (args.includes("--no-color")) return { status: 0, stdout: "+export const a = 2;\n", stderr: "", timedOut: false };
      if (args.includes("--name-only")) return { status: 0, stdout: "lib/auth/session.ts\n", stderr: "", timedOut: false };
      if (args[0] === "merge-base" && args[1] !== "--is-ancestor") return { status: 0, stdout: `${"c".repeat(40)}\n`, stderr: "", timedOut: false };
      if (args[0] === "rev-parse" && (args.at(-1) === "HEAD^{commit}" || args.at(-1)!.startsWith("refs/heads/rf/session-"))) return { status: 0, stdout: `${commit}\n`, stderr: "", timedOut: false };
      if (args[0] === "rev-parse" && args.at(-1) === `${commit}^{tree}`) return { status: 0, stdout: `${"d".repeat(40)}\n`, stderr: "", timedOut: false };
      return fake.runner(input);
    };
    return runner;
  }
  const judged = { commit: COMMIT, tree: "d".repeat(40), from: "c".repeat(40) };
  // There is no checkout behind the fake runner, so whether it has scripts is stated too.
  const hasScript = () => true;

  it("records the owners' approval of the commit they judged, and names that commit in a decision", async () => {
    setPolicy("autonomous");
    const session = executingSession();
    const result = await evaluateFinishedSession(session.id, { runner: judging(), hasScript, owner: { oneShot: owners().oneShot, repoRoot: "/nonexistent" }, startAgent: agentStart as never });
    expect(result.action).toBe("accepted");
    const record = getSessionById(session.id)!.reviewRecord!;
    expect(record).toMatchObject({ ...judged, ownersApproved: true, personAccepted: false });
    expect(record.ownerIds.length).toBeGreaterThan(0);
    expect(record.method).toBe(REVIEW_METHOD);

    const asked = executingSession();
    await evaluateFinishedSession(asked.id, { runner: judging(), hasScript, owner: { oneShot: owners(ESCALATE).oneShot, repoRoot: "/nonexistent" }, startAgent: agentStart as never });
    expect(getSessionById(asked.id)!.reviewRecord).toMatchObject({ ...judged, ownersApproved: false });
    const item = listAttentionItems({ status: "open" }).find((entry) => entry.decision?.action.type === "accept_work" && entry.decision.action.sessionId === asked.id)!;
    expect(item.decision!.action).toMatchObject({ reviewedCommit: COMMIT });
  });

  it("asks a person to accept work sent back from a held merge", async () => {
    setPolicy("autonomous");
    const session = executingSession();
    patchSession(session.id, { integrationState: { status: "changes_requested", attempts: 1, queuedAt: "", updatedAt: "", personMustAccept: true } });
    const result = await evaluateFinishedSession(session.id, { runner: judging(), hasScript, owner: { oneShot: owners().oneShot, repoRoot: "/nonexistent" }, startAgent: agentStart as never, gitMode: "mock" });
    expect(result.action).toBe("asked");
  });

  it("records nothing when the branch moved after its checks", async () => {
    setPolicy("autonomous");
    const session = executingSession();
    const inner = judging();
    let heads = 0;
    const runner: CheckoutRunner = async (input) => {
      if (input.args.at(-1) === "HEAD^{commit}" && (heads += 1) === 1) return { status: 0, stdout: `${"e".repeat(40)}\n`, stderr: "", timedOut: false };
      return inner(input);
    };
    await evaluateFinishedSession(session.id, { runner, hasScript, owner: { oneShot: owners().oneShot, repoRoot: "/nonexistent" }, startAgent: agentStart as never });
    expect(heads).toBeGreaterThan(1);
    expect(getSessionById(session.id)!.reviewRecord).toBeUndefined();
  });

  it("reads the change from the commit it records, not from a branch name", async () => {
    const session = executingSession();
    const ranges: string[] = [];
    const inner = judging();
    await reviewFinishedWork(session.id, async (input) => (ranges.push(...input.args.filter((arg) => arg.includes(".."))), inner(input)), { oneShot: owners().oneShot, repoRoot: "/nonexistent" });
    expect([...new Set(ranges)]).toEqual([`${judged.from}..${judged.commit}`]);
  });

  describe("an acceptance given while the work is checked again (M1)", () => {
    const tipOf = () => git(shared(), "rev-parse", "refs/heads/rf/session-a");

    const endTurn = (id: string, lastText = "Nothing new.") => recordAgentTurn(id, { state: "idle", subtype: "success", endedAt: new Date(Date.UTC(2031, 0, 1, 0, 0, (seconds += 1))).toISOString(), lastText });
    let seconds = 0;
    const evaluate = (id: string, commit: string, oneShot = owners().oneShot) =>
      evaluateFinishedSession(id, { runner: judging(commit), hasScript, owner: { oneShot, repoRoot: "/nonexistent" }, startAgent: agentStart as never });

    /** Finished work whose question a person has not answered yet. */
    async function waiting(verdict: Verdict = APPROVE, files: Record<string, string> = { [AUTH]: "export const a = 2;\n" }) {
      setPolicy("guided");
      setupRepo();
      branchWith("rf/session-a", files);
      const session = executingSession();
      patchSession(session.id, { branchName: "rf/session-a" });
      const result = await evaluate(session.id, tipOf(), owners(verdict).oneShot);
      if (result.action !== "asked") throw new Error(result.action);
      const item = listAttentionItems({ status: "open" }).find((entry) => entry.id === result.decisionId)!;
      // As `answerDecision` does, with real git.
      const accept = async () => {
        answerDecisionItem(item.id, { optionId: "accept", answeredByUserId: "u-admin", answeredAt: new Date().toISOString() });
        const outcome = await runDecisionContinuation(getAttentionItem(item.id)!, item.decision!.options[0], undefined, { id: "u-admin", role: "admin" }, { gitMode: "real" });
        setDecisionOutcome(item.id, outcome);
        return outcome;
      };
      return { id: session.id, item, accept };
    }

    /** The review of a merge that makes exactly the tree that was accepted, from the same commit. */
    function mergeReview(id: string, oneShot: unknown = vi.fn()) {
      const session = getSessionById(id)!;
      const { from, tree } = session.reviewRecord!;
      const git = () => ({ status: 1, stdout: "", stderr: "", timedOut: false });
      return reviewMergedChange({ session, path: "/nonexistent", before: from, merged: "f".repeat(40), tree, keptBoth: [], owner: { oneShot } as never, git });
    }

    /** The owners review the accepted commit once more, and a person accepts the earlier question meanwhile. */
    async function acceptedDuring(first: Verdict, again: Verdict, parallel = 2, files?: Record<string, string>) {
      setProjectMaxParallelSessions(PROJECT, parallel);
      const { id, accept } = await waiting(first, files);
      endTurn(id);
      let answered: Promise<string> | undefined;
      const result = await evaluate(id, tipOf(), owners(again, () => void (answered ??= accept())).oneShot);
      expect(await answered).toContain("Work accepted");
      expect(result).toMatchObject({ action: "skipped" });
      expect(getSessionById(id)).toMatchObject({ status: "completed", reviewRecord: { commit: tipOf(), personAccepted: true } });
      expect(agentStart).not.toHaveBeenCalled();
      return id;
    }
    const notices = (id: string) => listAttentionItems({ status: "open" }).filter((item) => item.title.startsWith(`${id} ended before`));
    /** The merge of the accepted work with real git, the record naming the commit, tree and base that git has. */
    const mergeForReal = (id: string, oneShot: unknown) => {
      const { commit, tree, from } = recordFor("rf/session-a");
      patchSession(id, { reviewRecord: { ...getSessionById(id)!.reviewRecord!, commit, tree, from } });
      return run({ runner: checks().runner, owner: { oneShot } as never });
    };

    it.each<[string, Verdict, Verdict]>([
      ["finds nothing", APPROVE, APPROVE],
      ["only repeats what the question showed", ESCALATE, ESCALATE]
    ])("stands when the check of the unchanged turn %s: nothing is asked again and the merge relies on it", async (_name, first, again) => {
      const id = await acceptedDuring(first, again);
      expect(getSessionById(id)!.carriedEscalations).toBeUndefined();
      expect(listAttentionItems({ status: "open" }).filter((item) => item.title.includes(id))).toEqual([]);
      const oneShot = vi.fn();
      expect(await mergeForReal(id, oneShot)).toMatchObject([{ result: "merged" }]);
      expect(oneShot).not.toHaveBeenCalled();
    });

    it("asks the owners at the merge, as before, when it changes a protected file, although the check found nothing; the file then waits before main", async () => {
      const id = await acceptedDuring(APPROVE, APPROVE, 2, { [PROTECTED]: "export const t = 2;\n" });
      const { seen, oneShot } = owners();
      expect(await mergeForReal(id, oneShot)).toMatchObject([{ result: "merged" }]);
      expect(seen.length).toBeGreaterThan(0);
      expect(await waitsBeforeMain(id)).toEqual([PROTECTED]);
    });

    it.each<[string, Record<string, string>, string]>([
      ["a file that cannot be read", { [AUTH]: "export const a = 2;\0\n" }, "could not read all of the merge"]
    ])("asks the owners at the merge, as before, when it changes %s, although the check found nothing", async (_name, files, why) => {
      const id = await acceptedDuring(APPROVE, APPROVE, 2, files);
      const { seen, oneShot } = owners();
      expect(await mergeForReal(id, oneShot)).toMatchObject([{ result: "held" }]);
      expect(seen.length).toBeGreaterThan(0);
      expect(why).toBeTruthy();
      expect(reasonsOf(id)).toContain("unread");
    });

    // Found by an adversarial review of the first version (ADV-S1).
    it.each<[string, Verdict, Verdict, string]>([
      ["an escalation", APPROVE, ESCALATE, "Security asked for a person: A person should look."],
      ["an escalation in other words than the one it showed", ESCALATE, { ...ESCALATE, summary: "NEW-CONCERN" }, "Security asked for a person: NEW-CONCERN"],
      ["a request for changes", APPROVE, CHANGES, "Security asked for changes: No. Requests: Add the missing check."]
    ])("does not settle %s of a newer review of the same commit: it is kept and holds the merge", async (_name, first, again, shown) => {
      const id = await acceptedDuring(first, again);
      expect(getSessionById(id)).toMatchObject({ integrationState: { status: "queued" }, carriedEscalations: [{ ownerName: "Security" }] });
      const oneShot = vi.fn();
      expect(await mergeReview(id, oneShot)).toMatchObject({ verdict: "hold", summary: expect.stringContaining(shown) });
      expect(oneShot).not.toHaveBeenCalled();
      expect(notices(id)).toEqual([]);
    });

    it.each<[string, Verdict]>([["an escalation", ESCALATE], ["a request for changes", CHANGES], ["a review that could not run", { decision: "nonsense" }]])("tells a person about %s of the newer review when nothing is combined", async (_name, again) => {
      const id = await acceptedDuring(APPROVE, again, 1);
      expect(getSessionById(id)!.integrationState).toBeUndefined();
      expect(notices(id)).toMatchObject([{ detail: expect.stringContaining("Security") }]);
    });

    it("lets the merge ask the owners when the newer review could not run", async () => {
      const id = await acceptedDuring(APPROVE, { decision: "nonsense" });
      expect(getSessionById(id)!.carriedEscalations).toBeUndefined();
      expect(await mergeReview(id)).not.toMatchObject({ verdict: "pass" });
    });

    it("lets the merge rely on an ordinary acceptance, and on none given before a newer question was asked", async () => {
      setProjectMaxParallelSessions(PROJECT, 2);
      const { id, accept } = await waiting();
      expect(getSessionById(id)!.reviewRecord!.recheck).toBeUndefined();
      endTurn(id);
      let before: SessionReviewRecord | undefined;
      writeMetadataValue(integrationHeadKey(PROJECT), "c".repeat(40));
      // Read while the app looks up the integration branch for the new question, after it stored what was judged.
      const inner = judging(tipOf());
      const runner: CheckoutRunner = async (input) => {
        if (input.args.some((arg) => arg.includes("refs/heads/rf/integration"))) before = getSessionById(id)!.reviewRecord;
        return inner(input);
      };
      await evaluateFinishedSession(id, { runner, hasScript, owner: { oneShot: owners().oneShot, repoRoot: "/nonexistent" }, startAgent: agentStart as never });
      expect(before).toMatchObject({ commit: tipOf(), recheck: true });
      expect(getSessionById(id)!.reviewRecord!.recheck).toBeUndefined();
      expect(await accept()).toContain("Work accepted");
      expect(await mergeReview(id)).toEqual({ verdict: "pass" });
    });

    it("does not take the same words about another commit for answered", async () => {
      setProjectMaxParallelSessions(PROJECT, 2);
      const { id, accept } = await waiting(ESCALATE);
      git(shared(), "checkout", "-q", "rf/session-a");
      write(shared(), AUTH, "export const a = 3;\n");
      git(shared(), "commit", "-qam", "more");
      git(shared(), "checkout", "-q", defaultBranch());
      endTurn(id);
      let answered: Promise<string> | undefined;
      await evaluate(id, tipOf(), owners(ESCALATE, () => void (answered ??= accept())).oneShot);
      await answered;
      expect(getSessionById(id)!.carriedEscalations).toMatchObject([{ kind: "escalate", commit: tipOf() }]);
    });

    it("lets the merge ask the owners while the newer review has not ended, a restart included", async () => {
      setProjectMaxParallelSessions(PROJECT, 2);
      const { id, accept } = await waiting();
      endTurn(id);
      // The check starts and the app stops before it concludes anything.
      const { agentTurn } = getSessionById(id)!;
      await checkFinishedTurn(id, { id: agentTurn!.id, endedAt: agentTurn!.endedAt!, lastText: "Nothing new." }, { runner: judging(tipOf()), hasScript });
      expect(await accept()).toContain("Work accepted");
      expect(getSessionById(id)!.reviewRecord).toMatchObject({ personAccepted: true });
      expect(await mergeReview(id)).not.toMatchObject({ verdict: "pass" });
    });

    it("does not settle what another open question about the same commit shows", async () => {
      setProjectMaxParallelSessions(PROJECT, 2);
      const { id, accept } = await waiting();
      endTurn(id);
      expect(await evaluate(id, tipOf(), owners(ESCALATE).oneShot)).toMatchObject({ action: "asked" });
      expect(await accept()).toContain("Work accepted");
      expect(await mergeReview(id)).toMatchObject({ verdict: "hold", summary: expect.stringContaining("Security asked for a person: A person should look.") });
    });

    // Found by the second review (ADV2-LOOP): the older question brought its point back after every answer.
    it.each<[string, Verdict]>([["an escalation", ESCALATE], ["a request", CHANGES], ["a missing review", { decision: "nonsense" }]])("asks once about %s of another open question, however often the work comes back unchanged", async (kind, verdict) => {
      setProjectMaxParallelSessions(PROJECT, 2);
      const { id, accept } = await waiting();
      endTurn(id);
      let other: string | undefined;
      if (verdict === CHANGES) {
        // A request alone goes back, so it stands in a question only beside another reason: here the question is made by hand.
        const points = [{ ownerId: "o", ownerName: "Security", kind: "request" as const, text: "No." }];
        other = requestDecision({ projectId: PROJECT, dedupeKey: `accept:${id}:other`, title: "Other", question: "?", context: "", options: [], ruleId: "owner_review", action: { type: "accept_work", sessionId: id, reviewedCommit: tipOf(), points } }).item.id;
      } else {
        const result = await evaluate(id, tipOf(), owners(verdict).oneShot);
        other = result.action === "asked" ? result.decisionId : undefined;
      }
      expect(other).toBeTruthy();
      expect(await accept()).toContain("Work accepted");
      // Nobody answered it yet, so the merge is held for it and its question stays open.
      expect(getSessionById(id)!.carriedEscalations).toMatchObject([{ ownerName: "Security" }]);
      expect(holdForUnanswered(getSessionById(id)!)).toBeDefined();
      expect(getAttentionItem(other!)!.status).toBe("open");
      const left: number[] = [];
      for (let round = 0; round < 3; round += 1) {
        transitionSessionStatus(id, "executing");
        endTurn(id);
        const asked = await evaluate(id, tipOf(), owners(APPROVE).oneShot);
        if (asked.action !== "asked") throw new Error(asked.action);
        const item = getAttentionItem(asked.decisionId)!;
        if (round === 0 && kind !== "a missing review") expect(item.detail).toContain(verdict === CHANGES ? "Security asked for changes: No." : "A person should look.");
        answerDecisionItem(item.id, { optionId: "accept", answeredByUserId: "u-admin", answeredAt: new Date().toISOString() });
        expect(await runDecisionContinuation(getAttentionItem(item.id)!, item.decision!.options[0], undefined, { id: "u-admin", role: "admin" }, { gitMode: "real" })).toContain("Work accepted");
        left.push(getSessionById(id)!.carriedEscalations?.length ?? 0);
        expect(holdForUnanswered(getSessionById(id)!)).toBeUndefined();
      }
      expect(left).toEqual([0, 0, 0]);
      expect(getAttentionItem(other!)!.status).toBe("dismissed");
    });

    it("holds the merge that had already relied on it when the newer review ends during the merge", async () => {
      const id = merging();
      const before = git(shared(), "rev-parse", "HEAD");
      const { runner } = checks();
      const during: typeof runner = async (input) => {
        carryPoints(id, [{ ownerId: "o", ownerName: "Security", kind: "escalate", text: "LATE-CONCERN" }]);
        return runner(input);
      };
      expect(await run({ runner: during, owner: owners() })).toMatchObject([{ result: "held" }]);
      expect(tip()).toBe(before);
      expect(reasonsOf(id)).toEqual(["unanswered"]);
      expect(heldText(id)).toContain("Security asked for a person: LATE-CONCERN");
    });

    function merging() {
      setupRepo();
      branchWith("rf/session-a", { [AUTH]: "export const a = 2;\n" });
      return queue("rf/session-a", { ownersApproved: true, personAccepted: true });
    }

    it("never carries to a new commit: the approval is gone before the new one is checked", async () => {
      const { id, accept } = await waiting();
      git(shared(), "checkout", "-q", "rf/session-a");
      write(shared(), AUTH, "export const a = 3;\n");
      git(shared(), "commit", "-qam", "more");
      git(shared(), "checkout", "-q", defaultBranch());
      endTurn(id);
      let answered: Promise<string> | undefined;
      await evaluate(id, tipOf(), owners(APPROVE, () => void (answered ??= accept())).oneShot);
      await answered;
      expect(getSessionById(id)!.reviewRecord?.personAccepted ?? false).toBe(false);
    });

    it.each<[string, (id: string) => void, string]>([
      ["asks something", () => undefined, "Should I also update the documents?"],
      [
        "made a new commit",
        () => {
          git(shared(), "checkout", "-q", "rf/session-a");
          write(shared(), AUTH, "export const a = 3;\n");
          git(shared(), "commit", "-qam", "more");
          git(shared(), "checkout", "-q", defaultBranch());
        },
        "Nothing new."
      ],
      ["was resumed after its acceptance", (id) => void patchSession(id, { reviewRecord: { ...getSessionById(id)!.reviewRecord!, personAccepted: true } }), "Nothing new."],
      // The operator's yes does not outlive a later turn, whoever ends that one.
      ["was resumed after the operator's acceptance", (id) => void patchSession(id, { reviewRecord: { ...getSessionById(id)!.reviewRecord!, operatorAccepted: true } }), "Nothing new."]
    ])("drops the earlier approval at once when the agent %s", async (_name, prepare, lastText) => {
      const { id } = await waiting();
      expect(getSessionById(id)!.reviewRecord).toBeTruthy();
      prepare(id);
      endTurn(id, lastText);
      let during: SessionReviewRecord | undefined | "not read" = "not read";
      // Read when the first check runs, long before anything is reviewed or stored again.
      const inner = judging(tipOf());
      const runner: CheckoutRunner = async (input) => {
        if (input.command === "npm" && during === "not read") during = getSessionById(id)!.reviewRecord;
        return inner(input);
      };
      await evaluateFinishedSession(id, { runner, hasScript, owner: { oneShot: owners().oneShot, repoRoot: "/nonexistent" }, startAgent: agentStart as never });
      if (during === "not read") during = getSessionById(id)!.reviewRecord;
      expect(during).toBeUndefined();
    });

    it("drops the earlier approval before the work goes back for changes", async () => {
      const { id } = await waiting();
      endTurn(id);
      agentStart.mockImplementationOnce(async (input: { sessionId: string }) => {
        expect(getSessionById(id)!.reviewRecord).toBeUndefined();
        return { ok: true as const, runtimeSessionId: `rs-${input.sessionId}`, alreadyRunning: false };
      });
      expect(await evaluate(id, tipOf(), owners(CHANGES).oneShot)).toMatchObject({ action: "owner_changes_requested" });
      expect(agentStart).toHaveBeenCalledTimes(1);
      expect(getSessionById(id)!.reviewRecord).toBeUndefined();
    });
  });

  it("names the commit the base branch is at, which moves even when the change is measured from the same commit", async () => {
    setupRepo();
    git(shared(), "branch", "rf/integration");
    branchWith("rf/session-a", { [AUTH]: "export const a = 2;\n" });
    const session = executingSession();
    git(shared(), "checkout", "-q", "rf/session-a");
    const read = () => readSessionChange(session.id, defaultCheckoutRunner);
    const first = await read();
    expect(first).toMatchObject({ baseTip: tip(), judged: { from: tip() } });
    git(shared(), "checkout", "-q", "rf/integration");
    write(shared(), "docs/security/other.md", "x\n");
    git(shared(), "add", "-A");
    git(shared(), "commit", "-qm", "an owner's area");
    git(shared(), "checkout", "-q", "rf/session-a");
    const second = await read();
    expect(second!.judged).toEqual(first!.judged);
    expect(second!.baseTip).toBe(tip());
    expect(second!.baseTip).not.toBe(first!.baseTip);
  });

  it("shows the owners of reworked work what the review of the merge asked for", async () => {
    const session = executingSession({ lastText: "I added the check." });
    patchSession(session.id, { integrationState: { status: "changes_requested", attempts: 1, queuedAt: "", updatedAt: "", reviewRequests: ["Security: MERGE-REQUEST."] } });
    const direct = owners();
    await reviewFinishedWork(session.id, judging(), { oneShot: direct.oneShot, repoRoot: "/nonexistent" });
    expect(direct.seen[0].prompt).toContain("MERGE-REQUEST");
    expect(direct.seen[0].prompt).toContain("I added the check.");

    setPolicy("balanced");
    const workflow = owners();
    await evaluateFinishedSession(session.id, { runner: judging(), hasScript, owner: { oneShot: workflow.oneShot, repoRoot: "/nonexistent" }, startAgent: agentStart as never, gitMode: "mock" });
    expect(workflow.seen[0].prompt).toContain("MERGE-REQUEST");
  });
});

describe("the v24 upgrade", () => {
  it("runs twice, and on a database with no version", () => {
    for (const version of ["23", "0"]) {
      writeMetadataValue("data_schema_version", version);
      runDataUpgrades();
      runDataUpgrades();
      expect(getDataSchemaVersionForTests()).toBe(CURRENT_DATA_SCHEMA_VERSION);
    }
  });
});

describe("requests of several owners at a merge, with real git", () => {
  const MARKED = "Reverses an earlier request: keep the key sk-ant-abcdefghijklmnopqrstuvwx where it was.";
  const DB = "lib/mock-db.ts";

  /** `Architect` and `Security` answer for themselves; lib/mock-db.ts takes both. */
  function both(architect: Record<string, unknown>, security: Record<string, unknown>) {
    const oneShot = async (input: ClaudeOneShotInput) => ({ ok: true as const, text: JSON.stringify((input.systemPrompt ?? "").includes("docs/security/") ? security : architect), costUsd: 0.01 });
    return { oneShot };
  }

  function merge(record?: Partial<SessionReviewRecord>, extra: Record<string, string> = {}) {
    setupRepo();
    branchWith("rf/session-a", { [DB]: "export const db = 2;\n", ...extra });
    return queue("rf/session-a", record);
  }

  const request = (reason: string) => ({ decision: "request_changes", summary: "No.", reasons: [reason] });

  // Point 8 of the review of batch 2: a loosening the session named is settled at the merge only on the merge's own
  // reviews, never on what the owners said of the finished work.
  describe("a loosening the session named, settled by the owners at the merge", () => {
    const NAMED = "The list page shows 50 rows instead of 20.";
    const SECURITY = {
      decision: "approve",
      summary: "Fine.",
      unnamedLoosenings: [],
      weakeningVerdicts: [
        { file: DECLARED_LOOSENINGS, verdict: "weakens", reason: "It is built.", changeLog: "new_loosening", exploit: "not_exploitable", exploitReason: "It shows more rows to the same people." },
        { file: declaredItem(1), verdict: "weakens", reason: "It is built.", exploit: "not_exploitable", exploitReason: "It shows more rows to the same people." }
      ]
    };
    const naming = () => {
      const id = merge();
      patchSession(id, { reportedLoosenings: { turnEndedAt: "t", loosenings: [NAMED] } });
      return id;
    };
    const settledAt = (where: string) => listAutopilotAudit(PROJECT, 500).filter(({ ruleId, summary }) => ruleId === "owners_settled_weakening" && summary.includes(`in the ${where.toLowerCase()} of `));

    it("is settled when every other owner approved this merge having seen all of it", async () => {
      const id = naming();
      expect(await run({ runner: checks().runner, owner: both(APPROVE, SECURITY) })).toMatchObject([{ result: "merged" }]);
      expect(state(id).status).toBe("merged");
      expect(settledAt("Merge")).toHaveLength(1);
    });

    it.each([
      ["another owner could not review this merge", { decision: "maybe" }],
      ["another owner leaves this merge to a person", ESCALATE]
    ])("is not settled when %s, whatever was said of the finished work", async (_name, architect) => {
      const id = naming();
      expect(await run({ runner: checks().runner, owner: both(architect, SECURITY) })).toMatchObject([{ result: "held" }]);
      expect(state(id).status).not.toBe("merged");
      expect(settledAt("Merge")).toEqual([]);
    });
  });

  it("sends every request back with the other owner's question for a person", async () => {
    const id = merge();
    const owner = both({ ...ESCALATE, summary: "ESCALATION-TEXT" }, { ...request("Use the helper."), reasons: ["Use the helper.", "Add a test.", "Say why."] });
    expect(await run({ runner: checks().runner, owner })).toMatchObject([{ result: "changes_requested" }]);
    const message = agentStart.mock.calls[0][0].message!;
    for (const line of ["- Security: Use the helper.", "- Security: Add a test.", "- Security: Say why.", "- Architect asked for a person: ESCALATION-TEXT"]) expect(message).toContain(line);
    expect(getSessionById(id)!.carriedEscalations).toMatchObject([{ ownerName: "Architect", kind: "escalate" }]);
  });

  // Changed on 2026-12-27 (decision 0066): a request for changes goes back to the agent first, also beside a file that
  // cannot be read; the other owner's question for a person goes with it and is asked when the work returns.
  it("sends the work back at once for a file that cannot be read when one owner asks for changes and another for a person", async () => {
    const id = merge(undefined, { [AUTH]: "export const a = 2; // \u0000\n" });
    const owner = both({ ...ESCALATE, summary: "ESCALATION-TEXT" }, request("Use the helper."));
    expect(await run({ runner: checks().runner, owner })).toMatchObject([{ result: "changes_requested" }]);
    for (const text of ["ESCALATION-TEXT", "Use the helper."]) expect(agentStart.mock.calls[0][0].message).toContain(text);
    expect(state(id)).toMatchObject({ personMustAccept: true });
    expect(state(id).mustAskHeld).toBeUndefined();
  });

  it("holds work completed without an answer to what an owner left for a person, without asking the owners", async () => {
    const id = merge({ ownersApproved: true, personAccepted: true });
    const before = git(shared(), "rev-parse", "HEAD");
    patchSession(id, { carriedEscalations: [{ id: "esc-1", ownerId: "o", ownerName: "Architect", kind: "escalate", text: "CARRIED-QUESTION", at: "2026-12-26T00:00:00.000Z" }] });
    const oneShot = vi.fn();
    expect(await run({ runner: checks().runner, owner: { oneShot } })).toMatchObject([{ result: "held" }]);
    expect(oneShot).not.toHaveBeenCalled();
    expect(tip()).toBe(before);
    expect(reasonsOf(id)).toEqual(["unanswered"]);
    expect(heldText(id)).toContain("Architect asked for a person: CARRIED-QUESTION");
  });

  // Point 7 of the review of batch 2: files read whole but too large for one look follow in further passes at the merge,
  // as at finished work; only what does not fit even then holds the merge, in a true sentence.
  const bigFiles = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`lib/auth/part-${index}.ts`, `${Array.from({ length: 300 }, (_, line) => `export const v${index}_${line} = "${"x".repeat(80)}";`).join("\n")}\n`]));
  const countingBoth = (architect: Record<string, unknown>, security: Record<string, unknown>) => {
    const prompts: string[] = [];
    const { oneShot } = both(architect, security);
    return { prompts, oneShot: async (input: ClaudeOneShotInput) => (prompts.push(input.prompt), oneShot(input)) };
  };

  it("shows the owners files too large for one look in further passes, and merges when each pass approves", async () => {
    merge(undefined, bigFiles(3));
    const owner = countingBoth(APPROVE, APPROVE);
    expect(await run({ runner: checks().runner, owner })).toMatchObject([{ result: "merged" }]);
    // Each file's last line reached the owner of lib/auth in some pass, and not all in the first.
    for (const index of [0, 1, 2]) expect(owner.prompts.some((prompt) => prompt.includes(`v${index}_299 =`)), `part-${index}`).toBe(true);
    expect(owner.prompts.filter((prompt) => [0, 1, 2].some((index) => prompt.includes(`v${index}_299 =`))).length).toBeGreaterThan(1);
  });

  it("says that files read whole but too large to show the owners even in further passes were not checked, not that the app could not read them", async () => {
    const id = merge(undefined, bigFiles(MAX_REVIEW_PASSES + 3));
    expect(await run({ runner: checks().runner, owner: both(APPROVE, APPROVE) })).toMatchObject([{ result: "held" }]);
    expect(reasonsOf(id)).toContain("unshown");
    expect(reasonsOf(id)).not.toContain("unread");
    expect(heldText(id)).toContain("Part of this change did not fit in what one of its owners was shown, so that owner did not check all of it.");
    expect(heldText(id)).not.toContain("could not read");
    expect(state(id).reviewRequests!.join("\n")).toContain("Part of the merge did not fit in what one of its owners was shown, so that owner did not check it: lib/auth/part-");
  });

  // Review of e50a1872: a file one owner had no room for, which another owner of it saw whole and approved, is not missing.
  it("does not hold for a file one owner had no room for where another owner of it saw it whole and approved", () => {
    const owner = (name: string, more: Partial<OwnerDecisionSummary>): OwnerDecisionSummary => ({ ownerId: `pb-${name}`, ownerName: name, decision: "approve", summary: "Fine.", files: ["lib/auth/a.ts", "lib/auth/b.ts"], ...more });
    const cramped = owner("Security", { unseen: ["lib/auth/a.ts", "lib/auth/b.ts"], unseenForRoom: ["lib/auth/a.ts", "lib/auth/b.ts"], decision: "escalate" });
    expect(unshownFiles([cramped, owner("Architect", { unseen: ["lib/auth/b.ts"] })], [])).toEqual(["lib/auth/b.ts"]);
    expect(unshownFiles([cramped, owner("Architect", { decision: "request_changes" })], [])).toEqual(["lib/auth/a.ts", "lib/auth/b.ts"]);
    expect(unshownFiles([cramped, owner("Architect", { files: ["lib/other.ts"] })], [])).toEqual(["lib/auth/a.ts", "lib/auth/b.ts"]);
    expect(unshownFiles([cramped], ["lib/auth/a.ts"])).toEqual(["lib/auth/b.ts"]);
  });

  it("still says a file that cannot be read beside files too large to show is one the app could not read", async () => {
    const id = merge(undefined, { ...bigFiles(MAX_REVIEW_PASSES + 3), [AUTH]: "export const a = 2; // \u0000\n" });
    expect(await run({ runner: checks().runner, owner: both(APPROVE, APPROVE) })).toMatchObject([{ result: "held" }]);
    expect(reasonsOf(id)).toEqual(expect.arrayContaining(["unread", "unshown"]));
    expect(heldText(id)).toContain(AUTH);
  });

  // Decision 0066: a person's yes to one owner's question does not stand in for another owner who could not look.
  it("holds the merge for an owner who could not look beside one who leaves it to a person, each a reason of its own", async () => {
    const id = merge();
    expect(await run({ runner: checks().runner, owner: both({ ...ESCALATE, summary: "ESCALATION-TEXT" }, { decision: "maybe" }) })).toMatchObject([{ result: "held" }]);
    expect(reasonsOf(id).sort()).toEqual(["escalated", "not_reviewed"]);
    expect(heldText(id)).toContain("Security could not look at this change.");
  });

  describe("a summary longer than fits (D19)", () => {
    const PROSE = "The owner explains this at length. ".repeat(150);
    const requests = Array.from({ length: 12 }, (_, at) => `REQUEST-${at + 1} of the last owner.`);

    it("still lists every request of every owner, and cuts the prose instead", async () => {
      expect(PROSE.length).toBeGreaterThan(5000);
      // A file that cannot be read holds the merge although it asks for changes: only the Quality Manager's request is there.
      const id = merge(undefined, { [AUTH]: "export const a = 2; // \u0000\n" });
      const owner = both({ ...ESCALATE, summary: PROSE }, { decision: "request_changes", summary: PROSE, reasons: [MARKED, ...requests] });
      expect(await run({ runner: checks().runner, owner })).toMatchObject([{ result: "held" }]);
      const [item] = openReviews();
      // More than the app sends back to an agent at once: a person sees them all the same, and no line says otherwise.
      for (const text of [...requests, "Architect recommends: Look.", "could not read all of the merge"]) {
        expect(item.detail).toContain(text);
        expect(state(id).reviewRequests!.join("\n")).toContain(text);
      }
      expect(item.detail).not.toContain("reasons omitted");
    });

    // Found by an adversarial review of the first version (ADV-B3).
    it("shows what an escalating owner recommends when its summary is long", async () => {
      merge(undefined, { [AUTH]: "export const a = 2; // \u0000\n" });
      const owner = both({ ...ESCALATE, summary: `Short escalation. ${PROSE}`, recommendation: "REC-UNIQUE-WORDS keep it out" }, { decision: "request_changes", summary: PROSE, reasons: [MARKED, ...requests] });
      expect(await run({ runner: checks().runner, owner })).toMatchObject([{ result: "held" }]);
      const [item] = openReviews();
      for (const text of ["Short escalation.", "REC-UNIQUE-WORDS"]) expect(item.detail).toContain(text);
    });

    it.each([5, 150])("lists the requests of work that a person must accept again, secrets hidden (%s sentences)", async (sentences) => {
      const id = merge();
      const stored = [`Security: ${"Explained at length. ".repeat(sentences)}`, ...requests.map((request) => `Security: ${request}`), "Security: Remove sk-ant-abcdefghijklmnopqrstuvwx."];
      patchSession(id, { integrationState: { ...state(id), reacceptanceRequired: true, reviewRequests: stored } });
      expect(await run({ runner: checks().runner, owner: owners() })).toMatchObject([{ result: "held" }]);
      for (const text of [...requests, "Remove [REDACTED]."]) expect(heldText(id)).toContain(text);
      expect(JSON.stringify(state(id).mustAskHeld)).not.toContain("sk-ant-abcdef");
    });

    it("keeps one request of the longest size whole for a later question", async () => {
      const id = merge(undefined, { [AUTH]: "export const a = 2; // \u0000\n" });
      const longest = `${"x".repeat(1990)} LAST-WORD`;
      await run({ runner: checks().runner, owner: both(ESCALATE, { decision: "request_changes", summary: "No.", reasons: [MARKED, longest] }) });
      expect(state(id).reviewRequests!.join("\n")).toContain("LAST-WORD");
    });

    it("lists the requests behind an escalation of Security's own", async () => {
      // Not the protected policy itself, which waits for the day's question before the owners look (decision 0066).
      const id = merge(undefined, { "docs/security/hosts.md": "# Hosts\nNEW\n" });
      const weakening = { decision: "request_changes", summary: PROSE, reasons: requests, weakeningVerdicts: [{ file: "docs/security/hosts.md", verdict: "weakens", why: "It drops a rule." }] };
      // A weakening Security found is left to a person (combineOwnerDecisions); a send-back would carry every request.
      expect(await run({ runner: checks().runner, owner: both({ ...ESCALATE, summary: PROSE }, weakening) })).toMatchObject([{ result: "held" }]);
      expect(reasonsOf(id)).toContain("escalated");
      for (const text of requests) expect(state(id).reviewRequests!.join("\n")).toContain(text);
    });
  });

  it("holds a marked reversal for a person, says who marked it, and sends nothing back by itself", async () => {
    const id = merge();
    const before = git(shared(), "rev-parse", "HEAD");
    const owner = both({ ...ESCALATE, summary: "ESCALATION-TEXT" }, request(MARKED));
    expect(await run({ runner: checks().runner, owner })).toMatchObject([{ result: "held" }]);
    expect(tip()).toBe(before);
    expect(agentStart).not.toHaveBeenCalled();
    const [item] = openReviews();
    expect(item.detail).toContain("Security marked a request that reverses");
    expect(item.detail).toContain("ESCALATION-TEXT");
    // The item checked for the raw text below carries the question a person is asked.
    expect(item.decision?.question).toBeTruthy();
    // What a send-back would carry: the app's note and the requests, as the app's own send-back would have.
    expect(state(id).reviewRequests).toEqual([
      expect.stringContaining("Security marked a request that reverses"),
      "Architect: ESCALATION-TEXT",
      "Architect recommends: Look.",
      "Security: Reverses an earlier request: keep the key [REDACTED] where it was."
    ]);
    expect(JSON.stringify([item, state(id), listAutopilotAudit(PROJECT, 500)])).not.toContain("sk-ant-abcdef");
  });

  it("names a file that cannot be read beside a marked reversal", async () => {
    const id = merge(undefined, { [AUTH]: "export const a = 2; // \u0000\n" });
    expect(await run({ runner: checks().runner, owner: both(APPROVE, request(MARKED)) })).toMatchObject([{ result: "held" }]);
    expect(openReviews()[0].detail).toContain("could not read all of the merge");
    expect(state(id).reviewRequests!.join("\n")).toContain(AUTH);
  });

  it.each([
    ["approved by the owners", true, "merged"],
    ["not approved by the owners", false, "held"]
  ])("keeps the skip condition as it was for a result %s", async (_case, ownersApproved, result) => {
    setupRepo();
    branchWith("rf/session-a", { [DB]: "export const db = 2;\n" });
    queue("rf/session-a", { ownersApproved, ownerIds: ownersApproved ? ownerIds() : [] });
    expect(await run({ runner: checks().runner, owner: both(APPROVE, request(MARKED)) })).toMatchObject([{ result }]);
  });
});
