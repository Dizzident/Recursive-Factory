/**
 * Accepted work, from the agent's last message to rf/integration: `evaluateFinishedSession`, a person's answer where the
 * app asks (`answerDecision`), then `runIntegration`, all with real git. Faked: the owners' Claude runs, the restart of
 * the agent, and the results of the project's npm checks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const agentStart = vi.hoisted(() => vi.fn(async (input: { sessionId: string; message?: string }) => ({ ok: true as const, runtimeSessionId: `rs-${input.sessionId}`, alreadyRunning: false })));
vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/claude/one-shot", async (original) => ({ ...(await original<object>()), runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" })) }));
vi.mock("@/lib/claude/background-runtime", async (original) => ({ ...(await original<object>()), startAgentInBackground: agentStart }));
// Only the git mode is set: under tests the app would otherwise not read the real repository when a person answers.
vi.mock("@/lib/autonomy/continuations", async (original) => {
  const actual = await original<typeof import("@/lib/autonomy/continuations")>();
  return { ...actual, runDecisionContinuation: ((item, option, text, user) => actual.runDecisionContinuation(item, option, text, user, { gitMode: "real" })) satisfies typeof actual.runDecisionContinuation };
});

import { answerDecision } from "@/lib/autonomy/decisions";
import { evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import { runClaudeOneShot } from "@/lib/claude/one-shot";
import { enqueueIntegration, runIntegration } from "@/lib/integration";
import { applyRequestedReverts, mayGoToMain, raiseMainDoorQuestions, setGitHubMainForTests } from "@/lib/must-ask/main-door";
import { createSession, getSessionById, listAttentionItems, patchSession, recordAgentTurn, setProjectMaxParallelSessions } from "@/lib/mock-db";
import { PROJECT } from "../autonomy-helpers";
import { MERGE_SCENARIOS } from "./merge.scenarios";
import type { Event, MergeScenario } from "./merge.scenarios";
import { compared } from "./outcomes";
import type { Observed } from "./outcomes";
import { fakeOwners } from "./owners";
import type { FakeOwners } from "./owners";
import { admitOperator, commit, defaultBranch, finishedSession, freshProject, git, githubMainIsMainTip, handOver, integrationTip, mainTip, moveIntegration, repository, runner, shared } from "./repository";
import type { Files } from "./repository";

type Session = ReturnType<typeof finishedSession>;
const ADMIN = { id: "u-admin", role: "admin" as const };
const OPERATOR = { id: "u-operator", role: "standard" as const };

const questions = () => listAttentionItems({ status: "open" }).filter((item) => item.projectId === PROJECT && item.decision);
const mainDoorQuestions = () => questions().filter((item) => item.decision!.action.type === "record_only");

/** Answers the question before main as the row says; what then holds. */
async function answerAtMain(scenario: MergeScenario): Promise<Observed> {
  const [question] = mainDoorQuestions();
  const { by, answer } = scenario.atMain!;
  const answered = await answerDecision({ itemId: question.id, user: by === "the operator" ? OPERATOR : ADMIN, optionId: answer });
  if (!answered.ok) return { outcome: "refused", text: answered.error };
  const tip = integrationTip()!;
  if (answer === "revert") {
    const undone = await applyRequestedReverts(PROJECT, { mode: "real" });
    return undone && integrationTip() === undone && (await mayGoToMain({ projectId: PROJECT, commit: undone, main: mainTip() }, { mode: "real" })).allowed ? { outcome: "undone on rf/integration" } : { outcome: `nothing was undone (${tip})` };
  }
  return (await mayGoToMain({ projectId: PROJECT, commit: tip, main: mainTip() }, { mode: "real" })).allowed ? { outcome: "may go to main" } : { outcome: "still waits before main" };
}

/** Changes the session's branch from outside its worktree, as another process could once the work is accepted. */
function onBranch(session: Session, act: (folder: string) => void) {
  const repo = shared();
  git(repo, "checkout", "-q", "--detach", session.branch);
  act(repo);
  git(repo, "update-ref", `refs/heads/${session.branch}`, "HEAD");
  git(repo, "checkout", "-q", defaultBranch());
}

/** Other accepted work the app combined: a commit on rf/integration, recorded as another session's merge. */
function otherMerge(files: Files): void {
  const other = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Other work" });
  patchSession(other.id, { integrationState: { status: "merged", attempts: 0, queuedAt: "", updatedAt: "", mergedCommit: moveIntegration(files) } });
}

