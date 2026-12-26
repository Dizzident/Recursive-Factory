import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { BACKFILLS_PER_WAITING_PLAN, dispatchProject, getWaitingBatches, groupTasks, releaseInterruptedPlans, startBlocker, startOrQueueSession, startWaitingSessions } from "@/lib/autonomy/dispatcher";
import { requestDecision } from "@/lib/autonomy/decisions";
import { enqueueBackgroundJob, waitForBackgroundJobsForTests } from "@/lib/claude/background-jobs";
import { areaOfPath, areasFromPaths, areasOverlap, changedPathsFromPlanText, firstConflict, firstOverlap, isExclusive, predictAreas, predictAreasFromText, SHAREABLE_AREAS } from "@/lib/dispatch/areas";
import {
  createImprovementTaskFromPlaybook,
  createSession,
  getImprovementTask,
  getSessionById,
  patchImprovementTask,
  listSessionsForProject,
  patchSession,
  setProjectMaxParallelSessions,
  setSessionPlan,
  transitionSessionStatus,
  updateSystemSettings,
  getSystemSettings
} from "@/lib/mock-db";
import { inFlightSessions, planningSlots, plansWaitingForArea, sessionCapacity, sessionsHoldingAreas } from "@/lib/parallel/capacity";
import { buildParallelSummary } from "@/lib/parallel/summary";
import { transitionSession } from "@/lib/session-lifecycle";
import { PROJECT, clearBusyProject, clearQueuedTasks, executingSession } from "./autonomy-helpers";

function task(title: string, proposedChange = title) {
  const created = createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: `r-${title.length}-${title.slice(0, 6)}`, title, detail: `Reflection for ${title}`, recommendation: proposedChange });
  if (!created) throw new Error("duplicate task");
  return created;
}

const plan = () => async () =>
  ({ ok: true, text: JSON.stringify({ summary: "Do it", steps: ["Make the change"], newRepositories: [], filesToModify: 2, testSuites: 1, assumptions: [] }) }) as never;
const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "rs-1", alreadyRunning: false }));

function setGlobalCap(globalMaxParallelSessions: number) {
  const current = getSystemSettings();
  updateSystemSettings({ storagePath: current.sourceCodeRoot, githubAppSettings: current.githubAppSettings, globalMaxParallelSessions });
}

afterEach(() => vi.unstubAllEnvs());

beforeEach(() => {
  vi.stubEnv("RF_PROCESS_TASK_PERCENT", "100"); // the share of process work is tested in process-share.test.ts
  clearBusyProject();
  clearQueuedTasks();
  startAgent.mockClear();
});

