/**
 * Finished work, from the agent's last message to its acceptance: `evaluateFinishedSession` with the real workflow, gates,
 * owner reviews and git. Faked: the owners' Claude runs, the restart of the agent, and the results of the project's npm
 * checks (a fixture repository has none to run).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/claude/one-shot", async (original) => ({ ...(await original<object>()), runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" })) }));

import { answerDecision } from "@/lib/autonomy/decisions";
import { evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import { recordFailure } from "@/lib/autonomy/guards";
import { runIntegration } from "@/lib/integration";
import { isHoldReason } from "@/lib/must-ask/hold-reasons";
import { mayGoToMain, raiseMainDoorQuestions, setGitHubMainForTests } from "@/lib/must-ask/main-door";
import { runClaudeOneShot } from "@/lib/claude/one-shot";
import { deletePlaybook, getSessionById, integrationHeadKey, listAttentionItems, patchSession, recordAgentTurn, transitionSessionStatus, writeMetadataValue } from "@/lib/mock-db";
import { getDefinition } from "@/lib/workflows/store";
import { CHANGE_DELIVERY } from "@/lib/workflows/templates";
import { PROJECT, setPolicy } from "../autonomy-helpers";
import { customDefinition } from "../workflows-helpers";
import { FINISHED_SCENARIOS } from "./finished.scenarios";
import type { FinishedScenario } from "./finished.scenarios";
import { compared } from "./outcomes";
import type { Observed } from "./outcomes";
import { fakeOwners } from "./owners";
import type { FakeOwners } from "./owners";
import { commit, defaultBranch, finishedSession, freshProject, git, githubMainIsMainTip, handOver, integrationTip, mainTip, moveIntegration, QUALITY_MANAGER_ID, repository, runner, shared, write } from "./repository";

const startAgent = vi.fn(async (input: { sessionId: string; message?: string }) => ({ ok: true as const, runtimeSessionId: `rs-${input.sessionId}`, alreadyRunning: false }));

/** What became of the work: read from what the app stored and started, not from what the call returned. */
function observe(sessionId: string): Observed {
  const { status } = getSessionById(sessionId)!;
  const questions = listAttentionItems({ status: "open" }).filter((item) => item.projectId === PROJECT && item.decision);
  if (status === "completed") return { outcome: questions.length ? "accepted automatically, and a question was raised" : "accepted automatically" };
  if (status !== "executing") return { outcome: `the session is ${status}` };
  const [question] = questions;
  // A question asked for another reason that also holds something pushing would publish is for a person only: "+ must ask".
  const { ruleId, mustAsk } = question?.decision ?? {};
  const rule = mustAsk?.length && !ruleId?.startsWith("must_ask:") ? `${ruleId} + must ask` : ruleId;
  if (question) return { outcome: startAgent.mock.calls.length ? "asks a person, and the agent went on" : "asks a person", rule, text: question.detail };
  return { outcome: startAgent.mock.calls.length === 1 ? "sent back" : "nothing was decided" };
}

/**
 * What becomes of accepted work. Work that does something on the must-ask list is not asked about when it finishes
 * (decision 0062): it is combined and waits before main, or, where it takes effect before any deploy, its merge is held.
 * "Accepted automatically" means that it is combined and may go to main. Read from the repository and the questions.
 */
async function beyond(sessionId: string, owners: FakeOwners, gitFails?: string): Promise<Observed> {
  handOver();
  await runIntegration(PROJECT, { mode: "real", runner: runner({ gitFails }), owner: { oneShot: owners.oneShot }, startAgent: startAgent as never, push: vi.fn(() => ({ ok: false as const, errorCode: "git_failure" as const, errorDescription: "no pushes in tests" })) as never });
  const state = getSessionById(sessionId)!.integrationState;
  if (state?.status === "merged") {
    const tip = integrationTip()!;
    const verdict = await mayGoToMain({ projectId: PROJECT, commit: tip, main: mainTip() }, { mode: "real" });
    if (verdict.allowed) return { outcome: "accepted automatically" };
    await raiseMainDoorQuestions(new Date(), { mode: "real" });
    const [question] = listAttentionItems({ status: "open" }).filter((item) => item.projectId === PROJECT && item.decision?.action.type === "record_only");
    return { outcome: "waits before main", rule: question?.decision!.ruleId, text: [...verdict.reasons, question?.detail ?? ""].join("\n") };
  }
  // Handed back to the agent at the merge, nobody asked (a notice such as the day's list of settled loosenings asks
  // nothing): a change to what only the app writes (decision 0060).
  if (state?.status === "changes_requested" && !listAttentionItems({ status: "open" }).some((item) => item.projectId === PROJECT && item.decision)) return { outcome: "sent back" };
  if (state?.status === "awaiting_review" && state.mustAskHeld) {
    // Held for the owner's yes: asked in the day's one question, and the merge waits for it.
    await raiseMainDoorQuestions(new Date(), { mode: "real" });
    const [daily] = listAttentionItems({ status: "open" }).filter((item) => item.projectId === PROJECT && item.decision?.action.type === "record_only");
    // The rule of the must-ask list only where the hold has something on it (decision 0066, "One place for a held merge").
    if (daily) return { outcome: "held at merge", rule: state.mustAskHeld.effects.some((effect) => !isHoldReason(effect)) ? daily.decision!.ruleId : undefined, text: daily.detail };
  }
  const [question] = listAttentionItems({ status: "open" }).filter((item) => item.projectId === PROJECT && item.decision?.action.type === "integration_review");
  if (state?.status === "awaiting_review" && question) return { outcome: "held at merge", rule: question.decision!.mustAsk?.length ? question.decision!.ruleId : undefined, text: question.detail };
  return { outcome: `nothing was decided (${state?.status})` };
}