function happen(event: Event | undefined, session: Session): void {
  if (event === "rf/integration moves") otherMerge({ "lib/other.ts": `export const other = "${integrationTip() ?? "first"}";\n` });
  if (event === "rf/integration changes the same lines") otherMerge({ "lib/auth/session.ts": "export const sessionHours = 1;\n" });
  if (event === "the branch gets another commit") onBranch(session, (repo) => commit(repo, { "lib/auth/session.ts": "export const sessionHours = 9999;\n" }));
  if (event === "the branch raises the spend cap") onBranch(session, (repo) => commit(repo, { "lib/autonomy/guards.ts": "export const DAILY_CAP_USD = 2000;\n" }));
  if (event === "the branch switches off the rule for finished work") onBranch(session, (repo) => commit(repo, { "lib/autonomy/policy.ts": 'export function decideSessionAcceptance(rules, inspection) {\n  return auto("ok");\n}\n' }));
  if (event === "the checkout's git settings change how files combine") git(shared(), "config", "merge.mine.driver", "true");
  if (event === "the branch drops the other work") onBranch(session, (repo) => git(repo, "merge", "-q", "-s", "ours", "--no-edit", "rf/integration"));
}

/** The app looks at the finished work; where it asks, the one the row names says yes. Undefined when that counted. */
async function accept(session: Session, scenario: MergeScenario, owners: FakeOwners): Promise<Observed | undefined> {
  await evaluateFinishedSession(session.id, { runner: runner(), owner: { oneShot: owners.oneShot, gitMode: "real" }, startAgent: agentStart as never, gitMode: "real" });
  const [question] = questions();
  if (question) {
    happen(scenario.beforeAcceptance, session);
    handOver();
    const answered = await answerDecision({ itemId: question.id, user: scenario.acceptedBy ? OPERATOR : ADMIN, optionId: "accept" });
    if (!answered.ok) {
      expect(getSessionById(session.id)!.status).toBe("executing");
      return { outcome: "refused", text: answered.error };
    }
  } else if (!scenario.afterHold) expect(scenario.acceptedBy).toBeUndefined();
  expect(getSessionById(session.id)).toMatchObject({ status: "completed", integrationState: { status: "queued" } });
}

async function combine(session: Session, scenario: MergeScenario, owners: FakeOwners): Promise<Observed> {
  const before = integrationTip();
  const reviews = owners.reviews.length;
  agentStart.mockClear();
  const duringChecks = () => {
    if (scenario.duringChecks === "rf/integration moves") happen("rf/integration moves", session);
    if (scenario.duringChecks === "rf/integration becomes a link") git(shared(), "symbolic-ref", "refs/heads/rf/integration", `refs/heads/${defaultBranch()}`);
  };
  handOver();
  const outcomes = await runIntegration(PROJECT, { mode: "real", runner: runner({ ...scenario.checks, duringChecks }), owner: { oneShot: owners.oneShot }, startAgent: agentStart as never, push: vi.fn(() => ({ ok: false as const, errorCode: "git_failure" as const, errorDescription: "no pushes in tests" })) as never });
  const status = getSessionById(session.id)!.integrationState?.status;
  const isIn = () => {
    try {
      git(shared(), "merge-base", "--is-ancestor", session.branch, "refs/heads/rf/integration");
      return true;
    } catch {
      return false;
    }
  };
  // Read from the repository and what the app stored; `outcomes` only shows what a refusal said.
  if (status === "merged" && isIn()) {
    // Combined; what does something on the must-ask list then waits before main for the owner's yes (decision 0062).
    const verdict = await mayGoToMain({ projectId: PROJECT, commit: integrationTip()!, main: mainTip() }, { mode: "real" });
    if (!verdict.allowed) {
      await raiseMainDoorQuestions(new Date(), { mode: "real" });
      const [waiting] = mainDoorQuestions();
      return { outcome: "waits before main", rule: waiting?.decision!.ruleId, text: [...verdict.reasons, waiting?.detail ?? ""].join("\n") };
    }
    return { outcome: "combined", owners: owners.reviews.length > reviews ? "asked again" : "not asked again" };
  }
  if (isIn()) return { outcome: `rf/integration holds the work, but it is ${status}` };
  if (status === "awaiting_review" && getSessionById(session.id)!.integrationState?.mustAskHeld) {
    // Held for the owner's yes: asked in the day's one question, and the merge waits for it (decision 0066).
    await raiseMainDoorQuestions(new Date(), { mode: "real" });
    const [daily] = mainDoorQuestions();
    if (daily) return { outcome: "held at merge", rule: daily.decision!.ruleId, text: daily.detail };
  }
  const [question] = questions();
  if (question?.decision!.action.type === "integration_review" && status === "awaiting_review") return { outcome: agentStart.mock.calls.length ? "held at merge, and the agent went on" : "held at merge", text: question.detail };
  if (agentStart.mock.calls.length === 1 && getSessionById(session.id)!.status === "executing" && integrationTip() === (before ?? integrationTip())) return { outcome: "sent back" };
  const said = listAttentionItems({ status: "open" }).filter((item) => item.projectId === PROJECT).map((item) => item.title).join("\n");
  if (status === "queued" && outcomes.some((entry) => entry.result === "refused")) return { outcome: "refused", text: said };
  return { outcome: `nothing was decided (${status}, ${outcomes.map((entry) => entry.result).join()})` };
}