describe("area prediction", () => {
  it.each(["Fix the git network fetch", "Fix git-network", "Fix the git runtime", "Clean up worktrees"])("counts the git network module in: %s", (text) => {
    expect(predictAreasFromText(text)).toEqual(expect.arrayContaining(["lib/git-runtime", "lib/git-network"]));
  });

  it("does not read the words inside another word", () => {
    expect(predictAreasFromText("Draw the digit networks")).not.toContain("lib/git-network");
  });

  it("reads areas from paths in the text", () => {
    expect(predictAreasFromText("Update lib/autonomy/dispatcher.ts and lib/autonomy/recovery.ts")).toEqual(["lib/autonomy/dispatcher", "lib/autonomy/recovery"]);
    expect(predictAreasFromText("Split lib/claude/ into two modules")).toEqual(["lib/claude"]);
    expect(predictAreasFromText("Change app/(workspace)/projects/[projectId]/page.tsx")).toEqual(["app/(workspace)/projects"]);
    expect(predictAreasFromText("Edit lib/mock-db.ts and package.json")).toEqual(["lib/mock-db", "package.json"]);
    expect(areaOfPath("tests/parallel-dispatch.test.ts")).toBe("tests/parallel-dispatch");
    expect(areaOfPath("docs/AUTONOMY.md")).toBe("docs/AUTONOMY");
    // Both hold the data schema version and its upgrade steps, so they never change side by side.
    expect(firstOverlap(areasFromPaths(["scripts/run-data-upgrades.mjs"]), areasFromPaths(["lib/mock-db.ts"]))).toBe("lib/mock-db");
  });

  it("falls back to keywords, then to unknown (exclusive)", () => {
    expect(predictAreas("Make the playbook runner retry")).toEqual(["lib/playbooks"]);
    expect(predictAreas("Be nicer to people")).toEqual(["unknown"]);
    expect(isExclusive(predictAreas(""))).toBe(true);
    expect(isExclusive(["lib/a"])).toBe(false);
  });

  it("gives each API route its own area, and a plan naming the whole app/api folder still covers them", () => {
    expect(areaOfPath("app/api/claude/stream/route.ts")).toBe("app/api/claude");
    expect(areaOfPath("app/api/projects/[projectId]/repositories/route.ts")).toBe("app/api/projects");
    expect(firstOverlap(areasFromPaths(["app/api/claude/stream/route.ts"]), areasFromPaths(["app/api/projects/route.ts"]))).toBeUndefined();
    expect(firstOverlap(areasFromPaths(["app/api/"]), areasFromPaths(["app/api/projects/route.ts"]))).toBe("app/api / app/api/projects");
    expect(areaOfPath("app/(workspace)/projects/page.tsx")).toBe("app/(workspace)/projects");
  });

  it("finds overlaps between related areas; unknown only collides with unknown", () => {
    expect(firstOverlap(["lib/autonomy"], ["lib/playbooks"])).toBeUndefined();
    expect(firstOverlap(["lib/autonomy", "docs/X"], ["lib/autonomy"])).toBe("lib/autonomy");
    expect(areasOverlap(["app/(workspace)/projects"], ["app/(workspace)/projects/x"])).toBe(true);
    expect(areasOverlap(["unknown"], ["lib/a"])).toBe(false);
    expect(areasOverlap(["unknown"], ["unknown"])).toBe(true);
    expect(areasOverlap(["lib/a"], ["lib/ab"])).toBe(false);
  });

  it("gives a batch the union of its tasks' areas, and one unknown task makes it exclusive", () => {
    const batches = groupTasks([task("One in lib/aaa/x.ts", "Edit lib/aaa/x.ts and docs/FOO.md")]);
    expect(batches[0].areas).toEqual(["docs/FOO", "lib/aaa/x"]);
    const mixed = groupTasks([task("Vague thing", "Make it better")]);
    expect(mixed[0].areas).toEqual(["unknown"]);
  });
});

describe("how many sessions run at once", () => {
  it("starts up to the project's limit in one pass and leaves the rest waiting with a reason", async () => {
    setProjectMaxParallelSessions(PROJECT, 2);
    task("Tidy lib/aaa/one.ts");
    task("Tidy lib/bbb/two.ts");
    task("Tidy lib/ccc/three.ts");
    const result = await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    expect(result).toMatchObject({ status: "dispatched" });
    expect(startAgent).toHaveBeenCalledTimes(2);
    const waiting = getWaitingBatches(PROJECT);
    expect(waiting).toHaveLength(1);
    expect(waiting[0].reason).toContain("No free session slot");

    // Nothing more is planned while the project is at its limit.
    const again = await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    expect(again).toMatchObject({ status: "waiting" });
    expect(startAgent).toHaveBeenCalledTimes(2);
    expect(getWaitingBatches(PROJECT)[0].reason).toContain("No free session slot");
  });

  it("holds the project's limit to the global cap at dispatch time", async () => {
    setProjectMaxParallelSessions(PROJECT, 3);
    setGlobalCap(1);
    task("Tidy lib/aaa/one.ts");
    task("Tidy lib/bbb/two.ts");
    await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    expect(startAgent).toHaveBeenCalledTimes(1);
    expect(planningSlots(PROJECT)).toBe(0);
  });

  it("counts running sessions of other projects against the global cap", () => {
    setProjectMaxParallelSessions(PROJECT, 3);
    setGlobalCap(2);
    executingSession({ idle: false });
    expect(sessionCapacity(PROJECT)).toMatchObject({ projectLimit: 2, projectRunning: 1, available: 1 });
    executingSession({ idle: false, projectId: "p-security-audit" });
    expect(sessionCapacity(PROJECT)).toMatchObject({ globalRunning: 2, available: 0 });
    expect(sessionCapacity("p-security-audit").available).toBe(0);
  });

  it("does not let two simultaneous starts take the last slot", async () => {
    setProjectMaxParallelSessions(PROJECT, 1);
    const a = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Change lib/aaa/x.ts" });
    const b = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Change lib/bbb/y.ts" });
    for (const session of [a, b]) {
      setSessionPlan(session.id, "Steps:\n1. Do it");
    }
    const slowStart = vi.fn(async ({ sessionId }: { sessionId: string }) => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      transitionSessionStatus(sessionId, "executing");
      return { ok: true as const, runtimeSessionId: "rs", alreadyRunning: false };
    });
    const outcomes = await Promise.all([startOrQueueSession(a.id, { startAgent: slowStart as never }), startOrQueueSession(b.id, { startAgent: slowStart as never })]);
    expect(outcomes.sort()).toEqual(["started", "waiting"]);
    expect(slowStart).toHaveBeenCalledTimes(1);
  });
});

