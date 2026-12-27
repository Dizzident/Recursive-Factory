/** Where UI changes are reviewed, what always needs a person, and the upgrade of saved workflows. Claude is faked. */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { launchBatch } from "@/lib/autonomy/dispatcher";
import { evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { getDb } from "@/lib/db/connection";
import { CURRENT_DATA_SCHEMA_VERSION, createDocumentationTask, createImprovementTaskFromPlaybook, deletePlaybook, getDataSchemaVersionForTests, getSessionById, listAttentionItems, listPlaybooks, runDataUpgrades } from "@/lib/mock-db";
import { protectedEffects } from "@/lib/must-ask/protected";
import { takesEffectAtMerge } from "@/lib/must-ask/when";
import { diffHardStopPaths, ownersForPlan } from "@/lib/playbooks/owner-review";
import type { ChangeSet } from "@/lib/playbooks/owner-review";
import { deliveryRunsFor } from "@/lib/workflows/delivery";
import { acceptance } from "@/lib/workflows/steps/delivery";
import { getDefinition, installWorkflows, listVersions, saveDefinition } from "@/lib/workflows/store";
import type { StepDefinition, StepState } from "@/lib/workflows/types";
import { JUDGED, PROJECT, clearBusyProject, clearQueuedTasks, executingSession, fakeRunner, setPolicy, shownDiffs } from "./autonomy-helpers";
import { approve, changes, installOwners, ownerVerdicts } from "./workflows-helpers";

const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "r", alreadyRunning: false }));
const UI = ["app/(workspace)/projects/[projectId]/page.tsx", "components/owners-panel.tsx"];
const all = { architect: approve, security: approve, ux: approve };

beforeEach(() => {
  clearBusyProject();
  clearQueuedTasks();
  startAgent.mockClear();
});

const deps = (oneShot: (input: ClaudeOneShotInput) => Promise<unknown>, files: string[]) => ({
  runner: fakeRunner().runner,
  hasScript: () => true,
  startAgent: startAgent as never,
  owner: { change: async (): Promise<ChangeSet> => ({ files, diffs: shownDiffs(files), judged: JUDGED }), oneShot: oneShot as never, repoRoot: "/nonexistent" }
});

