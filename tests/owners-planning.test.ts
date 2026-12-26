import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const logged = vi.hoisted(() => [] as unknown[][]);
/** Set to stand in for the plan review, so the gate's own checks are reached without the review's. */
const forced = vi.hoisted(() => ({ review: undefined as unknown }));
vi.mock("@/lib/playbooks/owner-review", async (original) => {
  const actual = await original<typeof import("@/lib/playbooks/owner-review")>();
  return { ...actual, reviewPlanWithOwners: async (...args: Parameters<typeof actual.reviewPlanWithOwners>) => (forced.review ?? actual.reviewPlanWithOwners(...args)) as Awaited<ReturnType<typeof actual.reviewPlanWithOwners>> };
});
vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/logging/logger", async (original) => {
  const actual = await original<typeof import("@/lib/logging/logger")>();
  return {
    ...actual,
    getLogger: (scope: string) => Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [level, (...args: unknown[]) => void logged.push([scope, level, ...args])]))
  };
});

import { buildSessionBrief, gatePlanWithoutReview, launchBatch, MAX_OWNER_REPLANS, planSentBackTasksAlone, reviewBatchPlan, splitOversizedPlan } from "@/lib/autonomy/dispatcher";
import type { PlanFacts } from "@/lib/autonomy/dispatcher";
import { clearFailures, failureCount, hasSpendAllowance } from "@/lib/autonomy/guards";
import { recoverInterruptedSessions } from "@/lib/autonomy/recovery";
import type { ClaudeOneShotInput, ClaudeOneShotResult } from "@/lib/claude/one-shot";
import {
  createDocumentationTask,
  createImprovementTaskFromPlaybook,
  createSession,
  getImprovementTask,
  getSessionById,
  getSystemSettings,
  installOwnerTemplatesForProject,
  listAttentionItems,
  listAutopilotAudit,
  listImprovementTasks,
  listPlaybookRuns,
  listPlaybooks,
  patchImprovementTask,
  patchSession,
  recordClaudeUsage,
  setSessionPlan,
  transitionSessionStatus
} from "@/lib/mock-db";
import { askOwner } from "@/lib/playbooks/consult";
import { reviewPlanWithOwners } from "@/lib/playbooks/owner-review";
import { MAX_QUESTION_CHARS } from "@/lib/playbooks/owner-run";
import { listPersonPlanApprovals } from "@/lib/playbooks/plan-decisions";
import { SECURITY_RECORDS_ADVICE, consultPlanOwners, describeUnavailableOwners, isSensitivePath, needsPlanningConsult } from "@/lib/playbooks/plan-owners";
import { PROJECT, clearBusyProject, clearQueuedTasks, legacyDocumentationTask, setPolicy } from "./autonomy-helpers";

const SECRET = "sk-ant-abcdefghijklmnopqrstuvwx";
const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "r", alreadyRunning: false }));
const shared = () => join(getSystemSettings().sourceCodeRoot, PROJECT, "repo");

function owners() {
  installOwnerTemplatesForProject(PROJECT, { enableSchedules: false });
  const all = listPlaybooks({ projectIds: [PROJECT] });
  return { architect: all.find((p) => p.name === "Architect")!, security: all.find((p) => p.name === "Security")! };
}

const isConsult = (input: ClaudeOneShotInput) => (input.jsonSchema as { required?: string[] }).required?.includes("answer") ?? false;
const whoIs = (input: ClaudeOneShotInput) => ((input.systemPrompt ?? "").includes("docs/security/") ? "Security" : "Architect");

interface Fakes {
  answer?: Record<string, unknown> | "down";
  verdict?: Record<string, unknown> | ((input: ClaudeOneShotInput) => Record<string, unknown>);
}

function claude(fakes: Fakes = {}) {
  const consults: ClaudeOneShotInput[] = [];
  const reviews: ClaudeOneShotInput[] = [];
  const oneShot = async (input: ClaudeOneShotInput): Promise<ClaudeOneShotResult> => {
    if (isConsult(input)) {
      consults.push(input);
      if (fakes.answer === "down") return { ok: false, code: "claude_error", reason: `down ${SECRET}` };
      return { ok: true, text: JSON.stringify(fakes.answer ?? { answer: `${whoIs(input)} says keep it small.`, sources: [], confidence: "high" }) };
    }
    reviews.push(input);
    const verdict = typeof fakes.verdict === "function" ? fakes.verdict(input) : fakes.verdict;
    return { ok: true, text: JSON.stringify(verdict ?? { decision: "approve", summary: "Fine." }) };
  };
  return { oneShot, consults, reviews };
}

function planner(changedPaths: string[] = []) {
  const prompts: string[] = [];
  const planRunner = async (input: ClaudeOneShotInput) => {
    prompts.push(input.prompt);
    return { ok: true, text: JSON.stringify({ summary: "Do it", steps: ["Do the work"], newRepositories: [], filesToModify: 1, changedPaths, testSuites: 1, assumptions: [] }) } as never;
  };
  return { prompts, planRunner };
}

let counter = 0;
function codeTask(change: string, detail = "d") {
  counter += 1;
  return createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: `c-${counter}`, title: `Planning ${counter}`, detail, recommendation: change })!;
}

function docTask(file: { path: string; content?: string; unifiedDiff?: string }, ownerId: string) {
  counter += 1;
  return createDocumentationTask({ projectId: PROJECT, ownerPlaybookId: ownerId, runId: `p-${counter}`, title: `Planning doc ${counter}`, proposedChange: "Update the document.", docChange: { files: [file], reason: "stale" } })!;
}

function writeShared(path: string, content: string) {
  mkdirSync(dirname(join(shared(), path)), { recursive: true });
  writeFileSync(join(shared(), path), content);
}

const decisions = () => listAttentionItems({ status: "open" }).filter((item) => item.kind === "decision");

beforeEach(() => {
  clearBusyProject();
  clearQueuedTasks();
  for (const owner of listPlaybooks({ projectIds: [PROJECT] })) clearFailures("playbook", owner.id);
  setPolicy("balanced");
  logged.length = 0;
  forced.review = undefined;
});

afterEach(() => rmSync(join(shared(), "docs"), { recursive: true, force: true }));

// Runs first: the owners installed by the later tests stay in this file's database.
describe("without a Security owner", () => {
  it("asks about a plan that changes the policy engine", async () => {
    const result = await launchBatch(PROJECT, [codeTask("Tidy the gates")], { planRunner: planner(["lib/autonomy/policy-store.ts"]).planRunner, startAgent });
    expect(result).toMatchObject({ plan: "asked" });
    expect(decisions()[0].detail).toContain("no Security owner");
  });
});