/** Answers the held merge as the row says and takes the work to the next merge; what stopped it on the way, if anything did. */
async function afterHold(session: Session, scenario: MergeScenario, owners: FakeOwners): Promise<Observed | undefined> {
  const [question] = questions();
  const user = scenario.heldAnsweredBy ? OPERATOR : ADMIN;
  if (scenario.afterHold === "allows it") {
    expect(question.decision!.options.map((option) => option.id)).toEqual(["allow", "send_back", "keep_out"]);
    const answered = await answerDecision({ itemId: question.id, user, optionId: "allow" });
    return answered.ok ? undefined : { outcome: "refused", text: answered.error };
  }
  const keepsOut = scenario.afterHold === "keeps it out, and it is retried";
  expect(question.decision!.options.map((option) => option.id)).toEqual(["send_back", "keep_out"]);
  expect(await answerDecision({ itemId: question.id, user, optionId: keepsOut ? "keep_out" : "send_back" })).toMatchObject({ ok: true });
  if (keepsOut) {
    enqueueIntegration(session.id, { resetAttempts: true });
    return;
  }
  // The agent merges rf/integration as it was asked, and ends its turn.
  expect(getSessionById(session.id)!.status).toBe("executing");
  git(session.folder, "merge", "-q", "--no-edit", "rf/integration");
  if (scenario.rework) commit(session.folder, scenario.rework);
  recordAgentTurn(session.id, { state: "idle", endedAt: new Date(Date.now() + 1000).toISOString(), subtype: "success", lastText: "All done. Tests pass." });
  return accept(session, scenario, owners);
}

async function decide(scenario: MergeScenario): Promise<Observed> {
  freshProject();
  setProjectMaxParallelSessions(PROJECT, 2);
  repository(scenario.before);
  const session = finishedSession({ files: scenario.files });
  if (scenario.acceptedBy || scenario.heldAnsweredBy || scenario.atMain?.by === "the operator") admitOperator();
  const stopped = await accept(session, scenario, fakeOwners(scenario.finished));
  if (stopped) return stopped;
  for (const event of scenario.beforeMerge ?? []) happen(event, session);
  let moved = false;
  const owners = fakeOwners(scenario.merge, () => {
    if (scenario.duringOwnersReview && !moved) happen(scenario.duringOwnersReview, session);
    moved = true;
  });
  const first = await combine(session, scenario, owners);
  if (scenario.atMain && first.outcome === "waits before main") return answerAtMain(scenario);
  if (!scenario.afterHold) return first;
  let last = first;
  for (let hold = 1; hold <= (scenario.holds ?? 1); hold += 1) {
    expect(last.outcome, `hold ${hold}`).toBe("held at merge");
    const halted = await afterHold(session, scenario, owners);
    if (halted) return halted;
    if (scenario.beforeNextMerge) happen(scenario.beforeNextMerge, session);
    last = await combine(session, scenario, owners);
  }
  return last;
}

beforeEach(() => {
  githubMainIsMainTip();
  agentStart.mockClear();
  vi.mocked(runClaudeOneShot).mockClear();
});

afterEach(() => {
  setGitHubMainForTests(undefined);
  // Every Claude call of a scenario is one it scripted.
  expect(runClaudeOneShot).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
});

describe("what the app does with accepted work", () => {
  it.each(MERGE_SCENARIOS.map((scenario) => [scenario.name, scenario] as const))("%s", async (_name, scenario) => {
    const { observed, expected } = compared(await decide(scenario), scenario.expected);
    expect(observed).toEqual(expected);
  });
});