const reviewerNames = (seen: ClaudeOneShotInput[]) =>
  seen.map((input) => (/docs\/security\//.test(input.systemPrompt ?? "") ? "security" : /docs\/design\//.test(input.systemPrompt ?? "") ? "ux" : "architect")).sort();

async function finish(files: string[], verdicts: Parameters<typeof ownerVerdicts>[0] = all) {
  const session = executingSession();
  const seen: ClaudeOneShotInput[] = [];
  const result = await evaluateFinishedSession(session.id, deps(ownerVerdicts(verdicts, seen), files));
  return { session, result, reviews: reviewerNames(seen) };
}

const statuses = (sessionId: string) => {
  const run = deliveryRunsFor(sessionId)[0];
  return Object.fromEntries(run.steps.map((step) => [step.id, run.states[step.id].outcome ?? run.states[step.id].status]));
};

const delivery = () => getDefinition(PROJECT, "change-delivery")!;
const without = (steps: StepDefinition[], id: string) => steps.filter((step) => step.id !== id).map((step) => ({ ...step, needs: step.needs.filter((need) => need !== id) }));
const save = (steps: StepDefinition[]) => expect(saveDefinition({ ...delivery(), steps }, "test", "test")).toEqual(expect.objectContaining({ ok: true }));

describe("review routing", () => {
  beforeEach(() => void installOwners());

  it("has a UX review that acceptance waits for", () => {
    const steps = delivery().steps;
    expect(steps.find((step) => step.id === "ux_review")).toMatchObject({ name: "UX review", needs: ["checks"], params: { templateKey: "ux-designer-owner" }, guard: true });
    expect(steps.find((step) => step.id === "acceptance")!.needs).toContain("ux_review");
  });

  it("sends a UI-only change to the UX review, once", async () => {
    const { session, result, reviews } = await finish(UI);
    expect(result).toMatchObject({ action: "accepted" });
    expect(reviews).toEqual(["ux"]);
    expect(statuses(session.id)).toMatchObject({ ux_review: "pass", quality_review: "skipped", acceptance: "pass" });
  });

  it("does not send a lib-only change to it", async () => {
    const { session, reviews } = await finish(["lib/mock-db.ts", "lib/format.ts"]);
    expect(reviews).toEqual(["architect", "security"]);
    expect(statuses(session.id)).toMatchObject({ ux_review: "skipped", quality_review: "skipped" });
  });

  it("keeps Security on a server action beside the UX review", async () => {
    expect((await finish(["app/x/actions.ts", "app/x/page.tsx"])).reviews).toEqual(["security", "ux"]);
  });

  it("blocks acceptance when the UX Designer asks for changes", async () => {
    const { session, result } = await finish(UI, { ...all, ux: () => changes("Add an empty state") });
    expect(result).toMatchObject({ action: "owner_changes_requested", reasons: ["UX Designer: Add an empty state"] });
    expect(getSessionById(session.id)?.status).not.toBe("completed");
  });

  it("does not count a UX review that could not run as an approval", async () => {
    const { session, result } = await finish(UI, { architect: approve, security: approve });
    expect(result).toMatchObject({ action: "asked" });
    expect(getSessionById(session.id)?.status).not.toBe("completed");
  });

  it.each([
    ["blocked", "escalate"],
    ["cancelled", "escalate"],
    ["not_needed", "pass"]
  ] as const)("treats a UX review skipped as %s as: %s", async (skip, expected) => {
    const session = executingSession();
    const steps = delivery().steps;
    const states = Object.fromEntries(steps.map((step) => [step.id, { status: "skipped", skip: "not_needed", attempts: 1, rounds: 0 } as StepState]));
    states.ux_review = { ...states.ux_review, skip };
    const context = {
      run: { id: "wr-x", projectId: PROJECT, subject: { sessionId: session.id }, steps, states },
      step: steps.find((step) => step.id === "acceptance")!,
      bag: {
        turn: { id: getSessionById(session.id)!.agentTurn!.id, state: "idle", endedAt: getSessionById(session.id)!.agentTurn!.endedAt!, subtype: "success", lastText: "Done." },
        inspection: { branch: "rf/session-x", defaultBranch: "main", commitsAhead: 1, clean: true, dirtyFiles: [], onDefaultBranch: false, typecheck: "passed", tests: "passed", changedFiles: [], commit: JUDGED.commit }
      },
      deps: { finishedWork: deps(ownerVerdicts(all), UI) }
    };
    const result = await acceptance(context as never);
    expect(result.status).toBe(expected === "pass" ? "done" : "waiting");
    expect(getSessionById(session.id)?.status === "completed").toBe(expected === "pass");
  });

  it.each([
    ["the step was removed", (steps: StepDefinition[]) => without(steps, "ux_review")],
    ["acceptance no longer waits for it directly", (steps: StepDefinition[]) => steps.map((step) => (step.id === "acceptance" ? { ...step, needs: step.needs.filter((need) => need !== "ux_review") } : step))],
    ["it no longer waits for the checks", (steps: StepDefinition[]) => steps.map((step) => (step.id === "ux_review" ? { ...step, needs: [] } : step))]
  ])("leaves the UX Designer to the Quality Manager review when %s", async (_name, change) => {
    const original = delivery().steps;
    save(change(original));
    try {
      const { session, reviews } = await finish(UI);
      expect(reviews).toContain("ux");
      expect(statuses(session.id)).toMatchObject({ quality_review: "pass", acceptance: "pass" });
    } finally {
      save(original);
    }
  });
});

describe("the upgrade of saved workflows (v17)", () => {
  const upgrade = () => {
    getDb().prepare("UPDATE metadata SET value = ? WHERE key = ?").run("16", "data_schema_version");
    runDataUpgrades();
    expect(getDataSchemaVersionForTests()).toBe(CURRENT_DATA_SCHEMA_VERSION);
  };
  /** A copy as installed before this change, with an edit of a person's own. */
  const oldCopy = (change: (steps: StepDefinition[]) => StepDefinition[] = (steps) => steps) => {
    installWorkflows();
    save(change(without(delivery().steps, "ux_review")).map((step) => (step.id === "develop" ? { ...step, name: "My developer" } : step)));
    return delivery();
  };

  it("adds the review, keeps edits and records a version, once", async () => {
    installOwners();
    const before = oldCopy();
    upgrade();
    const after = delivery();
    expect(after.version).toBe(before.version + 1);
    expect(after.steps.find((step) => step.id === "develop")?.name).toBe("My developer");
    expect(after.steps.find((step) => step.id === "ux_review")).toMatchObject({ needs: ["checks"], uses: "delivery.owner_review" });
    expect(after.steps.find((step) => step.id === "acceptance")?.needs).toContain("ux_review");
    expect(listVersions(after.id)[0]).toMatchObject({ number: after.version, author: "system" });
    upgrade();
    expect(delivery().version).toBe(after.version);
    const { session, reviews } = await finish(UI);
    expect(reviews).toEqual(["ux"]);
    expect(statuses(session.id)).toMatchObject({ ux_review: "pass", quality_review: "skipped" });
  });

  it("reviews the interface through the Quality Manager step before it has run", async () => {
    installOwners();
    oldCopy();
    const { session, reviews } = await finish(UI);
    expect(reviews).toEqual(["ux"]);
    expect(statuses(session.id)).toMatchObject({ quality_review: "pass" });
  });

  it.each([
    ["no checks step", (steps: StepDefinition[]) => steps.filter((step) => step.id !== "checks").map((step) => ({ ...step, needs: step.needs.map((need) => (need === "checks" ? "develop" : need)) }))],
    ["the id taken", (steps: StepDefinition[]) => [...steps, { id: "ux_review", name: "Mine", role: "x", kind: "gate" as const, uses: "report", needs: [] }]],
    ["no room", (steps: StepDefinition[]) => [...steps, ...Array.from({ length: 30 - steps.length }, (_, i) => ({ id: `extra_${i}`, name: "x", role: "x", kind: "gate" as const, uses: "report", needs: [] }))]]
  ])("leaves a definition with %s alone", (_name, change) => {
    const before = oldCopy(change);
    upgrade();
    expect(delivery()).toEqual(before);
  });

  it("runs on a database without workflows", () => {
    getDb().prepare("DELETE FROM records WHERE type IN ('workflow_definition', 'workflow_version')").run();
    upgrade();
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM records WHERE type = 'workflow_definition'").get()).toEqual({ n: 0 });
  });
});

describe("mockups always need a person", () => {
  it("counts screens/** as protected, also as git quotes it", () => {
    const paths = ["screens/Dashboard.tsx", "./screens/a.tsx", '"screens/\\303\\251.png"', "screens", "screens/images/a.png"];
    expect(diffHardStopPaths(paths)).toEqual(paths);
    expect(diffHardStopPaths(["app/screens/a.tsx", "screenshots/a.png", "docs/screens.md"])).toEqual([]);
  });

  // Asked in the day's one question instead, before the merge: a mockup takes effect for every later session once it is
  // combined (decision 0066). The gate conformance tests run that merge with real git.
  it("holds the merge of finished work that changes one for the person's yes, although every owner approves", async () => {
    installOwners();
    const { result } = await finish(["screens/Dashboard.tsx"]);
    expect(result).toMatchObject({ action: "accepted" });
    const [effect] = protectedEffects([{ path: "screens/Dashboard.tsx", after: { mode: "100644", id: "a".repeat(40) } }], diffHardStopPaths);
    expect(effect).toMatchObject({ item: "rules", key: "protected:screens/Dashboard.tsx" });
    expect(takesEffectAtMerge(effect)).toBe(true);
  });

  // Every name `isMockupPath` takes for a mockup is held at the merge too, a file named just "screens" included.
  it("holds a change to every path counted as a mockup at the merge, not only those under screens/", () => {
    const paths = ["screens/Dashboard.tsx", "./screens/a.tsx", '"screens/\\303\\251.png"', "screens", "screens/images/a.png", "SCREENS"];
    for (const path of paths) expect(diffHardStopPaths([path]), path).toEqual([path]);
    for (const path of paths) expect(takesEffectAtMerge({ path, key: `protected:${path}` }), path).toBe(true);
    for (const path of ["screenshots", "screens.md", "app/screens"]) expect(takesEffectAtMerge({ path, key: `protected:${path}` }), path).toBe(false);
  });
});

describe("plans", () => {
  const plan = (step: string, changedPaths: string[] = []) => async () =>
    ({ ok: true, text: JSON.stringify({ summary: "Do it", steps: [step], newRepositories: [], filesToModify: 2, changedPaths, testSuites: 1, assumptions: [] }) }) as never;
  const task = (title: string) => createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: `r-${title.length}`, title, detail: "d", recommendation: title })!;
  const launch = (planRunner: ReturnType<typeof plan>, batch = [task("Tidy the page")]) =>
    launchBatch(PROJECT, batch, { planRunner, startAgent: startAgent as never, owner: { oneShot: ownerVerdicts(all) as never, repoRoot: "/nonexistent" } });
  const onlyUx = () => {
    for (const playbook of installOwners()) if (playbook.templateKey !== "ux-designer-owner") deletePlaybook(playbook.id);
  };

  beforeEach(() => setPolicy("balanced"));

  it("asks about a plan that changes a mockup, although every owner approves", async () => {
    installOwners();
    const result = await launch(plan("Redraw the dashboard", ["screens/Dashboard.tsx"]));
    expect(result).toMatchObject({ plan: "asked" });
    expect(listAttentionItems({ status: "open" })[0].detail).toContain("approved mockups");
  });

  it("asks about a risky screen-only plan when the UX Designer is the only owner", async () => {
    onlyUx();
    const result = await launch(plan("Restyle the sign in form in app/login/page.tsx", ["app/login/page.tsx"]));
    expect(result).toMatchObject({ plan: "asked" });
    expect(startAgent).not.toHaveBeenCalled();
    expect(listAttentionItems({ status: "open" })[0].detail).toContain("UX Designer (approve)");
  });

  it("never lets the UX Designer clear a hard stop", async () => {
    onlyUx();
    const result = await launch(plan("Delete the project data from app/x/page.tsx", ["app/x/page.tsx"]));
    expect(result).toMatchObject({ plan: "asked" });
  });

  it("asks about a risky plan for the UX Designer's own documents", async () => {
    onlyUx();
    const ux = listPlaybooks({ projectIds: [PROJECT] })[0];
    const doc = createDocumentationTask({ projectId: PROJECT, ownerPlaybookId: ux.id, runId: "d-1", title: "Forms", proposedChange: "Update.", docChange: { files: [{ path: "docs/design/components.md", content: "# Forms\n" }], reason: "stale" } })!;
    const result = await launch(plan("Describe the sign in form", ["docs/design/components.md"]), [doc]);
    expect(result).toMatchObject({ plan: "asked" });
  });

  it("finds route paths with brackets for every owner, as additional reviewers", () => {
    installOwners();
    const names = (text: string) => ownersForPlan(PROJECT, text, []).map((owner) => owner.name);
    expect(names("Edit app/(workspace)/projects/[projectId]/page.tsx.")).toEqual(["UX Designer"]);
    expect(names("Edit (app/(workspace)/projects/[projectId]/actions.ts)")).toEqual(["Security"]);
    expect(names("- app/(workspace)/.../actions.ts")).toEqual(["Security"]);
    expect(names("Edit app/api/[[...slug]]/route.ts")).toEqual(["Security"]);
    expect(names("Edit lib/claude/(tools)/[id].ts")).toEqual(["Architect"]);
  });
});