describe("which batches consult", () => {
  it("skips only batches whose known files are all ordinary documentation", () => {
    const { architect } = owners();
    expect(needsPlanningConsult([docTask({ path: "docs/notes.md", content: "x" }, architect.id)])).toBe(false);
    expect(needsPlanningConsult([docTask({ path: "docs/security/policy.md", content: "x" }, architect.id)])).toBe(true);
    expect(needsPlanningConsult([docTask({ path: "docs/other.md", content: "x" }, architect.id), codeTask("Unknown files")])).toBe(true);
    expect(["docs/security/", "lib/autonomy/policy.ts", "lib", "docs"].every(isSensitivePath)).toBe(true);
    expect(["docs/architecture/overview.md", "lib/autonomy/guards.ts"].some(isSensitivePath)).toBe(false);
  });

  it("does not consult for an ordinary documentation batch", async () => {
    const { architect } = owners();
    const fake = claude();
    const result = await launchBatch(PROJECT, [docTask({ path: "docs/notes.md", content: "x" }, architect.id)], { planRunner: planner().planRunner, startAgent, owner: { oneShot: fake.oneShot } });
    expect(fake.consults).toHaveLength(0);
    expect(result).toMatchObject({ plan: "approved" });
  });

  it("consults Security for a brief that names no files but touches the login, and puts the answer in the prompt", async () => {
    owners();
    const fake = claude();
    const { prompts, planRunner } = planner();
    await launchBatch(PROJECT, [codeTask("Make the login page friendlier")], { planRunner, startAgent, owner: { oneShot: fake.oneShot } });
    expect(fake.consults.map(whoIs)).toContain("Security");
    expect(prompts[0]).toContain("## Advice from the owners of the affected areas");
    expect(prompts[0]).toContain("Security says keep it small.");
    const run = listPlaybookRuns(owners().security.id).find((entry) => entry.owner?.kind === "consult")!;
    expect(run.owner?.asker).toEqual({ type: "dispatcher" });
  });

  it("tells Security, and no other owner, that agents write no change-log line and loosenings are named in the plan", async () => {
    owners();
    const fake = claude();
    const brief = `Change the sandbox in lib/project-user-runtime.ts and the schema in lib/mock-db.ts. ${"More detail. ".repeat(1000)}`;
    await consultPlanOwners({ projectId: PROJECT, brief, asker: "planner" }, { oneShot: fake.oneShot });
    expect(fake.consults.map(whoIs).sort()).toEqual(["Architect", "Security"]);
    const sent = (who: string) => listPlaybookRuns(owners()[who === "Security" ? "security" : "architect"].id).find((run) => run.owner?.kind === "consult")!.owner!.question!;
    const security = sent("Security");
    const [intro, work] = security.split("\n## Work\n");
    expect(intro).toContain(SECURITY_RECORDS_ADVICE);
    expect(intro).not.toMatch(/adds a line to `docs\/security\/change-log\.md`/);
    expect(work).toMatch(/…\[work truncated: \d+ more characters omitted\]$/);
    expect(security.length).toBeLessThanOrEqual(MAX_QUESTION_CHARS);
    expect(fake.consults.find((input) => whoIs(input) === "Security")!.prompt).toContain(SECURITY_RECORDS_ADVICE);
    expect(sent("Architect")).not.toContain(SECURITY_RECORDS_ADVICE);
    expect(sent("Architect")).toContain("## Work\nChange the sandbox");
  });

  it("changes nothing in the Security question but the added sentence", async () => {
    owners();
    const brief = "Change the sandbox in lib/project-user-runtime.ts and the schema in lib/mock-db.ts.";
    await consultPlanOwners({ projectId: PROJECT, brief, asker: "planner" }, { oneShot: claude().oneShot });
    const sent = (id: string) => listPlaybookRuns(id).find((run) => run.owner?.kind === "consult" && run.owner.question?.endsWith(brief))!.owner!.question!;
    const added = `${SECURITY_RECORDS_ADVICE}\n`;
    expect(sent(owners().security.id).replace(added, "")).toBe(sent(owners().architect.id));
  });

  it("starts no consult after the deadline and names the owners it did not reach", async () => {
    owners();
    const fake = claude();
    const brief = "Change the sandbox in lib/project-user-runtime.ts and the schema in lib/mock-db.ts.";
    const consult = await consultPlanOwners({ projectId: PROJECT, brief, asker: "planner", deadline: Date.now() - 1 }, { oneShot: fake.oneShot });
    expect(fake.consults).toHaveLength(0);
    expect(consult.unavailable.map((owner) => [owner.ownerName, owner.why]).sort()).toEqual([["Architect", "time_limit"], ["Security", "time_limit"]]);
    expect(describeUnavailableOwners(consult.unavailable)).toContain("time limit for planning consults was reached");

    // A consult already running finishes; only the next one is not started.
    let now = 1000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const slow = claude();
    const second = await consultPlanOwners(
      { projectId: PROJECT, brief, asker: "planner", deadline: 2000 },
      { oneShot: async (input) => ((now = 3000), slow.oneShot(input)) }
    );
    clock.mockRestore();
    expect(slow.consults).toHaveLength(1);
    expect(second.advice).toContain("says keep it small.");
    expect(second.unavailable.map((owner) => owner.why)).toEqual(["time_limit"]);
  });

  it("consults once however often the plan is revised", async () => {
    owners();
    const fake = claude({ verdict: { decision: "request_changes", summary: "No.", reasons: ["Keep per-project users"] } });
    const { prompts, planRunner } = planner(["lib/project-user-runtime.ts"]);
    await launchBatch(PROJECT, [codeTask("Change the sandbox in lib/project-user-runtime.ts")], { planRunner, startAgent, owner: { oneShot: fake.oneShot } });
    expect(prompts).toHaveLength(3);
    expect(fake.consults).toHaveLength(1);
    expect(prompts[2]).toContain("Security says keep it small.");
  });
});