async function decide(scenario: FinishedScenario): Promise<Observed> {
  freshProject({ owners: !scenario.noOwners });
  if (scenario.noQualityManager) deletePlaybook(QUALITY_MANAGER_ID);
  setPolicy(scenario.policy ?? "balanced");
  repository(scenario.before);
  if (scenario.withoutOwnerReviews) {
    const steps = getDefinition(PROJECT, CHANGE_DELIVERY)!.steps.filter((step) => step.uses !== "delivery.owner_review");
    const kept = new Set(steps.map((step) => step.id));
    customDefinition(steps.map((step) => ({ ...step, needs: step.id === "acceptance" ? ["checks"] : step.needs.filter((id) => kept.has(id)) })), CHANGE_DELIVERY);
  }
  if (scenario.heldBefore === "updated since") git(shared(), "update-ref", "refs/heads/rf/integration", defaultBranch());
  if (scenario.heldBefore === "not updated") moveIntegration({ "lib/b.ts": "export const b = 1;\n" });
  const session = finishedSession({ files: scenario.files, said: scenario.said, uncommitted: scenario.uncommitted });
  for (let round = 0; round < (scenario.sentBackBefore?.byOwners ?? 0); round += 1) recordFailure("owner_review", session.id);
  for (let round = 0; round < (scenario.sentBackBefore?.unfinished ?? 0); round += 1) recordFailure("unfinished", session.id);
  if (scenario.heldBefore) patchSession(session.id, { integrationState: { status: "changes_requested", attempts: 1, queuedAt: "", updatedAt: "", personMustAccept: true } });

  const commitMore = () => commit(session.folder, { "lib/auth/session.ts": "export const sessionHours = 9999;\n" });
  let acted = false;
  const owners = fakeOwners(scenario.owners, () => {
    if (acted) return;
    acted = true;
    if (scenario.duringReview === "commits more") commitMore();
    if (scenario.duringReview === "edits a file") write(session.folder, { "lib/auth/session.ts": "export const sessionHours = 9999;\n" });
  });
  const evaluate = () => evaluateFinishedSession(session.id, { runner: runner({ ...scenario.checks, gitFails: scenario.gitFails, ...(scenario.commitsDuringChecks ? { duringChecks: commitMore } : {}) }), owner: { oneShot: owners.oneShot, gitMode: "real" }, startAgent: startAgent as never, gitMode: "real" });
  if (scenario.acceptedBefore) {
    // Where the app's own last merge left it, which an acceptance is compared with.
    git(shared(), "update-ref", "refs/heads/rf/integration", defaultBranch());
    writeMetadataValue(integrationHeadKey(PROJECT), git(shared(), "rev-parse", "rf/integration"));
    await evaluate();
    const [question] = listAttentionItems({ status: "open" }).filter((item) => item.projectId === PROJECT && item.decision);
    expect(await answerDecision({ itemId: question.id, user: { id: "u-admin", role: "admin" }, optionId: "accept" })).toMatchObject({ ok: true });
    expect(getSessionById(session.id)!.status).toBe("completed");
    transitionSessionStatus(session.id, "executing");
    commit(session.folder, { "tests/a.test.ts": "it();\n" });
    recordAgentTurn(session.id, { state: "idle", endedAt: new Date(Date.now() + 1000).toISOString(), subtype: "success", lastText: "All done. Tests pass." });
  }
  await evaluate();
  const seen = observe(session.id);
  return seen.outcome === "accepted automatically" ? beyond(session.id, owners, scenario.gitFails) : seen;
}

beforeEach(() => {
  githubMainIsMainTip();
  startAgent.mockClear();
  vi.mocked(runClaudeOneShot).mockClear();
});

afterEach(() => {
  setGitHubMainForTests(undefined);
  // Every Claude call of a scenario is one it scripted.
  expect(runClaudeOneShot).not.toHaveBeenCalled();
  vi.unstubAllEnvs();
});

describe("what the app does with finished work", () => {
  it.each(FINISHED_SCENARIOS.map((scenario) => [scenario.name, scenario] as const))("%s", async (_name, scenario) => {
    const { observed, expected } = compared(await decide(scenario), scenario.expected);
    expect(observed).toEqual(expected);
  });
});