describe("keeping parallel sessions on unrelated areas", () => {
  it("does not run two batches that touch the same area, and records why", async () => {
    setProjectMaxParallelSessions(PROJECT, 3);
    // Five tasks in one area become two batches (4 + 1) with the same area: only one may run.
    for (const name of ["one", "two", "three", "four", "five"]) {
      task(`Fix ${name} in lib/git-runtime.ts`);
    }
    task("Tidy lib/other/area.ts");
    const result = await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    // Two sessions are planned (the git-runtime plan is risky, so it waits for approval); the second git-runtime batch waits.
    expect(result).toMatchObject({ status: "dispatched" });
    expect(listSessionsForProject(PROJECT).filter((session) => session.dispatchedTaskIds?.length)).toHaveLength(2);
    const waiting = getWaitingBatches(PROJECT);
    expect(waiting).toHaveLength(1);
    expect(waiting[0].reason).toMatch(/lib\/git-runtime/);
    expect(waiting[0].areas).toEqual(["lib/git-runtime"]);
  });

  it("runs an unknown-area batch beside a known one", async () => {
    setProjectMaxParallelSessions(PROJECT, 3);
    task("Be nicer to people", "Make it better");
    task("Tidy lib/aaa/one.ts");
    await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    expect(startAgent).toHaveBeenCalledTimes(2);
    expect(getWaitingBatches(PROJECT)).toHaveLength(0);
  });

  it("keeps an unknown-area batch waiting while another unknown-area session runs", async () => {
    setProjectMaxParallelSessions(PROJECT, 3);
    const running = executingSession({ idle: false });
    patchSession(running.id, { areas: ["unknown"] });
    task("Be nicer to people", "Make it better");
    await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    expect(startAgent).not.toHaveBeenCalled();
    expect(getWaitingBatches(PROJECT)[0].reason).toMatch(/one after the other|Changes/);
  });

  it("does not hold work back because tasks mention shared documents", async () => {
    setProjectMaxParallelSessions(PROJECT, 3);
    task("Guidance in AGENTS.md", "Add a line to AGENTS.md about scratch files and tick IMPLEMENTATION_PLAN.md");
    task("Tidy lib/aaa/one.ts", "Fix lib/aaa/one.ts; read AGENTS.md first and update IMPLEMENTATION_PLAN.md");
    task("Tidy lib/bbb/two.ts", "Fix lib/bbb/two.ts; read AGENTS.md first");
    await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    expect(startAgent).toHaveBeenCalledTimes(3);
    expect(getWaitingBatches(PROJECT)).toHaveLength(0);
  });

  it("keeps a batch waiting while a running session works on the same area", async () => {
    setProjectMaxParallelSessions(PROJECT, 3);
    const running = executingSession({ idle: false });
    patchSession(running.id, { areas: ["lib/aaa"] });
    task("Tidy lib/aaa/one.ts");
    const result = await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    expect(result).toMatchObject({ status: "waiting", code: "area_conflict" });
    expect(startAgent).not.toHaveBeenCalled();
    expect(getWaitingBatches(PROJECT)[0].reason).toContain(`"${running.id}"`.replace(/"/g, "")) ;
  });

  it("starts a waiting session once the conflicting one has finished", async () => {
    setProjectMaxParallelSessions(PROJECT, 3);
    const running = executingSession({ idle: false });
    patchSession(running.id, { areas: ["lib/aaa"] });
    const waiting = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Change lib/aaa/x.ts" });
    setSessionPlan(waiting.id, "Steps:\n1. Do it");
    patchSession(waiting.id, { areas: ["lib/aaa"] });
    expect(await startOrQueueSession(waiting.id, { startAgent })).toBe("waiting");
    expect(getSessionById(waiting.id)).toMatchObject({ autoStart: true });
    expect(getSessionById(waiting.id)?.waitReason).toContain(`Waiting for ${running.id}: both change lib/aaa`);
    expect(await startWaitingSessions({ startAgent })).toEqual([]);

    transitionSession(running.id, "completed");
    expect(await startWaitingSessions({ startAgent })).toEqual([waiting.id]);
    expect(getSessionById(waiting.id)?.waitReason).toBeUndefined();
  });

  it("starts an unrelated session beside a running one", async () => {
    setProjectMaxParallelSessions(PROJECT, 2);
    const running = executingSession({ idle: false });
    patchSession(running.id, { areas: ["lib/aaa"] });
    const other = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Change lib/bbb/x.ts" });
    setSessionPlan(other.id, "Steps:\n1. Do it");
    expect(await startOrQueueSession(other.id, { startAgent })).toBe("started");
  });
});

describe("large shared files", () => {
  const db = areasFromPaths(["lib/mock-db.ts"]);
  const types = areasFromPaths(["lib/types.ts"]);

  it("lets two sessions change lib/mock-db.ts or lib/types.ts, and makes a third wait", () => {
    expect([...SHAREABLE_AREAS.keys()].sort()).toEqual(["lib/mock-db", "lib/types", "serial:docs/decisions", "serial:docs/security/threat-model.md"]);
    expect(firstConflict([...db, ...types], [db])).toBeUndefined();
    expect(firstConflict([...db, ...types], [types, db])).toBeUndefined();
    expect(firstConflict([...db, "lib/aaa"], [[...db, "lib/bbb"], ["lib/ccc"]])).toBeUndefined();
    expect(firstConflict(db, [db, [...db, "lib/bbb"]])).toEqual({ index: 1, overlap: "lib/mock-db" });
    expect(firstConflict(types, [types, ["lib/x"], types])).toEqual({ index: 2, overlap: "lib/types" });
    expect(firstConflict(db, [])).toBeUndefined();
  });

  it("still keeps sessions apart on every other area, a directory around the shared file and unknown areas", () => {
    expect(firstConflict([...db, "lib/autonomy/dispatcher"], [[...db, "lib/autonomy/dispatcher"]])).toEqual({ index: 0, overlap: "lib/autonomy/dispatcher" });
    expect(firstConflict(db, [["lib"]])).toEqual({ index: 0, overlap: "lib/mock-db / lib" });
    expect(firstConflict(["lib"], [db])).toEqual({ index: 0, overlap: "lib / lib/mock-db" });
    expect(firstConflict(areasFromPaths(["lib/mock-db/helpers.ts"]), [db])).toEqual({ index: 0, overlap: "lib/mock-db/helpers / lib/mock-db" });
    expect(firstConflict(areasFromPaths(["lib/mock-db-cache.ts"]), [areasFromPaths(["lib/mock-db-cache.ts"])])).toEqual({ index: 0, overlap: "lib/mock-db-cache" });
    expect(firstConflict(areasFromPaths(["lib/types/session.ts"]), [areasFromPaths(["lib/types/session.ts"])])).toEqual({ index: 0, overlap: "lib/types/session" });
    expect(firstConflict(["unknown"], [["unknown"]])).toEqual({ index: 0, overlap: "unknown" });
    // Without sharing, the plain overlap still reports the file.
    expect(firstOverlap(db, db)).toBe("lib/mock-db");
  });

  it("starts a batch beside one session that changes lib/mock-db.ts and holds it back beside two", async () => {
    setProjectMaxParallelSessions(PROJECT, 4);
    const first = executingSession({ idle: false });
    patchSession(first.id, { areas: [...db, "lib/aaa"] });
    task("Add a list query to lib/mock-db.ts");
    await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    expect(startAgent).toHaveBeenCalledTimes(1);
    expect(getWaitingBatches(PROJECT)).toHaveLength(0);

    startAgent.mockClear();
    clearQueuedTasks();
    task("Add a count query to lib/mock-db.ts");
    await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    expect(startAgent).not.toHaveBeenCalled();
    expect(getWaitingBatches(PROJECT)[0].reason).toMatch(/lib\/mock-db.*at most 2 at once/);
  });

  it("starts a planned session beside one running session on lib/mock-db.ts, but not beside two", async () => {
    setProjectMaxParallelSessions(PROJECT, 4);
    const first = executingSession({ idle: false });
    patchSession(first.id, { areas: db });
    const planned = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Change lib/mock-db.ts" });
    setSessionPlan(planned.id, "Steps:\n1. Do it");
    patchSession(planned.id, { areas: db });
    expect(startBlocker(getSessionById(planned.id)!)).toBeUndefined();

    const second = executingSession({ idle: false });
    patchSession(second.id, { areas: [...db, "lib/bbb"] });
    expect(startBlocker(getSessionById(planned.id)!)).toMatch(/both change lib\/mock-db \(at most 2 sessions at once\)/);
  });
});

describe("plan proposals while playbooks run", () => {
  it("plans a dispatched batch even when every general background slot is busy", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    enqueueBackgroundJob("playbook:long-1", () => hold, { projectId: "p-x" });
    enqueueBackgroundJob("playbook:long-2", () => hold, { projectId: "p-x" });
    task("Tidy lib/aaa/one.ts");
    const result = await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    expect(result).toMatchObject({ status: "dispatched", plan: "approved" });
    release();
    await waitForBackgroundJobsForTests();
  });
});

describe("documentation areas", () => {
  it("never keep two sessions apart; code they share still does", () => {
    const flows = ["docs/architecture/flows", "docs/security/threat-model"];
    expect(firstOverlap([...flows, "lib/aaa"], [...flows, "lib/bbb"])).toBeUndefined();
    expect(firstOverlap(["docs", "lib/aaa"], ["docs/OWNERS", "lib/aaa"])).toBe("lib/aaa");
    expect(firstOverlap(["docs/architecture/flows"], ["docs/architecture/flows"])).toBeUndefined();
  });

  it("a plan listing the whole tests folder only collides on named test files and code", () => {
    expect(areasFromPaths(["tests/"])).toEqual(["tests"]);
    expect(firstOverlap(["tests", "lib/aaa"], ["tests/project-folders", "lib/bbb"])).toBeUndefined();
    expect(firstOverlap(["tests/project-folders"], ["tests/project-folders"])).toBe("tests/project-folders");
    expect(firstOverlap(["tests", "lib/aaa"], ["lib/aaa/one"])).toBe("lib/aaa / lib/aaa/one");
  });
});

describe("documents whose sessions run one at a time", () => {
  const planned = (files: string[], text = "1. Do it", initialPrompt = "Planned") => {
    const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt });
    setSessionPlan(session.id, `Steps:\n${text}\n\nFiles it will change:\n${files.map((file) => `- ${file}`).join("\n")}`);
    return getSessionById(session.id)!;
  };
  const running = (files: string[]) => {
    const session = executingSession({ idle: false });
    patchSession(session.id, { areas: areasFromPaths(files) });
    return session;
  };

  beforeEach(() => {
    setProjectMaxParallelSessions(PROJECT, 4);
  });

  it.each([["docs/security/builder-instructions.md", "docs/security/builder-instructions.md", "docs/security/builder-instructions.md"]])(
    "a plan changing %s waits for a session changing %s",
    (mine, theirs, named) => {
      const other = running([theirs, "lib/aaa.ts"]);
      expect(startBlocker(planned([mine, "lib/bbb.ts"]))).toBe(`Waiting for ${other.id}: both change ${named}.`);
    }
  );

  it.each([
    ["docs/security/threat-model.md", "docs/security/threat-model.md", "serial:docs/security/threat-model.md"],
    ["docs/decisions/0040-a.md", "docs/decisions/0041-b.md", "serial:docs/decisions"],
    ["docs/decisions/0040-a.md", "docs/decisions/README.md", "serial:docs/decisions"],
    ["docs/decisions/", "docs/decisions/0041-b.md", "serial:docs/decisions"]
  ])("a plan changing %s runs beside two sessions changing %s and waits when three do (docs/decisions/0050)", (mine, theirs, named) => {
    running([theirs, "lib/aaa.ts"]);
    running([theirs, "lib/ccc.ts"]);
    expect(startBlocker(planned([mine, "lib/bbb.ts"]))).toBeUndefined();
    const third = running([theirs, "lib/ddd.ts"]);
    expect(startBlocker(planned([mine, "lib/bbb.ts"]))).toBe(`Waiting for ${third.id}: both change ${named} (at most 3 sessions at once).`);
  });

  it.each([
    ["docs/security/builder-instructions.md", "docs/quality/builder-instructions.md"],
    ["docs/architecture/flows.md", "docs/architecture/flows.md"],
    ["docs/security/change-log.md", "docs/security/change-log.md"]
  ])("a plan changing %s runs beside a session changing %s", (mine, theirs) => {
    running([theirs, "lib/aaa.ts"]);
    expect(startBlocker(planned([mine, "lib/bbb.ts"]))).toBeUndefined();
  });

  it("lets three sessions change the threat model or the decision records, and makes a fourth wait", () => {
    const threat = areasFromPaths(["docs/security/threat-model.md"]);
    const record = areasFromPaths(["docs/decisions/0099-example.md", "docs/decisions/README.md"]);
    expect(threat).toContain("serial:docs/security/threat-model.md");
    expect(record).toContain("serial:docs/decisions");
    expect(firstConflict([...threat, "lib/aaa"], [[...threat, "lib/bbb"], [...threat, "lib/ccc"]])).toBeUndefined();
    expect(firstConflict(threat, [threat, ["lib/x"], threat, threat])).toEqual({ index: 3, overlap: "serial:docs/security/threat-model.md" });
    expect(firstConflict([...record, ...threat], [record, record])).toBeUndefined();
    expect(firstConflict(record, [record, record, [...record, "lib/bbb"]])).toEqual({ index: 2, overlap: "serial:docs/decisions" });
  });

  it("still runs one session at a time per builder-instructions file", () => {
    const rules = areasFromPaths(["docs/security/builder-instructions.md"]);
    expect(firstConflict(rules, [rules])).toEqual({ index: 0, overlap: "docs/security/builder-instructions.md" });
  });

  it("does not queue on a mention in the brief or the plan text", () => {
    const text = "Read docs/security/threat-model.md, docs/decisions/README.md and docs/security/builder-instructions.md";
    expect(predictAreas(text).filter((area) => area.startsWith("serial:"))).toEqual([]);
    running(["docs/security/threat-model.md", "docs/decisions/README.md", "docs/security/builder-instructions.md"]);
    expect(startBlocker(planned(["lib/bbb.ts"], `1. ${text}`, text))).toBeUndefined();
  });

  it("shows no serial entry for running sessions", () => {
    const session = running(["docs/security/threat-model.md", "lib/aaa.ts"]);
    expect(getSessionById(session.id)!.areas).toContain("serial:docs/security/threat-model.md");
    const shown = buildParallelSummary(PROJECT).running.find((entry) => entry.id === session.id);
    expect(shown?.areas).toEqual(["docs/security/threat-model", "lib/aaa"]);
  });
});