describe("revising a plan over budget", () => {
  /** The owners ask for changes; by then the project has spent enough that another session would not fit. */
  function sentBack() {
    owners();
    setPolicy("balanced", { spend: { dailyUsd: 100, monthlyUsd: 1000 } });
    const fake = claude({ verdict: { decision: "request_changes", summary: "No.", reasons: ["Keep per-project users"] } });
    let spent = false;
    const oneShot = async (input: ClaudeOneShotInput) => {
      if (!isConsult(input) && !spent) {
        spent = true;
        recordClaudeUsage({ projectId: PROJECT, source: "session", costUsd: 65 });
      }
      return fake.oneShot(input);
    };
    return { oneShot, ...planner(["lib/project-user-runtime.ts"]) };
  }
  const change = () => codeTask("Change the sandbox in lib/project-user-runtime.ts");

  it("writes only the first plan and asks a person to approve it, with the reason", async () => {
    const { oneShot, prompts, planRunner } = sentBack();
    const result = await launchBatch(PROJECT, [change()], { planRunner, startAgent, owner: { oneShot } });
    expect(prompts).toHaveLength(1);
    expect(result).toMatchObject({ status: "dispatched", plan: "asked" });
    expect(decisions()).toHaveLength(1);
    expect(decisions()[0].decision?.action.type).toBe("approve_plan");
    expect(decisions()[0].detail).toMatch(/not revised as the owners asked\. Claude has cost \$65\.00 today/);
  });

  const uses = () => listAutopilotAudit(PROJECT).filter((entry) => entry.summary.includes("over-budget allowance"));

  async function allowedAndSentBack() {
    const { oneShot, prompts, planRunner } = sentBack();
    const allowed = [{ ...change(), spendApprovedAt: new Date().toISOString() }];
    const result = await launchBatch(PROJECT, allowed, { planRunner, startAgent, owner: { oneShot } });
    return { prompts, result: result as { sessionId: string; plan: string } };
  }

  it("revises allowed work once, then asks a person instead of revising again", async () => {
    const { prompts, result } = await allowedAndSentBack();
    // The first plan and one revision: the owners still object, and the second revision is not covered.
    expect(prompts).toHaveLength(2);
    expect(uses()).toHaveLength(1);
    expect(hasSpendAllowance(result.sessionId)).toBe(false);
    expect(result.plan).toBe("asked");
    expect(decisions()[0].detail).toContain("not revised as the owners asked");
  });

  it("asks again before a restart once a revision has used the allowance", async () => {
    const { result } = await allowedAndSentBack();
    transitionSessionStatus(result.sessionId, "executing");
    setPolicy("balanced", { spend: { dailyUsd: 1, monthlyUsd: 1000 } });
    const start = vi.fn(startAgent);
    const results = await recoverInterruptedSessions({ start, now: new Date(Date.now() + 10 * 60_000) });
    expect(results).toEqual([{ sessionId: result.sessionId, outcome: "asked" }]);
    expect(start).not.toHaveBeenCalled();
    expect(decisions().filter((item) => item.decision?.ruleId === "spend")).toHaveLength(1);
    expect(uses()).toHaveLength(1);
  });
});

describe("an owner that cannot be consulted", () => {
  it("is logged and sends the plan to the user when the budget refuses it, under every policy", async () => {
    owners();
    setPolicy("autonomous", { spend: { dailyUsd: 0, monthlyUsd: 0 } });
    const fake = claude();
    // A person allowed the batch over budget, so it is planned; owner runs still have no budget.
    const queued = codeTask("Change the sandbox rules");
    const allowed = [{ ...queued, spendApprovedAt: new Date().toISOString() }];
    const result = await launchBatch(PROJECT, allowed, { planRunner: planner().planRunner, startAgent, owner: { oneShot: fake.oneShot } });
    expect(fake.consults).toHaveLength(0);
    expect(result).toMatchObject({ plan: "asked" });
    expect(decisions()[0].detail).toContain("Security could not be consulted before planning (it would go over your Claude budget)");
    expect(JSON.stringify(logged)).toContain("owner run refused");
  });

  it("is no longer asked after repeated failures, until a consult of a person's succeeds", async () => {
    const { security } = owners();
    const down = claude({ answer: "down" });
    const run = () => consultPlanOwners({ projectId: PROJECT, brief: "Change the sandbox rules", asker: "planner" }, { oneShot: down.oneShot });
    let last = await run();
    for (let attempt = 0; attempt < 10 && last.unavailable[0]?.why === "failed"; attempt += 1) last = await run();
    expect(last.unavailable).toMatchObject([{ ownerName: "Security", why: "failure_limit" }]);
    expect(down.consults).toHaveLength(failureCount("playbook", security.id));
    expect(JSON.stringify(logged)).not.toContain(SECRET);

    await askOwner(PROJECT, security.id, "Still there?", { type: "system" }, { oneShot: claude().oneShot });
    expect(failureCount("playbook", security.id)).toBe(0);
  });

  it("does not count the Claude usage limit as the owner's failure", async () => {
    const { security } = owners();
    await askOwner(PROJECT, security.id, "q", { type: "system" }, { oneShot: async () => ({ ok: false, code: "claude_error", reason: "Claude usage limit reached" }) });
    expect(failureCount("playbook", security.id)).toBe(0);
  });
});

