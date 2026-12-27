/** The Quality Manager: installation, review routing, the upgrade of saved workflows and the release review. Claude is faked. */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { getDb } from "@/lib/db/connection";
import {
  CURRENT_DATA_SCHEMA_VERSION,
  createProject,
  deletePlaybook,
  getDataSchemaVersionForTests,
  getPlaybook,
  getSessionById,
  installOwnerTemplatesForAllProjects,
  installOwnerTemplatesForProject,
  listAttentionItems,
  listPlaybooks,
  runDataUpgrades,
  updatePlaybook
} from "@/lib/mock-db";
import type { ChangeSet } from "@/lib/playbooks/owner-review";
import { QUALITY_MANAGER_TEMPLATE } from "@/lib/playbooks/owner-templates";
import { deliveryRunsFor } from "@/lib/workflows/delivery";
import type { WorkflowDeps } from "@/lib/workflows/deps";
import { acceptance } from "@/lib/workflows/steps/delivery";
import { getDefinition, installWorkflows, listVersions, saveDefinition } from "@/lib/workflows/store";
import { startFromTrigger } from "@/lib/workflows/triggers";
import type { StepDefinition, StepState } from "@/lib/workflows/types";
import { JUDGED, clearBusyProject, clearQueuedTasks, executingSession, fakeRunner, shownDiffs } from "./autonomy-helpers";
import { makeFactoryProject } from "./playbooks-helpers";
import { approve, changes, drive, ownerVerdicts } from "./workflows-helpers";

const FACTORY = "p-recursive-factory";
const KEY = "quality-manager-owner";
const FINDING = { file: "tests/format.test.ts", line: 7, input: "an empty list", problem: "The test cannot fail.", fix: "Assert on the result." };

const owners = (projectId = FACTORY) => listPlaybooks({ projectIds: [projectId] });
const manager = (projectId = FACTORY) => owners(projectId).find((playbook) => playbook.templateKey === KEY);
const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "r", alreadyRunning: false }));

const all = { architect: approve, security: approve, ux: approve, quality: approve };
const reviewerNames = (seen: ClaudeOneShotInput[]) =>
  seen
    .map((input) => {
      const system = input.systemPrompt ?? "";
      return /docs\/quality\//.test(system) ? "quality" : /docs\/security\//.test(system) ? "security" : /docs\/design\//.test(system) ? "ux" : "architect";
    })
    .sort();

const deps = (oneShot: (input: ClaudeOneShotInput) => Promise<unknown>, files: string[], diffs: Record<string, string> = {}) => ({
  runner: fakeRunner().runner,
  hasScript: () => true,
  startAgent: startAgent as never,
  owner: { change: async (): Promise<ChangeSet> => ({ files, diffs: shownDiffs(files, diffs), judged: JUDGED }), oneShot: oneShot as never, repoRoot: "/nonexistent" }
});

async function finish(files: string[], verdicts: Parameters<typeof ownerVerdicts>[0] = all, diffs: Record<string, string> = {}) {
  const session = executingSession({ projectId: FACTORY });
  const seen: ClaudeOneShotInput[] = [];
  const result = await evaluateFinishedSession(session.id, deps(ownerVerdicts(verdicts, seen), files, diffs));
  return { session, result, seen, reviews: reviewerNames(seen) };
}

const statuses = (sessionId: string) => {
  const run = deliveryRunsFor(sessionId)[0];
  return Object.fromEntries(run.steps.map((step) => [step.id, run.states[step.id].outcome ?? run.states[step.id].status]));
};

const definition = (key = "change-delivery") => getDefinition(FACTORY, key)!;
const without = (steps: StepDefinition[], id: string) => steps.filter((step) => step.id !== id).map((step) => ({ ...step, needs: step.needs.filter((need) => need !== id) }));
const save = (steps: StepDefinition[], key = "change-delivery") => expect(saveDefinition({ ...definition(key), steps }, "test", "test")).toEqual(expect.objectContaining({ ok: true }));