describe("areas from the files a plan changes", () => {
  it("counts only changed paths, not files the plan reads or mentions", () => {
    expect(areasFromPaths(["AGENTS.md", "tests/agents-instructions.test.ts", "IMPLEMENTATION_PLAN.md"])).toEqual([
      "shared:AGENTS.md",
      "shared:IMPLEMENTATION_PLAN.md",
      "tests/agents-instructions"
    ]);
    expect(areasFromPaths(["lib/dispatch/areas.ts", "app/(workspace)/projects/[projectId]/page.tsx", "package.json", "./lib/claude/"])).toEqual([
      "app/(workspace)/projects",
      "lib/claude",
      "lib/dispatch/areas",
      "package.json"
    ]);
  });

  it("keeps two sessions that change different files of one directory apart only through a shared file or the whole directory", () => {
    const first = areasFromPaths(["lib/autonomy/dispatcher.ts", "lib/mock-db.ts"]);
    expect(firstOverlap(first, areasFromPaths(["lib/autonomy/recovery.ts", "lib/logging/logger.ts"]))).toBeUndefined();
    expect(firstOverlap(first, areasFromPaths(["lib/autonomy/dispatcher.ts"]))).toBe("lib/autonomy/dispatcher");
    expect(firstOverlap(first, areasFromPaths(["lib/mock-db.ts"]))).toBe("lib/mock-db");
    expect(firstOverlap(first, areasFromPaths(["lib/autonomy/"]))).toBe("lib/autonomy/dispatcher / lib/autonomy");
    // A task that only names a keyword still covers the whole directory until it is planned.
    expect(firstOverlap(first, predictAreas("Make the dispatcher retry"))).toBe("lib/autonomy/dispatcher / lib/autonomy");
  });

  it("reads the list back from a formatted plan and lets an instructions-only plan run beside one changing lib/mock-db", () => {
    const planText = "Summary: Add a rule\n\nSteps:\n1. Tell agents to reuse helpers in lib/mock-db.ts; leave docs/security alone\n\nFiles it will change:\n- AGENTS.md\n- tests/agents-instructions.test.ts\n\nNew repositories: none";
    const changed = changedPathsFromPlanText(planText);
    expect(changed).toEqual(["AGENTS.md", "tests/agents-instructions.test.ts"]);
    expect(areasOverlap(areasFromPaths(changed), ["lib/mock-db", "lib/workflows"])).toBe(false);
    // Reading the text instead would have counted lib/mock-db and docs/security.
    expect(predictAreas(planText)).toEqual(expect.arrayContaining(["lib/mock-db", "docs/security"]));
    expect(changedPathsFromPlanText("Steps:\n1. x")).toEqual([]);
  });
});