describe("documentation batches that touch the security documents", () => {
  const POLICY = "# Policy\n- Agents must never read the database.\n";

  it("consults and reviews them, asks about a weakening, and breeds no further documentation task", async () => {
    const { security } = owners();
    writeShared("docs/security/policy.md", POLICY);
    const fake = claude({ answer: { answer: "Check it.", sources: [], confidence: "low", proposedDocChange: { files: [{ path: "docs/security/policy.md", content: "new" }], reason: "again" } } });
    const task = docTask({ path: "docs/security/policy.md", content: "# Policy\n- Agents may read the database.\n" }, security.id);
    const before = listImprovementTasks().length;
    const result = await launchBatch(PROJECT, [task], { planRunner: planner().planRunner, startAgent, owner: { oneShot: fake.oneShot } });
    expect(fake.consults.map(whoIs)).toContain("Security");
    expect(fake.reviews.map(whoIs)).toContain("Security");
    expect(listImprovementTasks()).toHaveLength(before);
    expect(result).toMatchObject({ plan: "asked" });
    expect(decisions()[0].detail).toContain("weaken a security policy");
  });

  it("lets a tightening the owner approves run", async () => {
    const { security } = owners();
    const file = "docs/security/logging.md";
    writeShared(file, POLICY);
    const task = docTask({ path: file, content: `${POLICY}- Agents must never print environment variables.\n` }, security.id);
    const fake = claude();
    // The review answers with Security's verdict that the planned change weakens nothing.
    const oneShot: typeof fake.oneShot = async (input) => {
      const answer = await fake.oneShot(input);
      if (!answer.ok) return answer;
      const said = JSON.parse(answer.text) as Record<string, unknown>;
      return said.decision ? { ...answer, text: JSON.stringify({ ...said, weakeningVerdicts: [{ file, verdict: "does_not_weaken", reason: "It adds a rule." }] }) } : answer;
    };
    const result = await launchBatch(PROJECT, [task], { planRunner: planner().planRunner, startAgent, owner: { oneShot } });
    expect(result, JSON.stringify(decisions().map((item) => item.detail))).toMatchObject({ plan: "approved" });
  });

  it("asks when the change cannot be compared, without reading a link out of the checkout", async () => {
    const { security } = owners();
    const outside = mkdtempSync(join(tmpdir(), "rf-outside-"));
    try {
      writeFileSync(join(outside, "private.txt"), "- you must never see this line\n");
      mkdirSync(join(shared(), "docs/security"), { recursive: true });
      symlinkSync(join(outside, "private.txt"), join(shared(), "docs/security/policy.md"));
      const task = docTask({ path: "docs/security/policy.md", content: "# Policy\n" }, security.id);
      const result = await launchBatch(PROJECT, [task], { planRunner: planner().planRunner, startAgent, owner: { oneShot: claude().oneShot } });
      expect(result).toMatchObject({ plan: "asked" });
      expect(decisions()[0].detail).toContain("cannot compare");
      expect(decisions()[0].detail).not.toContain("never see this line");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("does not treat the change log's append instruction as incomparable", async () => {
    const { security } = owners();
    // A task an older version filed: the frozen log is no longer filed as a task (decision 0060).
    const task = legacyDocumentationTask({ projectId: PROJECT, ownerPlaybookId: security.id, runId: "p-legacy", title: "Planning doc legacy", proposedChange: "Update the document.", docChange: { files: [{ path: "docs/security/change-log.md", unifiedDiff: "(append one entry at the top of the list)" }], reason: "stale" } });
    const result = await launchBatch(PROJECT, [task], { planRunner: planner().planRunner, startAgent, owner: { oneShot: claude().oneShot } });
    expect(result).toMatchObject({ plan: "approved" });
  });
});

describe("secret-shaped values", () => {
  it("reach no prompt, owner record, proposed task, audit entry or log", async () => {
    const { architect } = owners();
    const answer = {
      answer: `Use ${SECRET} from lib/scheduler.ts.`,
      sources: [],
      confidence: "high",
      proposedDocChange: { files: [{ path: "docs/architecture/overview.md", content: `key ${SECRET}` }], reason: `found ${SECRET}` }
    };
    const fake = claude({ answer });
    const { prompts, planRunner } = planner();
    await launchBatch(PROJECT, [codeTask("Change lib/scheduler.ts", `The key is ${SECRET}`)], { planRunner, startAgent, owner: { oneShot: fake.oneShot } });
    expect(fake.consults.length).toBeGreaterThan(0);
    const everything = JSON.stringify([
      prompts,
      fake.consults.map((input) => input.prompt),
      fake.reviews.map((input) => input.prompt),
      listPlaybookRuns(architect.id),
      listImprovementTasks().filter((task) => task.type === "documentation_update"),
      listAutopilotAudit(PROJECT),
      logged
    ]);
    expect(everything).not.toContain(SECRET);
    expect(everything).toContain("Planning");
  });
});

describe("the gate when the workflow has no owner review step", () => {
  it("still asks for an unavailable owner, a protected file or a security document", async () => {
    owners();
    const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Improve" });
    patchSession(session.id, { dispatchedTaskIds: [] });
    const facts = { planText: "Tidy", newRepositories: 0, filesToModify: 1 };
    expect((await gatePlanWithoutReview(session.id, facts)).outcome).toBe("auto");
    expect((await gatePlanWithoutReview(session.id, { ...facts, owners: { advice: "", weakens: [], unavailable: [{ ownerId: "o", ownerName: "Security", why: "failed" }] } })).outcome).toBe("ask");
    expect((await gatePlanWithoutReview(session.id, { ...facts, changedPaths: ["lib/autonomy/policy.ts"] }))).toMatchObject({ outcome: "ask", ruleId: "hard_stop:policy_change" });
    expect((await gatePlanWithoutReview(session.id, { ...facts, changedPaths: ["docs/security/policy.md"] })).outcome).toBe("ask");
  });
});

describe("a plan review with a marked reversal", () => {
  const REVERSAL = { decision: "request_changes", summary: "No.", reasons: ["Reverses an earlier request: share one user again, with key sk-ant-abcdefghijklmnopqrstuvwx."] };

  it.each([
    ["alone", undefined],
    ["with another owner's escalation", { decision: "escalate", summary: "A person must choose.", recommendation: "Pick one." }]
  ])("asks a person and queues no new plan, %s", async (_case, architect) => {
    owners();
    setPolicy("balanced");
    const oneShot = async (input: ClaudeOneShotInput) => {
      if (isConsult(input)) return { ok: true as const, text: JSON.stringify({ answer: "Fine.", sources: [], confidence: "high" }) };
      const verdict = whoIs(input) === "Security" ? REVERSAL : (architect ?? { decision: "approve", summary: "Fine." });
      return { ok: true as const, text: JSON.stringify(verdict) };
    };
    const { prompts, planRunner } = planner(["lib/project-user-runtime.ts", "lib/scheduler.ts"]);
    const task = codeTask("Change the sandbox in lib/project-user-runtime.ts and lib/scheduler.ts");
    const result = await launchBatch(PROJECT, [task], { planRunner, startAgent, owner: { oneShot } });
    expect(result).toMatchObject({ plan: "asked" });
    // Revisions and replans were still available: neither was used.
    expect(prompts).toHaveLength(1);
    expect(getImprovementTask(task.id)).not.toMatchObject({ ownerReplans: expect.any(Number) });
    const [decision] = decisions();
    expect(decision.detail).toContain("Security marked a request that reverses");
    expect(decision.detail.includes("An owner escalated the plan or could not review it.")).toBe(Boolean(architect));
    // The request is shown redacted: the raw text is in neither the question nor anything else of the item.
    expect(decision.decision?.question).toBeTruthy();
    expect(JSON.stringify(decision)).toContain("with key [REDACTED]");
    expect(JSON.stringify(decision)).not.toContain("sk-ant-abcdef");
  });

  // Without the mark this plan is revised: an approval of a cut plan leaves requested changes to be sent back.
  it("does not revise a cut plan with a marked request, though only the app's conversions block", async () => {
    owners();
    const review = await reviewPlanWithOwners(
      { projectId: PROJECT, sessionId: "s-x", planText: `Edit lib/project-user-runtime.ts. ${"A step of the plan. ".repeat(4000)}`, brief: "", riskReasons: ["it touches data migrations"] },
      { oneShot: async (input: ClaudeOneShotInput) => ({ ok: true as const, text: JSON.stringify(whoIs(input) === "Security" ? REVERSAL : { decision: "approve", summary: "Fine." }) }) }
    );
    if (review.status !== "needs_user") throw new Error(review.status);
    expect(review.decisions.map((decision) => decision.decision).sort()).toEqual(["escalate", "request_changes"]);
    expect(review.decisions.some((decision) => decision.convertedApproval)).toBe(true);
    expect(review.reasons).toBeUndefined();
    expect(review.summary).toContain("Security marked a request that reverses");
  });
});

const APPROVE = { decision: "approve", summary: "Fine." };
const CHANGES = { decision: "request_changes", summary: "No.", reasons: ["Keep per-project users"] };
/** Each owner's verdicts in turn; the last one repeats. */
function byOwner(said: Record<string, Array<Record<string, unknown>>>) {
  const asked: string[] = [];
  const verdict = (input: ClaudeOneShotInput) => {
    const who = whoIs(input);
    const list = said[who] ?? [APPROVE];
    const turn = asked.filter((name) => name === who).length;
    asked.push(who);
    return list[Math.min(turn, list.length - 1)];
  };
  return { ...claude({ verdict }), asked };
}

/** Longer than any owner is shown, whatever else its material holds. */
const LONG_STEP = "Do careful work. ".repeat(3000);
interface Draft {
  steps?: string[];
  changedPaths?: string[];
  filesToModify?: number;
}
const CUT: Draft = { steps: [LONG_STEP], changedPaths: ["lib/mock-db.ts"] };
const WHOLE: Draft = { steps: ["Do the work"], changedPaths: ["lib/mock-db.ts"] };
/** One plan per call, the last repeating. */
function drafts(...list: Draft[]) {
  const prompts: string[] = [];
  const planRunner = async (input: ClaudeOneShotInput) => {
    const draft = list[Math.min(prompts.length, list.length - 1)];
    prompts.push(input.prompt);
    return { ok: true, text: JSON.stringify({ summary: "Do it", steps: draft.steps ?? ["Do the work"], newRepositories: [], filesToModify: draft.filesToModify ?? 1, changedPaths: draft.changedPaths ?? [], testSuites: 1, assumptions: [] }) } as never;
  };
  return { prompts, planRunner };
}

const SANDBOX = "Change the sandbox in lib/project-user-runtime.ts and the schema in lib/mock-db.ts.";
/** How much of a brief like `head` the Architect's and the Security owner's questions hold. */
async function consultRooms(head: string): Promise<{ architect: number; security: number }> {
  const brief = `${head} ${"a".repeat(MAX_QUESTION_CHARS * 2)}`;
  const fake = claude();
  await consultPlanOwners({ projectId: PROJECT, brief, asker: "planner" }, { oneShot: fake.oneShot });
  const room = (who: string) => {
    const id = owners()[who === "Security" ? "security" : "architect"].id;
    const question = listPlaybookRuns(id).filter((run) => run.owner?.kind === "consult").map((run) => run.owner!.question!).find((text) => text.includes(head) && text.includes("work truncated"))!;
    const omitted = /\[work truncated: (\d+) more/.exec(question);
    return brief.length - Number(omitted![1]);
  };
  return { architect: room("Architect"), security: room("Security") };
}

const planned = (text = "Tidy"): PlanFacts => ({ planText: text, newRepositories: 0, filesToModify: 1 });
const partialOwners = () => ({ advice: "", weakens: [], unavailable: [{ ownerId: owners().architect.id, ownerName: "Architect", why: "partial" as const }] });
function dispatched(tasks: ReturnType<typeof codeTask>[]) {
  const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: buildSessionBrief(tasks) });
  setSessionPlan(session.id, "Tidy");
  patchSession(session.id, { type: "improvement", dispatchedTaskIds: tasks.map((task) => task.id) });
  for (const task of tasks) patchImprovementTask(task.id, { status: "testing", dispatchSessionId: session.id });
  return session;
}
const audit = () => listAutopilotAudit(PROJECT);
const asksAbout = (sessionId: string) => decisions().find((item) => item.decision?.action.type === "approve_plan" && item.decision.action.sessionId === sessionId);
const PARTIAL = "was consulted on only part of the work before planning.";
const CUT_LINE = "Only part of the plan was shown to:";

describe("a planning consult that did not get the whole brief", () => {
  it("lists the owner as partial, keeps its advice and marks it", async () => {
    owners();
    const fake = claude();
    const marker = "MARKER-AT-THE-END";
    const brief = `${SANDBOX} ${"More detail. ".repeat(1000)} ${SECRET} ${marker}`;
    const consult = await consultPlanOwners({ projectId: PROJECT, brief, asker: "planner" }, { oneShot: fake.oneShot });
    expect(fake.consults).toHaveLength(2);
    for (const input of fake.consults) {
      expect(input.prompt).not.toContain(marker);
      expect(input.prompt).not.toContain(SECRET);
    }
    expect(consult.unavailable.map((owner) => [owner.ownerName, owner.why]).sort()).toEqual([["Architect", "partial"], ["Security", "partial"]]);
    expect(consult.advice).toMatch(/### Security \(confidence: high; saw only part of the work\)\nSecurity says keep it small\./);
    expect(describeUnavailableOwners(consult.unavailable.filter((owner) => owner.ownerName === "Security"))).toBe(`Security ${PARTIAL}`);
    expect(JSON.stringify(logged)).not.toContain(SECRET);
    const finished = logged.find((entry) => entry[2] === "planning consult finished")!;
    expect(JSON.stringify(finished)).not.toContain('"message"');
  });

  it("is not partial when the brief fits", async () => {
    owners();
    const consult = await consultPlanOwners({ projectId: PROJECT, brief: SANDBOX, asker: "planner" }, { oneShot: claude().oneShot });
    expect(consult.unavailable).toEqual([]);
    expect(consult.advice).not.toContain("saw only part");
  });

  it("is partial for the Security owner alone when the brief fits only the other question", async () => {
    owners();
    const rooms = await consultRooms(SANDBOX);
    const brief = `${SANDBOX} ${"a".repeat(rooms.security - SANDBOX.length)}`;
    expect(brief.length).toBeLessThanOrEqual(rooms.architect);
    const consult = await consultPlanOwners({ projectId: PROJECT, brief, asker: "planner" }, { oneShot: claude().oneShot });
    expect(consult.unavailable.map((owner) => owner.ownerName)).toEqual(["Security"]);
  });

  it("is partial when redacting the question again pushes the end of the work past the limit", async () => {
    const { architect } = owners();
    // The file names are not redacted before the room is counted, and each grows when `askOwner` redacts the question.
    const knownPaths = Array.from({ length: 40 }, (_, index) => `lib/${index}/token=a`);
    const probe = `Change lib/scheduler.ts ${"a".repeat(MAX_QUESTION_CHARS * 2)}`;
    await consultPlanOwners({ projectId: PROJECT, brief: probe, knownPaths, asker: "planner" }, { oneShot: claude().oneShot });
    const sent = () => listPlaybookRuns(architect.id).find((run) => run.owner?.kind === "consult")!.owner!.question!;
    // The brief fills the room exactly, so the first cap does not cut it.
    const room = MAX_QUESTION_CHARS - sent().split("\n## Work\n")[0].replace(/=\[REDACTED\]/g, "=a").length - "\n## Work".length - 80;
    const brief = `Change lib/scheduler.ts ${"a".repeat(room - 34)}END-MARKER`;
    expect(brief.length).toBe(room);
    const fake = claude();
    const consult = await consultPlanOwners({ projectId: PROJECT, brief, knownPaths, asker: "planner" }, { oneShot: fake.oneShot });
    expect(fake.consults[0].prompt).not.toContain("work truncated");
    expect(fake.consults[0].prompt).not.toContain("END-MARKER");
    expect(consult.unavailable.map((owner) => owner.why)).toEqual(["partial"]);
  });

  it("asks about a batch that would be approved on its own, with and without the review step", async () => {
    owners();
    const task = codeTask("Change lib/scheduler.ts", "More detail. ".repeat(600));
    const result = await launchBatch(PROJECT, [task], { planRunner: drafts({}).planRunner, startAgent, owner: { oneShot: claude().oneShot } });
    expect(result).toMatchObject({ plan: "asked" });
    expect(decisions()[0].detail).toContain(`Architect ${PARTIAL}`);
    expect(decisions()[0].recommendation).toContain("No suggested answer: an owner saw only part of the work.");
    expect(decisions()[0].recommendation).toContain("- Architect saw only part of the work: When consulted before planning, it was not given all of the work.");
    expect(decisions()[0].recommendation).not.toContain("could not review it");

    const session = dispatched([codeTask("Change lib/scheduler.ts")]);
    expect((await gatePlanWithoutReview(session.id, planned())).outcome).toBe("auto");
    const gate = await gatePlanWithoutReview(session.id, { ...planned(), owners: partialOwners() });
    expect(gate).toMatchObject({ outcome: "ask", forParts: { ask: false } });
    expect(gate.reason).toContain(`Architect ${PARTIAL}`);
  });

  it("does not stop the owners' requested changes: the plan is revised, sent back, and then a person is asked", async () => {
    owners();
    const sized = async () => {
      const task = codeTask(SANDBOX);
      const rooms = await consultRooms(buildSessionBrief([task]));
      // Longer than the Security question holds, shorter than the other.
      const target = rooms.security + 100;
      patchImprovementTask(task.id, { reflectionText: "a".repeat(target - buildSessionBrief([{ ...task, reflectionText: "a" }]).length + 1) });
      return getImprovementTask(task.id)!;
    };
    const run = async (task: ReturnType<typeof codeTask>) => {
      const plan = drafts(WHOLE);
      const result = await launchBatch(PROJECT, [task], { planRunner: plan.planRunner, startAgent, owner: { oneShot: byOwner({ Security: [CHANGES] }).oneShot } });
      return { result, plan };
    };
    const first = await sized();
    const { result, plan } = await run(first);
    expect(plan.prompts).toHaveLength(3);
    expect(result).toMatchObject({ status: "waiting", code: "held" });
    expect(decisions()).toHaveLength(0);
    expect(getImprovementTask(first.id)).toMatchObject({ status: "queued", ownerReplans: 1 });

    const last = await sized();
    patchImprovementTask(last.id, { ownerReplans: MAX_OWNER_REPLANS });
    expect((await run(getImprovementTask(last.id)!)).result).toMatchObject({ plan: "asked" });
    expect(decisions()[0].detail).toContain(`Security ${PARTIAL}`);
    expect(decisions()[0].detail).not.toContain(`Architect ${PARTIAL}`);
  });

  it("still asks after a revision that reuses the consult", async () => {
    owners();
    const fake = byOwner({ Security: [CHANGES, APPROVE] });
    const plan = drafts(WHOLE);
    const result = await launchBatch(PROJECT, [codeTask(SANDBOX, "More detail. ".repeat(600))], { planRunner: plan.planRunner, startAgent, owner: { oneShot: fake.oneShot } });
    expect(plan.prompts).toHaveLength(2);
    expect(result).toMatchObject({ plan: "asked" });
    expect(decisions()[0].detail).toContain(PARTIAL);
    // Both lines for an owner that was consulted on part of the work and then reviewed the whole plan.
    expect(decisions()[0].recommendation).toContain("- Architect approved: Fine.");
    expect(decisions()[0].recommendation).toContain("- Architect saw only part of the work: When consulted before planning");
  });
});

describe("a plan review that saw a cut plan", () => {
  const dispatch = (verdicts: Parameters<typeof byOwner>[0], plan: ReturnType<typeof drafts>, task = codeTask("Change the sandbox in lib/project-user-runtime.ts")) => {
    const fake = byOwner(verdicts);
    return launchBatch(PROJECT, [task], { planRunner: plan.planRunner, startAgent, owner: { oneShot: fake.oneShot } }).then((result) => ({ result, fake, task }));
  };

  it("does not count an approval, and says so to the person", async () => {
    owners();
    const { result, fake } = await dispatch({}, drafts(CUT));
    expect(fake.reviews[0].prompt).toContain("plan truncated");
    expect(result).toMatchObject({ plan: "asked" });
    const [decision] = decisions();
    expect(decision.detail).toContain(`${CUT_LINE} Architect, Security.`);
    expect(decision.detail).toContain("Partial review: the plan was cut. Fine.");
    expect(decision.detail).toContain("Read the whole plan before you decide.");
    expect(decision.detail).not.toContain("An owner escalated the plan or could not review it.");
    expect(decision.recommendation).toContain("No suggested answer: an owner saw only part of the work.");
    expect(decision.recommendation).toContain("- Architect saw only part of the work: Partial review: the plan was cut. Fine.");
  });

  it("starts nothing when the plan review throws", async () => {
    owners();
    forced.review = { then: (_done: unknown, fail: (error: Error) => void) => fail(new Error("the review broke")) };
    startAgent.mockClear();
    await expect(dispatch({}, drafts(CUT))).rejects.toThrow("the review broke");
    expect(startAgent).not.toHaveBeenCalled();
  });

  it("approves the same plan when it is whole", async () => {
    owners();
    expect((await dispatch({}, drafts(WHOLE))).result).toMatchObject({ plan: "approved" });
  });

  it("keeps an owner's own escalation as its own", async () => {
    owners();
    const own = { decision: "escalate", summary: "I doubt it.", recommendation: "Look." };
    await dispatch({ Security: [own] }, drafts(CUT));
    expect(decisions()[0].detail).toContain("An owner escalated the plan or could not review it.");
    expect(decisions()[0].detail).toContain("Partial review: the plan was cut. I doubt it.");
  });

  it("still revises for requested changes beside a converted approval, and asks if the revision is cut too", async () => {
    owners();
    const plan = drafts(CUT);
    const { result } = await dispatch({ Architect: [CHANGES, APPROVE] }, plan);
    expect(plan.prompts).toHaveLength(2);
    expect(plan.prompts[1]).toContain("Keep per-project users");
    expect(result).toMatchObject({ plan: "asked" });
    expect(decisions()[0].detail).toContain(CUT_LINE);
  });

  it("keeps an earlier objector asking when it approves only a cut revision", async () => {
    owners();
    const plan = drafts(WHOLE, CUT);
    await dispatch({ Architect: [CHANGES, APPROVE] }, plan);
    expect(decisions()[0].detail).toContain(CUT_LINE);
    expect(decisions()[0].detail).toContain("Still asking for changes: Architect.");
  });

  it("asks that owner again about a revision that drops its area, and counts only its verdict on a whole plan", async () => {
    owners();
    const first: Draft = { steps: [`Edit app/things/actions.ts. ${LONG_STEP}`], filesToModify: 50 };
    const second: Draft = { steps: ["Do the work"], filesToModify: 50 };
    const task = codeTask("Change lib/scheduler.ts");
    const { fake, result } = await dispatch({ Architect: [CHANGES, APPROVE] }, drafts(first, second), task);
    expect(fake.asked.filter((who) => who === "Security")).toHaveLength(2);
    expect(result).toMatchObject({ plan: "approved" });
  });

  it("asks a person when that owner cannot review the whole revision", async () => {
    owners();
    const first: Draft = { steps: [`Edit app/things/actions.ts. ${LONG_STEP}`], filesToModify: 50 };
    const second: Draft = { steps: ["Do the work"], filesToModify: 50 };
    const own = { decision: "escalate", summary: "Not this one.", recommendation: "Look." };
    const { result } = await dispatch({ Security: [APPROVE, own], Architect: [CHANGES, APPROVE] }, drafts(first, second), codeTask("Change lib/scheduler.ts"));
    expect(result).toMatchObject({ plan: "asked" });
    expect(decisions()[0].detail).toContain("Not this one.");
    expect(decisions()[0].detail).not.toContain(CUT_LINE);
  });

  it("clears no hard stop on an approval of a cut plan", async () => {
    owners();
    const finds = { ...APPROVE, hardStops: [{ category: "credentials", finding: "mentions_only", reason: "It only names the test key." }] };
    await dispatch({ Security: [finds] }, drafts({ steps: ["Rotate the API key in lib/git-runtime.ts", LONG_STEP] }), codeTask("Change lib/git-runtime.ts"));
    expect(decisions()[0].decision?.ruleId).toBe("hard_stop:credentials");
    expect(audit().some((entry) => entry.ruleId === "owner_cleared_stop" && entry.refs?.sessionId === (decisions()[0].decision!.action as { sessionId: string }).sessionId)).toBe(false);
  });

  it("clears no planned weakening on an approval of a cut plan", async () => {
    const { security } = owners();
    const file = "docs/security/logging.md";
    writeShared(file, "# Policy\n- Agents must never read the database.\n");
    const task = docTask({ path: file, content: "# Policy\n- Agents may read the database.\n" }, security.id);
    const verdict = { ...APPROVE, weakeningVerdicts: [{ file, verdict: "does_not_weaken", reason: "It does not." }] };
    await dispatch({ Security: [verdict] }, drafts({ steps: [LONG_STEP] }), task);
    expect(decisions()[0].detail).toContain("It would weaken a security policy, or may");
    expect(decisions()[0].detail).toContain(CUT_LINE);
  });

  /** A review that says "approve" of a cut plan: what the gate does if the review's own conversion is not there. */
  async function gateOfUnconvertedApproval(taskList: ReturnType<typeof codeTask>[], facts: PlanFacts) {
    const { architect, security } = owners();
    const approval = (owner: { id: string; name: string }) => ({
      ownerId: owner.id,
      ownerName: owner.name,
      decision: "approve" as const,
      summary: "Fine.",
      cutPlan: true as const,
      weakeningVerdicts: [{ file: "docs/security/logging.md", verdict: "does_not_weaken" as const, reason: "It does not." }]
    });
    forced.review = { status: "approved", decisions: [approval(architect), approval(security)] };
    const session = dispatched(taskList);
    return reviewBatchPlan(PROJECT, session.id, facts, {});
  }

  it("asks at the gate even about an approval of a cut plan that was not converted", async () => {
    const review = await gateOfUnconvertedApproval([codeTask(SANDBOX)], planned(SANDBOX));
    expect(review.gate.outcome).toBe("ask");
    expect(review.gate.reason).toContain(`${CUT_LINE} Architect, Security.`);
  });

  it("keeps every planned weakening finding on a cut Security review that says approve", async () => {
    const weakens = ["docs/security/logging.md removes a rule"];
    const documents = [{ file: "docs/security/logging.md", hard: [], said: [], flagged: ["Agents may read the database."], reasons: ["removes a rule"], planned: { removed: [], added: ["x"] } }];
    const review = await gateOfUnconvertedApproval([codeTask("Tidy the documents")], { ...planned(), filesToModify: 50, owners: { advice: "", unavailable: [], weakens, documents } });
    expect(review.gate.reason).toContain("It would weaken a security policy, or may: docs/security/logging.md removes a rule.");
  });
});

describe("splitting a plan that was only partly seen", () => {
  const BIG = ["lib/mock-db.ts", ...Array.from({ length: 11 }, (_, index) => `lib/part-${index}.ts`)];
  const batchTasks = (detail: number) => [codeTask("Change lib/scheduler.ts", "More detail. ".repeat(detail)), codeTask("Also change lib/scheduler.ts", "More detail. ".repeat(detail))];
  /** Oversized while the brief covers both tasks. */
  const factsFor = async (tasks: ReturnType<typeof codeTask>[], draft: Draft, verdicts: Parameters<typeof byOwner>[0] = {}, unavailable = partialOwners()) => {
    const session = dispatched(tasks);
    const facts: PlanFacts = { planText: (draft.steps ?? ["Do the work"]).join("\n"), newRepositories: 0, filesToModify: draft.filesToModify ?? 1, changedPaths: draft.changedPaths ?? BIG, owners: unavailable };
    return { session, review: await reviewBatchPlan(PROJECT, session.id, facts, { planRunner: drafts(draft).planRunner, owner: { oneShot: byOwner(verdicts).oneShot } }) };
  };

  it("hands parts nothing for a partial consult alone, and approves nothing by that", async () => {
    owners();
    const tasks = batchTasks(200);
    const { session, review } = await factsFor(tasks, { changedPaths: BIG.map((path) => path.replace("mock-db", "part-x")) });
    expect(review.gate).toMatchObject({ outcome: "ask", forParts: { ask: false } });
    expect(review.gate.reason).toContain(PARTIAL);
    startAgent.mockClear();
    expect(splitOversizedPlan(session.id, review)).toBe(true);
    expect(startAgent).not.toHaveBeenCalled();
    expect(listPersonPlanApprovals(getSessionById(session.id)!)).toEqual([]);
    expect(audit().filter((entry) => entry.ruleId === "owner_cleared_stop" && entry.refs?.sessionId === session.id)).toEqual([]);
    for (const { id } of tasks) {
      expect(getImprovementTask(id)).toMatchObject({ status: "queued", planAlone: true });
      expect(getImprovementTask(id)!.askPlanApproval).toBeUndefined();
    }

    // Each part is consulted again on its own text, and a part that is still too long asks.
    const long = getImprovementTask(tasks[0].id)!;
    patchImprovementTask(long.id, { reflectionText: "More detail. ".repeat(600) });
    for (const [part, outcome] of [[getImprovementTask(tasks[0].id)!, "asked"], [getImprovementTask(tasks[1].id)!, "approved"]] as const) {
      const fake = claude();
      const result = await launchBatch(PROJECT, [part], { planRunner: drafts({}).planRunner, startAgent, owner: { oneShot: fake.oneShot } });
      expect(fake.consults.length).toBeGreaterThan(0);
      expect(result).toMatchObject({ plan: outcome });
    }
  });

  it.each([
    ["is ordinary documentation", () => docTask({ path: "docs/architecture/notes.md", content: "x" }, owners().architect.id)],
    ["names nothing that owner looks after", () => codeTask("Tidy the wording")]
  ])("hands the partial consult to parts when one of them %s, so it would not be consulted again", async (_name, other) => {
    owners();
    const tasks = [codeTask("Change lib/scheduler.ts", "More detail. ".repeat(200)), other()];
    const { session, review } = await factsFor(tasks, { changedPaths: BIG.map((path) => path.replace("mock-db", "part-x")) });
    expect(review.gate.forParts).toBeUndefined();
    expect(splitOversizedPlan(session.id, review)).toBe(true);
    for (const { id } of tasks) expect(getImprovementTask(id)!.askPlanApproval!.reasons[0]).toContain(PARTIAL);
  });

  it("asks a person about the whole plan of a single task, which cannot be split", async () => {
    owners();
    const task = codeTask("Change lib/scheduler.ts", "More detail. ".repeat(600));
    const { session, review } = await factsFor([task], {});
    expect(review.gate).toMatchObject({ outcome: "ask", forParts: { ask: false } });
    expect(splitOversizedPlan(session.id, review)).toBe(false);
    planSentBackTasksAlone(session.id, review);
    expect(getImprovementTask(task.id)!.askPlanApproval).toBeUndefined();
    expect(review.gate.outcome).toBe("ask");
  });

  it.each([
    ["without a partial consult", () => ({ advice: "", weakens: [], unavailable: [] })],
    // Built inside the test: while the file loads, the database holds whatever the previous test file left.
    ["with a partial consult", partialOwners]
  ])("carries a cut review to every part, %s", async (_name, partial) => {
    owners();
    const unavailable = partial();
    const tasks = batchTasks(1);
    const { session, review } = await factsFor(tasks, { steps: [LONG_STEP], filesToModify: 50 }, {}, unavailable);
    expect(review.gate.outcome).toBe("ask");
    expect(splitOversizedPlan(session.id, review)).toBe(true);
    for (const { id } of tasks) {
      const carried = getImprovementTask(id)!.askPlanApproval!;
      // Ahead of every other reason, so the cap on a carried reason cannot drop it.
      expect(carried.reasons[0]).toContain(`had to ask: ${CUT_LINE}`);
      expect(carried.reasons[0]).not.toContain(PARTIAL);
      expect(carried.concerns?.join(" ")).toContain("Partial review: the plan was cut. Fine. Recommendation: Read the whole plan before you decide.");
    }
    // The owners approve the part's own short plan: it asks all the same.
    const result = await launchBatch(PROJECT, [getImprovementTask(tasks[0].id)!], { planRunner: drafts(WHOLE).planRunner, startAgent, owner: { oneShot: claude().oneShot } });
    expect(result).toMatchObject({ plan: "asked" });
    expect(asksAbout((result as { sessionId: string }).sessionId)!.detail).toContain("had to ask");
  });

  const EARLIER = "Architect: Keep per-project users";

  it("gives every part the requests of an owner that then approved only a cut revision", async () => {
    owners();
    const tasks = batchTasks(1);
    const session = dispatched(tasks);
    const facts: PlanFacts = { planText: "Do the work", newRepositories: 0, filesToModify: 50, changedPaths: BIG };
    const revised = drafts({ steps: [LONG_STEP], changedPaths: BIG, filesToModify: 50 });
    const review = await reviewBatchPlan(PROJECT, session.id, facts, { planRunner: revised.planRunner, owner: { oneShot: byOwner({ Architect: [CHANGES, APPROVE] }).oneShot } });
    expect(review.revisions).toBe(1);
    expect(splitOversizedPlan(session.id, review)).toBe(true);
    for (const { id } of tasks) expect(getImprovementTask(id)!.askPlanApproval!.concerns).toContain(EARLIER);
  });

  it("gives them to every part, and to the next plan, when another owner gets the plan sent back", async () => {
    owners();
    const tasks = batchTasks(1);
    const session = dispatched(tasks);
    // Both ask on the whole plan; the Architect then approves cut revisions while Security still asks.
    const facts: PlanFacts = { planText: "Edit app/things/actions.ts", newRepositories: 0, filesToModify: 50, changedPaths: BIG };
    const revised = drafts({ steps: ["Edit app/things/actions.ts", LONG_STEP], changedPaths: BIG, filesToModify: 50 });
    const security = { ...CHANGES, reasons: ["Keep the check"] };
    const review = await reviewBatchPlan(PROJECT, session.id, facts, { planRunner: revised.planRunner, owner: { oneShot: byOwner({ Architect: [CHANGES, APPROVE], Security: [security] }).oneShot } });
    expect(review.replan).toContain(EARLIER);
    planSentBackTasksAlone(session.id, review);
    for (const { id } of tasks) expect(getImprovementTask(id)!.askPlanApproval!.concerns).toContain(EARLIER);
  });

  it("carries a cut approval as a cut approval when the plan is sent back", async () => {
    owners();
    const tasks = batchTasks(200);
    const { session, review } = await factsFor(tasks, { steps: ["Edit app/things/actions.ts", LONG_STEP], filesToModify: 50 }, { Security: [CHANGES] });
    // Architect's approval is not counted, Security still asks for changes after the revisions.
    expect(review.revisions).toBe(2);
    expect(review.replan?.join(" ")).toContain("Keep per-project users");
    expect(review.gate.reason).toContain(PARTIAL);
    expect(review.gate.forParts).toMatchObject({ ask: true });
    expect(review.gate.reason.startsWith(`${CUT_LINE} Architect, Security.`)).toBe(true);
    expect(review.gate.forParts!.reason.startsWith(`${CUT_LINE} Architect, Security.`)).toBe(true);
    expect(review.gate.forParts!.reason).not.toContain(PARTIAL);
    expect(review.gate.forParts!.reason).not.toContain("An owner escalated the plan");
    planSentBackTasksAlone(session.id, review);
    for (const { id } of tasks) expect(getImprovementTask(id)!.askPlanApproval!.reasons[0]).toContain(CUT_LINE);
  });
});