function setUp() {
  makeFactoryProject();
  installOwnerTemplatesForProject(FACTORY, { enableSchedules: false });
  clearBusyProject(FACTORY);
  clearQueuedTasks();
  startAgent.mockClear();
}

describe("installation", () => {
  it("is a daily owner of docs/quality with a per-review budget and no review paths", () => {
    expect(QUALITY_MANAGER_TEMPLATE).toMatchObject({
      name: "Quality Manager",
      owner: true,
      ownedPaths: ["docs/quality/**"],
      reviewPaths: [],
      supervises: ["plan", "build"],
      trigger: { kind: "cron", cron: "30 2 * * *" },
      budget: { maxBudgetUsd: 1.5, maxTurns: 25, timeoutMinutes: 15 }
    });
    expect(QUALITY_MANAGER_TEMPLATE.instructions).not.toMatch(/docs\/(security|design)\//);
  });

  it("is added to the existing factory project with its schedule on, and to no other", () => {
    makeFactoryProject();
    const other = createProject({ name: "Another", description: "d", githubOrg: "acme", createdByUserId: "u-admin" });
    installOwnerTemplatesForAllProjects();
    expect(manager()?.enabled).toBe(true);
    expect(manager(other.id)).toBeUndefined();
    installOwnerTemplatesForProject(other.id, { enableSchedules: true });
    expect(manager(other.id)).toBeUndefined();
  });

  it("is not brought back after a deletion, nor overwritten after an edit", () => {
    makeFactoryProject();
    installOwnerTemplatesForAllProjects();
    const installed = manager()!;
    const { id: _id, createdAt: _c, updatedAt: _u, templateKey: _t, ...fields } = installed;
    expect(updatePlaybook(installed.id, { ...fields, enabled: false })?.ok).toBe(true);
    installOwnerTemplatesForAllProjects();
    expect(getPlaybook(installed.id)?.enabled).toBe(false);
    deletePlaybook(installed.id);
    installOwnerTemplatesForAllProjects();
    expect(manager()).toBeUndefined();
  });
});

describe("review routing", () => {
  beforeEach(setUp);

  it("has a Quality review that acceptance waits for, beside the other owners' step", () => {
    const steps = definition().steps;
    expect(steps.find((step) => step.id === "quality_manager_review")).toMatchObject({ name: "Quality review", needs: ["checks"], params: { templateKey: KEY }, guard: true });
    expect(steps.find((step) => step.id === "quality_review")).toMatchObject({ name: "Other owners' review", params: { templateKey: "*others" } });
    expect(steps.find((step) => step.id === "acceptance")!.needs).toContain("quality_manager_review");
  });

  it.each([
    [["lib/format.ts"], ["quality"]],
    [["README.md"], ["quality"]],
    [["app/x/page.tsx"], ["quality", "ux"]],
    [["lib/mock-db.ts", "tests/format.test.ts"], ["architect", "quality", "security"]]
  ])("sends %j to %j, the Quality Manager once", async (files, expected) => {
    const { session, result, reviews } = await finish(files);
    expect(result).toMatchObject({ action: "accepted" });
    expect(reviews).toEqual(expected);
    expect(statuses(session.id)).toMatchObject({ quality_manager_review: "pass", quality_review: "skipped" });
  });

  it("shows it the diff of a test file like any other", async () => {
    const { seen } = await finish(["tests/format.test.ts"], all, { "tests/format.test.ts": "+expect(true).toBe(true);" });
    expect(seen).toHaveLength(1);
    expect(seen[0].prompt).toContain("+expect(true).toBe(true);");
    expect(JSON.stringify(seen[0].jsonSchema)).toContain('"findings"');
  });

  it("sends the work back with the evidence", async () => {
    const { session, result } = await finish(["lib/format.ts"], { quality: () => ({ ...changes("ignored"), findings: [FINDING] }) });
    expect(result).toMatchObject({
      action: "owner_changes_requested",
      reasons: ["Quality Manager: tests/format.test.ts:7 (input: an empty list) The test cannot fail. Fix: Assert on the result."]
    });
    expect(startAgent).toHaveBeenCalledOnce();
    expect((startAgent.mock.calls[0] as unknown as [{ message: string }])[0].message).toContain("tests/format.test.ts:7");
    expect(getSessionById(session.id)?.status).not.toBe("completed");
  });

  const asksForChanges = { ...all, quality: () => ({ ...changes("ignored"), findings: [FINDING] }) };

  // Only the Quality Manager asks for changes: they go back as for any work, and the person's own yes to the protected
  // file is asked in the day's one question before the merge (decision 0066).
  it("hands the requests back when a protected file changed and only the Quality Manager asks for changes", async () => {
    const { result } = await finish(["screens/Dashboard.tsx"], asksForChanges);
    expect(result).toMatchObject({ action: "owner_changes_requested" });
    expect(startAgent).toHaveBeenCalledOnce();
  });

  it.each([
    ["a protected file changed and another owner escalated", ["screens/Dashboard.tsx", "lib/mock-db.ts"], { ...asksForChanges, security: () => ({ decision: "escalate" as const, summary: "Unsure.", recommendation: "Look." }) }, "hard_stop:policy_change"]
  ])("asks a person, and hands nothing back, when %s", async (_name, files, verdicts, ruleId) => {
    const { result } = await finish(files, verdicts);
    expect(result).toMatchObject({ action: "asked" });
    expect(startAgent).not.toHaveBeenCalled();
    expect(listAttentionItems({ status: "open" }).find((item) => item.id === (result as { decisionId: string }).decisionId)?.decision?.ruleId).toBe(ruleId);
  });

  it.each([
    ["another owner escalated", { ...asksForChanges, security: () => ({ decision: "escalate" as const, summary: "Unsure.", recommendation: "Look." }) }, "tests/format.test.ts:7", "Security asked for a person: Unsure."],
    ["its change request has no evidence and another owner also asks for changes", { ...all, quality: () => changes("no evidence"), architect: () => changes("Add the upgrade step") }, "Architect: Add the upgrade step", "Quality Manager asked for a person: "]
  ])("sends the requests back with what is left for a person when %s", async (_name, verdicts, request, forPerson) => {
    const { result } = await finish(["lib/mock-db.ts"], verdicts);
    expect(result).toMatchObject({ action: "owner_changes_requested" });
    const [{ message }] = startAgent.mock.calls[0] as unknown as [{ message: string }];
    expect(message).toContain(request);
    expect(message).toContain(forPerson);
  });

  it("asks a person first when the agent asked for one", async () => {
    const session = executingSession({ projectId: FACTORY, lastText: "Done.\n\nThe retention period needs a human decision; I guessed 14 days.\n\nAll checks pass." });
    const result = await evaluateFinishedSession(session.id, deps(ownerVerdicts(asksForChanges), ["lib/format.ts"]));
    expect(result).toMatchObject({ action: "asked" });
    expect(startAgent).not.toHaveBeenCalled();
  });

  it("counts a blocked other owners' review as unfinished where it stands in for the Quality Manager", async () => {
    const steps = without(definition().steps, "quality_manager_review").map((step) => (step.id === "quality_review" ? { ...step, needs: ["checks", "broken"] } : step));
    save([...steps, { id: "broken", name: "Broken", role: "x", kind: "gate", uses: "release_outcome", needs: ["checks"] }]);
    const { result } = await finish(["lib/format.ts"]);
    expect(result).toMatchObject({ action: "asked" });
  });

  it.each([
    ["the step was removed", (steps: StepDefinition[]) => without(steps, "quality_manager_review")],
    ["acceptance no longer waits for it directly", (steps: StepDefinition[]) => steps.map((step) => (step.id === "acceptance" ? { ...step, needs: step.needs.filter((need) => need !== "quality_manager_review") } : step))],
    ["it no longer waits for the checks", (steps: StepDefinition[]) => steps.map((step) => (step.id === "quality_manager_review" ? { ...step, needs: [] } : step))]
  ])("leaves it to the other owners' review when %s", async (_name, change) => {
    const original = definition().steps;
    save(change(original));
    const { session, reviews } = await finish(["lib/format.ts"]);
    // With the unhooked step still in the run it may be asked there too; it is never skipped.
    expect(reviews).toContain("quality");
    expect(statuses(session.id)).toMatchObject({ quality_review: "pass", acceptance: "pass" });
  });

  it.each([
    ["blocked", "waiting"],
    ["cancelled", "waiting"],
    ["not_needed", "done"]
  ] as const)("treats a Quality review skipped as %s as: %s", async (skip, expected) => {
    const session = executingSession({ projectId: FACTORY });
    const steps = definition().steps;
    const states = Object.fromEntries(steps.map((step) => [step.id, { status: "skipped", skip: "not_needed", attempts: 1, rounds: 0 } as StepState]));
    states.quality_manager_review = { ...states.quality_manager_review, skip };
    const context = {
      run: { id: "wr-x", projectId: FACTORY, subject: { sessionId: session.id }, steps, states },
      step: steps.find((step) => step.id === "acceptance")!,
      bag: {
        turn: { id: getSessionById(session.id)!.agentTurn!.id, state: "idle", endedAt: getSessionById(session.id)!.agentTurn!.endedAt!, subtype: "success", lastText: "Done." },
        inspection: { branch: "rf/session-x", defaultBranch: "main", commitsAhead: 1, clean: true, dirtyFiles: [], onDefaultBranch: false, typecheck: "passed", tests: "passed", changedFiles: [], commit: JUDGED.commit }
      },
      deps: { finishedWork: deps(ownerVerdicts(all), []) }
    };
    expect((await acceptance(context as never)).status).toBe(expected);
  });
});

describe("the upgrade of saved workflows (v22)", () => {
  beforeEach(setUp);

  const upgrade = () => {
    getDb().prepare("UPDATE metadata SET value = ? WHERE key = ?").run("21", "data_schema_version");
    runDataUpgrades();
    expect(getDataSchemaVersionForTests()).toBe(CURRENT_DATA_SCHEMA_VERSION);
  };
  /** Copies as installed before this change. */
  const oldSteps = () => ({
    delivery: without(definition().steps, "quality_manager_review").map((step) => (step.id === "quality_review" ? { ...step, name: "Quality Manager review", role: "Quality Manager review" } : step)),
    release: without(definition("release").steps, "quality_release")
  });
  const install = (change: { delivery?: (steps: StepDefinition[]) => StepDefinition[]; release?: (steps: StepDefinition[]) => StepDefinition[] } = {}) => {
    installWorkflows();
    const old = oldSteps();
    save((change.delivery ?? ((steps) => steps))(old.delivery));
    save((change.release ?? ((steps) => steps))(old.release), "release");
    return { delivery: definition(), release: definition("release") };
  };
  const notices = () => listAttentionItems({ projectIds: [FACTORY], status: "open" }).filter((item) => item.title.includes("no Quality Manager review"));

  it("gives a copy the steps and names of the shipped workflows, as one new version each, once", () => {
    const shipped = { delivery: (installWorkflows(), definition().steps), release: definition("release").steps };
    const before = install();
    upgrade();
    expect(definition().steps).toEqual(shipped.delivery);
    expect(definition("release").steps).toEqual(shipped.release);
    expect(definition().version).toBe(before.delivery.version + 1);
    expect(definition("release").version).toBe(before.release.version + 1);
    expect(listVersions(definition().id)[0]).toMatchObject({ number: definition().version, author: "system" });
    const after = [definition(), definition("release")];
    upgrade();
    expect([definition(), definition("release")]).toEqual(after);
    expect(notices()).toEqual([]);
  });

  it("keeps a person's edits", () => {
    install({
      delivery: (steps) => steps.map((step) => (step.id === "quality_review" ? { ...step, name: "My review", role: "Mine" } : step.id === "develop" ? { ...step, name: "My developer" } : step)),
      release: (steps) => steps.map((step) => (step.id === "qa_journeys" ? { ...step, name: "My journeys" } : step))
    });
    upgrade();
    expect(definition().steps.find((step) => step.id === "develop")?.name).toBe("My developer");
    expect(definition().steps.find((step) => step.id === "quality_review")).toMatchObject({ name: "My review", role: "Mine" });
    expect(definition().steps.find((step) => step.id === "quality_manager_review")).toBeDefined();
    expect(definition("release").steps.find((step) => step.id === "qa_journeys")).toMatchObject({ name: "My journeys", uses: "slot" });
    expect(definition("release").steps.find((step) => step.id === "release_gate")?.needs).toEqual(["architect_release", "security_release", "quality_release"]);
  });

  it.each([
    ["the id taken", (steps: StepDefinition[]) => [...steps, { id: "quality_manager_review", name: "Mine", role: "x", kind: "gate" as const, uses: "report", needs: [] }]],
    ["no checks step", (steps: StepDefinition[]) => steps.filter((step) => step.id !== "checks").map((step) => ({ ...step, needs: step.needs.map((need) => (need === "checks" ? "develop" : need)) }))],
    ["no room", (steps: StepDefinition[]) => [...steps, ...Array.from({ length: 30 - steps.length }, (_, i) => ({ id: `extra_${i}`, name: "x", role: "x", kind: "gate" as const, uses: "report", needs: [] }))]]
  ])("adds no review where there is %s, renames what it may, and says so once", (_name, change) => {
    const before = install({ delivery: change });
    upgrade();
    upgrade();
    expect(definition().steps.map((step) => step.id)).toEqual(before.delivery.steps.map((step) => step.id));
    expect(definition().steps.find((step) => step.id === "quality_review")?.name).toBe("Other owners' review");
    expect(notices()).toHaveLength(1);
  });

  it.each([
    ["no release gate", (steps: StepDefinition[]) => without(steps, "release_gate")],
    ["a merge that no longer waits for the reviews", (steps: StepDefinition[]) => steps.map((step) => (step.id === "merge" ? { ...step, needs: [] } : step))]
  ])("leaves a release workflow with %s alone, and says so", (_name, change) => {
    const before = install({ release: change });
    upgrade();
    expect(definition("release")).toEqual(before.release);
    expect(notices()).toHaveLength(1);
  });

  it("sees that a merge step without a topic no longer waits for the reviews", () => {
    const before = install({ release: (steps) => steps.map((step) => (step.id === "merge" ? { ...step, needs: [], params: {} } : step)) });
    upgrade();
    expect(definition("release")).toEqual(before.release);
    expect(notices()).toHaveLength(1);
  });

  it("runs on a database without workflows", () => {
    getDb().prepare("DELETE FROM records WHERE type IN ('workflow_definition', 'workflow_version')").run();
    upgrade();
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM records WHERE type = 'workflow_definition'").get()).toEqual({ n: 0 });
  });
});

describe("the release review", () => {
  beforeEach(setUp);

  const JOURNEYS = "# Journeys\n- A member signs in and sees the dashboard.";
  type Answer = { decision: string; findings?: unknown[] };

  async function release(options: { quality?: Answer; journeys?: string | null } = {}) {
    const seen: ClaudeOneShotInput[] = [];
    const oneShot = async (input: ClaudeOneShotInput) => {
      seen.push(input);
      const answer = /docs\/quality\//.test(input.systemPrompt ?? "") ? (options.quality ?? { decision: "approve" }) : { decision: "approve" };
      return { ok: true as const, text: JSON.stringify({ summary: "Reviewed.", ...answer }), costUsd: 0.01 };
    };
    const workflowDeps: WorkflowDeps = {
      playbook: { oneShot, collectors: {} },
      owner: { oneShot, repoRoot: "/nonexistent" },
      journeys: () => (options.journeys === null ? undefined : (options.journeys ?? JOURNEYS))
    };
    const saved = saveDefinition({ ...definition("release"), enabled: true }, "test", "on");
    if (!saved.ok) throw new Error(saved.errors.join(" "));
    const run = await drive(startFromTrigger(saved.value, "manual", "release-1", {}, workflowDeps)!.id, workflowDeps);
    const quality = seen.filter((input) => /docs\/quality\//.test(input.systemPrompt ?? ""));
    return { run, quality, decisions: listAttentionItems({ status: "open" }).filter((item) => item.kind === "decision") };
  }

  it("keeps the QA journeys slot and gives the Quality Manager the owned journeys and its question", async () => {
    const { run, quality, decisions } = await release();
    expect(run.states.qa_journeys.status).toBe("skipped");
    expect(run.states.quality_release.outcome).toBe("pass");
    expect(quality).toHaveLength(1);
    expect(quality[0].prompt).toContain("A member signs in and sees the dashboard.");
    expect(quality[0].prompt).toContain("check each user journey you own");
    expect(decisions[0].title).toMatch(/Merge/);
  });

  it.each([
    ["asks for changes with evidence", { quality: { decision: "request_changes", findings: [FINDING] } }],
    ["asks for changes without evidence", { quality: { decision: "request_changes" } }],
    ["escalates", { quality: { decision: "escalate" } }],
    ["answers nothing usable", { quality: { decision: "maybe" } }]
  ])("never reaches the merge when it %s", async (_name, options) => {
    const { run, decisions } = await release(options);
    expect(run.states.merge).toMatchObject({ status: "skipped", skip: "blocked" });
    expect(decisions.filter((item) => /Merge/.test(item.title))).toEqual([]);
    expect(run.status).toBe("failed");
  });

  it.each([
    ["cannot be read", null],
    ["is blank", "  \n\u200b"]
  ])("escalates without asking Claude when the journeys document %s", async (_name, journeys) => {
    const { run, quality } = await release({ journeys });
    expect(run.states.quality_release.outcome).toBe("escalate");
    expect(quality).toEqual([]);
    expect(run.states.merge).toMatchObject({ status: "skipped", skip: "blocked" });
  });

  it("does not rely on an approval of journeys that did not fit", async () => {
    const { run } = await release({ journeys: `# Journeys\n${"- a step\n".repeat(5000)}` });
    expect(run.states.quality_release.outcome).toBe("escalate");
  });

  it("never reaches the merge when its step was blocked", async () => {
    const steps = definition("release").steps.map((step) => (step.id === "quality_release" ? { ...step, needs: [...step.needs, "broken"] } : step));
    save([...steps, { id: "broken", name: "Broken", role: "x", kind: "gate", uses: "release_outcome", needs: [] }], "release");
    const { run, quality, decisions } = await release();
    expect(quality).toEqual([]);
    expect(run.states.quality_release).toMatchObject({ status: "skipped", skip: "blocked" });
    expect(run.states.merge).toMatchObject({ status: "skipped", skip: "blocked" });
    expect(decisions.filter((item) => /Merge/.test(item.title))).toEqual([]);
  });

  it("is skipped, and shown as skipped, without a Quality Manager", async () => {
    deletePlaybook(manager()!.id);
    const { run, decisions } = await release();
    expect(run.states.quality_release).toMatchObject({ status: "skipped", skip: "unavailable", detail: "There is no Quality Manager playbook in this project." });
    expect(decisions[0].title).toMatch(/Merge/);
  });
});