describe("slots held only by working agents", () => {
  beforeEach(() => {
    clearBusyProject();
    clearQueuedTasks();
  });

  it("does not count a session whose agent finished its turn (waiting for review or a decision)", () => {
    setProjectMaxParallelSessions(PROJECT, 2);
    executingSession({ idle: false });
    const finished = executingSession({ idle: true });
    expect(sessionCapacity(PROJECT)).toMatchObject({ projectRunning: 1, available: 1 });
    // Its changes are not merged yet, so its areas still keep overlapping work waiting.
    patchSession(finished.id, { areas: ["lib/aaa"] });
    const waiting = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Change lib/aaa/x.ts" });
    patchSession(waiting.id, { areas: ["lib/aaa"] });
    expect(startBlocker(getSessionById(waiting.id)!)).toContain(`Waiting for ${finished.id}: both change lib/aaa`);
  });

  it("closes a planned session whose planning was interrupted, and puts its tasks back without a hold", () => {
    const queued = task("Tidy lib/aaa/one.ts");
    const orphan = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Tidy lib/aaa/one.ts" });
    setSessionPlan(orphan.id, "Steps:\n1. Tidy");
    patchSession(orphan.id, { type: "improvement", dispatchedTaskIds: [queued.id] });
    patchImprovementTask(queued.id, { status: "testing", dispatchSessionId: orphan.id });
    const later = new Date(Date.now() + 11 * 60_000);
    expect(releaseInterruptedPlans(PROJECT, new Date())).toEqual([]);
    expect(releaseInterruptedPlans(PROJECT, later)).toEqual([orphan.id]);
    expect(getSessionById(orphan.id)?.status).toBe("failed");
    const back = getImprovementTask(queued.id)!;
    expect(back.status).toBe("queued");
    expect(back.dispatchSessionId).toBeUndefined();
    expect(back.holdUntil).toBeUndefined();
  });

  it("leaves planned sessions alone that have a plan decision or are waiting to start", () => {
    const withDecision = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "A" });
    setSessionPlan(withDecision.id, "Steps:\n1. A");
    patchSession(withDecision.id, { type: "improvement", dispatchedTaskIds: ["it-x1"] });
    requestDecision({ projectId: PROJECT, dedupeKey: `plan:${withDecision.id}`, title: "Approve a plan", question: "?", context: "", options: [{ id: "approve", label: "Approve", description: "" }], ruleId: "plan_approval", link: "/", action: { type: "approve_plan", sessionId: withDecision.id } });
    const waitingToStart = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "B" });
    setSessionPlan(waitingToStart.id, "Steps:\n1. B");
    patchSession(waitingToStart.id, { type: "improvement", dispatchedTaskIds: ["it-x2"], autoStart: true });
    expect(releaseInterruptedPlans(PROJECT, new Date(Date.now() + 60 * 60_000))).toEqual([]);
  });
});

