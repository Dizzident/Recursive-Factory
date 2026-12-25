import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const logged = vi.hoisted(() => [] as unknown[][]);
vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/logging/logger", async (original) => {
  const actual = await original<typeof import("@/lib/logging/logger")>();
  return {
    ...actual,
    getLogger: (scope: string) => Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [level, (...args: unknown[]) => void logged.push([scope, level, ...args])]))
  };
});

import { gatePlanWithoutReview, launchBatch } from "@/lib/autonomy/dispatcher";
import { clearFailures, failureCount, hasSpendAllowance } from "@/lib/autonomy/guards";
import { recoverInterruptedSessions } from "@/lib/autonomy/recovery";
import type { ClaudeOneShotInput, ClaudeOneShotResult } from "@/lib/claude/one-shot";
import {
  createDocumentationTask,
  createImprovementTaskFromPlaybook,
  getImprovementTask,
  createSession,
  getSystemSettings,
  installOwnerTemplatesForProject,
  listAttentionItems,
  listAutopilotAudit,
  listImprovementTasks,
  listPlaybookRuns,
  listPlaybooks,
  patchSession,
  recordClaudeUsage,
  transitionSessionStatus
} from "@/lib/mock-db";
import { BUILDER_RULE_CHANGE_LOG } from "@/lib/playbooks/change-log-rule";
import { askOwner } from "@/lib/playbooks/consult";
import { MAX_QUESTION_CHARS } from "@/lib/playbooks/owner-run";
import { consultPlanOwners, describeUnavailableOwners, isSensitivePath, needsPlanningConsult } from "@/lib/playbooks/plan-owners";
import { PROJECT, clearBusyProject, clearQueuedTasks, setPolicy } from "./autonomy-helpers";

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
  verdict?: Record<string, unknown>;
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
    return { ok: true, text: JSON.stringify(fakes.verdict ?? { decision: "approve", summary: "Fine." }) };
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

  it("tells Security, and no other owner, that a Security builder instruction needs a change-log line", async () => {
    owners();
    const fake = claude();
    const brief = `Change the sandbox in lib/project-user-runtime.ts and the schema in lib/mock-db.ts. ${"More detail. ".repeat(1000)}`;
    await consultPlanOwners({ projectId: PROJECT, brief, asker: "planner" }, { oneShot: fake.oneShot });
    expect(fake.consults.map(whoIs).sort()).toEqual(["Architect", "Security"]);
    const sent = (who: string) => listPlaybookRuns(owners()[who === "Security" ? "security" : "architect"].id).find((run) => run.owner?.kind === "consult")!.owner!.question!;
    const security = sent("Security");
    const [intro, work] = security.split("\n## Work\n");
    expect(intro).toContain(`In a project that has \`docs/security/change-log.md\`: ${BUILDER_RULE_CHANGE_LOG} Do not advise that no line is needed.`);
    expect(work).toMatch(/…\[work truncated: \d+ more characters omitted\]$/);
    expect(security.length).toBeLessThanOrEqual(MAX_QUESTION_CHARS);
    expect(fake.consults.find((input) => whoIs(input) === "Security")!.prompt).toContain(BUILDER_RULE_CHANGE_LOG);
    expect(sent("Architect")).not.toContain(BUILDER_RULE_CHANGE_LOG);
    expect(sent("Architect")).toContain("## Work\nChange the sandbox");
  });

  it("changes nothing in the Security question but the added sentence", async () => {
    owners();
    const brief = "Change the sandbox in lib/project-user-runtime.ts and the schema in lib/mock-db.ts.";
    await consultPlanOwners({ projectId: PROJECT, brief, asker: "planner" }, { oneShot: claude().oneShot });
    const sent = (id: string) => listPlaybookRuns(id).find((run) => run.owner?.kind === "consult" && run.owner.question?.endsWith(brief))!.owner!.question!;
    const added = `In a project that has \`docs/security/change-log.md\`: ${BUILDER_RULE_CHANGE_LOG} Do not advise that no line is needed.\n`;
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
    const task = docTask({ path: "docs/security/change-log.md", unifiedDiff: "(append one entry at the top of the list)" }, security.id);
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
});