describe("plans waiting for a person", () => {
  beforeEach(() => {
    clearBusyProject();
    clearQueuedTasks();
    setProjectMaxParallelSessions(PROJECT, 2);
    setGlobalCap(5);
  });

  const waitingPlan = (n: number) => {
    const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: `Plan ${n}` });
    setSessionPlan(session.id, `Steps:\n1. ${n}`);
    patchSession(session.id, { type: "improvement", dispatchedTaskIds: [`it-w${n}`] });
    requestDecision({ projectId: PROJECT, dedupeKey: `plan:${session.id}`, title: "Approve a plan", question: "?", context: "", options: [{ id: "approve", label: "Approve", description: "" }], ruleId: "plan_approval", link: "/", action: { type: "approve_plan", sessionId: session.id } });
    return session;
  };

  it("do not hold the slots other work needs", () => {
    const before = planningSlots(PROJECT);
    waitingPlan(1);
    waitingPlan(2);
    expect(planningSlots(PROJECT)).toBe(before);
    // A planned session without a decision (waiting for a slot or an area) still counts.
    const planned = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "C" });
    patchSession(planned.id, { type: "improvement", dispatchedTaskIds: ["it-c"] });
    expect(planningSlots(PROJECT)).toBe(before - 1);
  });

  it("stop new planning once two per slot are waiting", () => {
    for (let n = 1; n <= 3; n += 1) waitingPlan(n);
    expect(planningSlots(PROJECT)).toBeGreaterThan(0);
    waitingPlan(4);
    expect(planningSlots(PROJECT)).toBe(0);
  });
});

describe("plans waiting for another session's area", () => {
  beforeEach(() => {
    clearBusyProject();
    clearQueuedTasks();
    setProjectMaxParallelSessions(PROJECT, 2);
    setGlobalCap(5);
  });

  const plannedIn = (areas: string[], n: number) => {
    const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: `Planned ${n}` });
    patchSession(session.id, { type: "improvement", dispatchedTaskIds: [`it-a${n}`], areas });
    return session;
  };

  it("do not hold the slots other work needs, but their areas stay taken", () => {
    const busy = executingSession();
    patchSession(busy.id, { areas: ["lib/claude"] });
    const before = planningSlots(PROJECT);
    const waiting = plannedIn(["lib/claude", "tests/session-plan"], 1);
    expect(plansWaitingForArea(PROJECT).map((session) => session.id)).toEqual([waiting.id]);
    expect(planningSlots(PROJECT)).toBe(before);
    expect(inFlightSessions(PROJECT).map((session) => session.id)).not.toContain(waiting.id);
    // New batches still avoid what the waiting plan will change.
    expect(sessionsHoldingAreas(PROJECT).map((session) => session.id)).toContain(waiting.id);
    // A planned session that can start still counts.
    plannedIn(["lib/other"], 2);
    expect(planningSlots(PROJECT)).toBe(before - 1);
  });

  it("let a few batches use their areas meanwhile, never a running session's, and then hold them again", async () => {
    setProjectMaxParallelSessions(PROJECT, 4);
    const busy = executingSession({ idle: false });
    patchSession(busy.id, { areas: ["lib/aaa"] });
    const waiting = plannedIn(["lib/aaa", "lib/b1", "lib/b2", "lib/b3"], 1);
    expect(plansWaitingForArea(PROJECT).map((session) => session.id)).toEqual([waiting.id]);
    task("Tidy lib/b1/one.ts");
    task("Tidy lib/b2/two.ts");
    task("Tidy lib/b3/three.ts");
    task("Tidy lib/aaa/four.ts");
    await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    expect(startAgent).toHaveBeenCalledTimes(BACKFILLS_PER_WAITING_PLAN);
    const reasons = getWaitingBatches(PROJECT).map((entry) => entry.reason);
    // The third batch in the plan's areas waits for the plan, and work on the running session's area waits for it.
    expect(reasons.some((reason) => reason.includes(`"${waiting.id}"`) && reason.includes("lib/b3"))).toBe(true);
    expect(reasons.some((reason) => reason.includes(`"${busy.id}"`) && reason.includes("lib/aaa"))).toBe(true);

    // The plan now waits for the running session and the batches that used its areas, and its areas hold again.
    // The stand-in startAgent does not move them on; the real start does.
    for (const session of listSessionsForProject(PROJECT).filter((candidate) => candidate.id !== waiting.id && candidate.status === "approved" && candidate.dispatchedTaskIds?.length)) {
      transitionSession(session.id, "executing");
    }
    transitionSession(busy.id, "completed");
    expect(startBlocker(getSessionById(waiting.id)!)).toMatch(/both change lib\/b[12]/);
    startAgent.mockClear();
    clearQueuedTasks();
    task("Tidy lib/b3/five.ts");
    await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    expect(startAgent).not.toHaveBeenCalled();
  });

  it("still keep their areas from new batches when they can start, only a slot is missing", async () => {
    setProjectMaxParallelSessions(PROJECT, 4);
    const ready = plannedIn(["lib/ccc"], 1);
    expect(plansWaitingForArea(PROJECT)).toEqual([]);
    task("Tidy lib/ccc/one.ts");
    await dispatchProject(PROJECT, { planRunner: plan(), startAgent });
    expect(startAgent).not.toHaveBeenCalled();
    expect(getWaitingBatches(PROJECT)[0].reason).toContain(`"${ready.id}"`);
  });

  it("stop new planning once two per slot are waiting", () => {
    const busy = executingSession();
    patchSession(busy.id, { areas: ["lib/claude"] });
    for (let n = 1; n <= 3; n += 1) plannedIn(["lib/claude"], n);
    expect(planningSlots(PROJECT)).toBeGreaterThan(0);
    plannedIn(["lib/claude"], 4);
    expect(planningSlots(PROJECT)).toBe(0);
  });
});
