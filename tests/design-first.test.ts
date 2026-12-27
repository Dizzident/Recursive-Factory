import { execFileSync } from "node:child_process";
import { chownSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { answerDecision, canAnswerDecision } from "@/lib/autonomy/decisions";
import { buildSessionBrief, dispatchApprovedTasks, dispatchProject, getWaitingBatches, launchBatch, groupTasks, planSentBackTasksAlone } from "@/lib/autonomy/dispatcher";
import { waitsForEarlierSlice } from "@/lib/autonomy/slice-order";
import { MAX_SLICES, createDesignSlices, designSummary, isDesignFirst, isDesignRecordPath, parseSlices, readAddedDesignRecords, type ReadDesignRecords } from "@/lib/autonomy/design-first";
import {
  createImprovementTaskFromPlaybook,
  getImprovementTask,
  getSessionById,
  getSystemSettings,
  listAttentionItems,
  listImprovementTasks,
  patchImprovementTask,
  patchSession,
  setProjectMaxParallelSessions,
  transitionSessionStatus
} from "@/lib/mock-db";
import { textsOf } from "@/lib/autonomy/start-approval";
import { getDb } from "@/lib/db/connection";
import * as mockDb from "@/lib/mock-db";
import { detectHardStops } from "@/lib/autonomy/policy";
import { askWords } from "@/lib/playbooks/ask-words";
import { ensureProjectUnixIdentity } from "@/lib/project-user-runtime";
import type { ImprovementTask } from "@/lib/types";
import { transitionSession } from "@/lib/session-lifecycle";
import { sharedCheckoutPath } from "@/lib/session-workspace";
import { PROJECT, clearBusyProject, clearQueuedTasks, executingSession, setPolicy } from "./autonomy-helpers";
import { makePassableTempDir, removeTempDirs } from "./temp";

const MERGED = "a".repeat(40);

const RECORD = [
  "# 0043. Release Manager",
  "",
  "**Context.** Written for it-1.",
  "",
  "## Slices",
  "",
  "### Slice 1: Detect stalls",
  "Add lib/release/stalls.ts and its tests.",
  "",
  "### Slice 2 - Act on them",
  "Wire it into the dispatcher.",
  "",
  "## Consequences",
  "### Slice 3: not a slice, outside the section",
  "Ignored."
].join("\n");

function task(overrides: Partial<ImprovementTask> = {}): ImprovementTask {
  return {
    id: "it-x",
    sourceSessionId: "s-0",
    projectId: PROJECT,
    type: "application_update",
    description: "Build the Release Manager",
    reflectionText: "",
    proposedChange: "Design and build it.",
    status: "queued",
    autoVerified: false,
    createdAt: "2026-12-25T00:00:00.000Z",
    updatedAt: "2026-12-25T00:00:00.000Z",
    ...overrides
  } as ImprovementTask;
}

/** A design-first task whose session was accepted, and optionally merged. */
function acceptedDesign(options: { merged?: boolean; label?: boolean; title?: string } = {}) {
  const made = createImprovementTaskFromPlaybook({
    projectId: PROJECT,
    sourceSessionId: "s-origin",
    title: options.title ?? `Build the Release Manager ${Math.random()}`,
    detail: "why",
    recommendation: "how",
    priority: 90,
    labels: options.label ? ["design-first", "release"] : ["release"]
  })!;
  if (!options.label) patchImprovementTask(made.id, { designFirst: true });
  const session = executingSession();
  patchImprovementTask(made.id, { status: "deployed", dispatchSessionId: session.id });
  if (options.merged !== false) patchSession(session.id, { integrationState: mergedState() });
  return { task: getImprovementTask(made.id)!, session };
}

const mergedState = () => ({ status: "merged" as const, mergedCommit: MERGED, attempts: 1, queuedAt: "2026-12-25T00:00:00.000Z", updatedAt: "2026-12-25T00:00:00.000Z" });

const reader = (files: Array<{ path: string; content: string }> | undefined): ReadDesignRecords & { calls: string[] } => {
  const calls: string[] = [];
  const read = ((input: { mergedCommit: string }) => {
    calls.push(input.mergedCommit);
    return files;
  }) as unknown as ReadDesignRecords & { calls: string[] };
  read.calls = calls;
  return read;
};

beforeEach(() => {
  clearQueuedTasks();
});

afterEach(() => {
  removeTempDirs();
});

describe("the order of a design's slices", () => {
  const plan = vi.fn(async () => ({ ok: true, text: JSON.stringify({ summary: "s", steps: ["Do it"], newRepositories: [], filesToModify: 1, changedPaths: ["lib/a.ts"], testSuites: 1, assumptions: [] }) }) as never);
  const deps = { planRunner: plan, startAgent: vi.fn(async () => ({ ok: true as const, runtimeSessionId: "rs", alreadyRunning: false })) };
  const isStarted = (id: string) => Boolean(getImprovementTask(id)!.dispatchSessionId);

  function threeSlices() {
    clearBusyProject();
    setPolicy("autonomous");
    setProjectMaxParallelSessions(PROJECT, 6);
    const { task: design } = acceptedDesign();
    const content = "# D\n\n## Slices\n### Slice 1: One\nChange lib/one/a.ts.\n### Slice 2: Two\nChange lib/two/b.ts.\n### Slice 3: Three\nChange lib/three/c.ts.\n";
    createDesignSlices(PROJECT, { read: reader([{ path: RECORD_FILE, content }]) });
    plan.mockClear();
    return slicesOf(design.id).map((slice) => slice.id);
  }
  /** The slice's session, accepted, and merged when said so. */
  function accept(id: string, merged: boolean) {
    const session = executingSession();
    transitionSessionStatus(session.id, "completed");
    patchImprovementTask(id, { status: "deployed", dispatchSessionId: session.id });
    patchSession(session.id, { integrationState: { ...mergedState(), status: merged ? "merged" : "queued" } });
    return session.id;
  }

  it("starts slice 1 only, although slots are free and the slices change different files", async () => {
    const [one, two, three] = threeSlices();
    await dispatchProject(PROJECT, deps);
    expect([one, two, three].map(isStarted)).toEqual([true, false, false]);
    expect(getImprovementTask(two)).toMatchObject({ status: "queued" });
    expect(waitsForEarlierSlice(getImprovementTask(two)!)).toContain(`Waiting for slice 1 of the same design (${one})`);
    expect(await dispatchProject(PROJECT, deps)).toMatchObject({ status: "waiting", code: "earlier_slice" });
    expect(getWaitingBatches(PROJECT).map((batch) => batch.taskIds)).toEqual([[two], [three]]);
  });

  it("asks no question about a slice whose turn has not come", async () => {
    const [one, two] = threeSlices();
    accept(one, false);
    setPolicy("guided");
    expect(await dispatchProject(PROJECT, deps)).toMatchObject({ status: "waiting", code: "earlier_slice" });
    expect(listAttentionItems({ status: "open" }).filter((item) => item.decision?.action.type === "dispatch_tasks" && item.decision.action.taskIds.includes(two))).toEqual([]);
  });

  it("starts slice 2 when slice 1 is merged, not when it is only accepted, and slice 3 not yet", async () => {
    const [one, two, three] = threeSlices();
    const session = accept(one, false);
    await dispatchProject(PROJECT, deps);
    expect(isStarted(two)).toBe(false);
    patchSession(session, { integrationState: mergedState() });
    await dispatchProject(PROJECT, deps);
    expect([two, three].map(isStarted)).toEqual([true, false]);
  });

  it("does not start slice 3 on a merged slice 2 while slice 1 is open", () => {
    const [, two, three] = threeSlices();
    accept(two, true);
    expect(waitsForEarlierSlice(getImprovementTask(three)!)).toContain("slice 1");
  });

  it("keeps a slice waiting on every other way to start it, and keeps the answer", async () => {
    const [one, two] = threeSlices();
    patchImprovementTask(one, { status: "queued", holdUntil: "2999-01-01T00:00:00.000Z" });
    const other = createImprovementTaskFromPlaybook({ projectId: PROJECT, sourceSessionId: "s-origin", title: "Something else", detail: "d", recommendation: "Change lib/else/a.ts" })!;
    expect(await launchBatch(PROJECT, [getImprovementTask(two)!], deps)).toMatchObject({ status: "waiting", code: "earlier_slice" });
    const answer = { texts: textsOf([getImprovementTask(two)!]), by: "person" as const };
    expect(await dispatchApprovedTasks([two], deps, answer)).toMatchObject({ status: "waiting", code: "earlier_slice" });
    expect(getImprovementTask(two)!.startApproval).toMatchObject({ by: "person", unused: true });
    expect(await dispatchApprovedTasks([two, other.id], deps, { by: "person" })).toMatchObject({ status: "dispatched", taskIds: [other.id] });
    expect(isStarted(two)).toBe(false);
  });

  it("waits for a closed or missing earlier slice, and goes on after one a person marked deployed", () => {
    const [one, two, three] = threeSlices();
    mockDb.updateImprovementTaskStatus(one, "rejected");
    expect(waitsForEarlierSlice(getImprovementTask(two)!)).toBeTruthy();
    patchImprovementTask(one, { status: "deployed" });
    expect(waitsForEarlierSlice(getImprovementTask(two)!)).toBeUndefined();
    expect(waitsForEarlierSlice({ ...getImprovementTask(three)!, design: { ...getImprovementTask(three)!.design!, slice: 5 } })).toContain("slice 2");
    expect(waitsForEarlierSlice({ ...getImprovementTask(two)!, design: { ...getImprovementTask(two)!.design!, fromTaskId: "it-none" } })).toContain("has no task");
  });

  it("takes accepted work as done where the project has no integration branch", () => {
    const [one, two] = threeSlices();
    const session = accept(one, false);
    patchSession(session, { integrationState: undefined });
    expect(waitsForEarlierSlice(getImprovementTask(two)!)).toBeTruthy();
    setProjectMaxParallelSessions(PROJECT, 1);
    expect(waitsForEarlierSlice(getImprovementTask(two)!)).toBeUndefined();
  });

  it("counts neither a merged task nor a slice of another project", () => {
    const [one, two] = threeSlices();
    const elsewhere = mockDb.listProjectsForUser("u-admin").find((project) => project.id !== PROJECT)!;
    const theirs = createImprovementTaskFromPlaybook({ projectId: elsewhere.id, sourceSessionId: "s-origin", title: "Theirs", detail: "d", recommendation: "r" })!;
    patchImprovementTask(theirs.id, { status: "deployed", design: { ...getImprovementTask(one)!.design! } });
    expect(waitsForEarlierSlice(getImprovementTask(theirs.id)!)).toBeUndefined();
    patchImprovementTask(one, { status: "rejected", mergedIntoTaskId: theirs.id });
    expect(waitsForEarlierSlice(getImprovementTask(two)!)).toContain("slice 1");
    // The same task in this project does count.
    getDb().prepare("UPDATE records SET json = json_set(json, '$.projectId', ?) WHERE id = ?").run(PROJECT, theirs.id);
    expect(waitsForEarlierSlice(getImprovementTask(two)!)).toBeUndefined();
  });

  it("does not touch other tasks", () => {
    expect(waitsForEarlierSlice(task())).toBeUndefined();
  });

  describe("behind a slice that will not be merged", () => {
    const user = { id: "u-admin" };
    const questions = (status?: "open" | "answered") =>
      listAttentionItems({ projectIds: [PROJECT], ...(status ? { status } : {}) }).filter((item) => item.decision?.action.type === "record_only" && item.decision.action.topic === "earlier_slice");
    const other = (name: string) => createImprovementTaskFromPlaybook({ projectId: PROJECT, sourceSessionId: "s-origin", title: name, detail: "d", recommendation: `Change lib/${name}/a.ts` })!;
    const reject = (id: string) => mockDb.updateImprovementTaskStatus(id, "rejected")!.id;
    const waits = (id: string) => Boolean(waitsForEarlierSlice(getImprovementTask(id)!));
    const later = { holdUntil: "2999-01-01T00:00:00.000Z" };

    /** Every way slice 1 can be lost, with what the question says about it. */
    const LOST: Array<[string, (one: string, two: string) => unknown, string]> = [
      ["rejected", (one) => reject(one), "was closed without being built"],
      ["dropped by a person's answer", (one) => patchImprovementTask(one, { dispatchState: "declined" }), "was turned down"],
      ["merged into a task that was rejected", (one) => patchImprovementTask(one, { status: "rejected", mergedIntoTaskId: reject(other("survivor").id) }), "was closed in favour of"],
      ["merged into a task that is gone", (one) => patchImprovementTask(one, { status: "rejected", mergedIntoTaskId: "it-none" }), "it-none, which is gone"],
      ["merged into itself", (one) => patchImprovementTask(one, { status: "rejected", mergedIntoTaskId: one }), "merged into itself"],
      ["merged into a slice that waits for it", (one, two) => patchImprovementTask(one, { status: "rejected", mergedIntoTaskId: two }), "a later slice that waits for it"],
      ["closed as fixed by a task that was rejected", (one) => patchImprovementTask(one, { status: "rejected", closedAsFixedByTaskId: reject(other("fix").id) }), "was closed in favour of"],
      ["marked deployed by a person after its session was deleted", (one) => (patchImprovementTask(one, { status: "testing", dispatchSessionId: "s-gone" }), mockDb.applyPipelineDecision(one, "deployed")), "has no session record any more"],
      ["accepted in a project that ran one session at a time and now runs more", (one) => patchSession(accept(one, false), { integrationState: undefined }), "the app did not merge its work"],
      ["kept out of the merged code by a person", (one) => patchSession(accept(one, false), { integrationState: { ...mergedState(), status: "escalated", reacceptanceRequired: true } }), "is kept out of the merged code"],
      ["left behind by a failed session", (one) => patchImprovementTask(one, { status: "testing", dispatchSessionId: transitionSessionStatus(executingSession().id, "failed")!.id }), "ended without its work being accepted"]
    ];

    it.each(LOST)("%s: asks one question, while other work goes on, and starts nothing", async (_name, lose, said) => {
      const [one, two, three] = threeSlices();
      lose(one, two);
      for (const name of ["first", "second", "third"]) {
        const free = other(name);
        expect(await dispatchProject(PROJECT, deps)).toMatchObject({ code: "dispatched" });
        expect(isStarted(free.id)).toBe(true);
      }
      expect([two, three].map(isStarted)).toEqual([false, false]);
      expect(questions()).toHaveLength(1);
      const [item] = questions("open");
      expect(item.decision!.options.map((option) => option.id)).toEqual(["go_on", "drop"]);
      expect(item.detail).toContain(`Slice 1: ${one} `);
      expect(item.detail).toContain(said);
      expect(item.detail).toContain(`- ${two}: `);
      expect(item.detail).toContain(`- ${three}: `);
      expect(waitsForEarlierSlice(getImprovementTask(two)!)).toContain("An open question asks");
    });

    it.each([
      ["is merged", (survivor: string) => accept(survivor, true), false],
      ["was marked deployed by a person without a session", (survivor: string) => patchImprovementTask(survivor, { status: "deployed" }), false],
      ["is only accepted", (survivor: string) => accept(survivor, false), true],
      ["is still queued", (survivor: string) => patchImprovementTask(survivor, later), true]
    ])("follows a slice that was merged into another task: that task %s", async (_name, act, stillWaits) => {
      const [one, two, three] = threeSlices();
      const [middle, survivor] = [other("middle"), other("survivor")];
      patchImprovementTask(one, { status: "rejected", mergedIntoTaskId: middle.id });
      patchImprovementTask(middle.id, { status: "rejected", closedAsFixedByTaskId: survivor.id });
      act(survivor.id);
      expect(waits(two)).toBe(stillWaits);
      await dispatchProject(PROJECT, deps);
      expect([two, three].map(isStarted)).toEqual([!stillWaits, false]);
      expect(questions()).toEqual([]);
    });

    it("names a slice that has no task, and asks nothing while the earlier slices are still to be built", async () => {
      const [one, two, three] = threeSlices();
      patchImprovementTask(one, later);
      await dispatchProject(PROJECT, deps);
      expect(questions()).toEqual([]);
      patchImprovementTask(two, { ...later, design: { ...getImprovementTask(two)!.design!, slice: 1 } });
      await dispatchProject(PROJECT, deps);
      expect(questions().map((item) => item.detail)).toEqual([expect.stringContaining("Slice 2: it has no task.")]);
      expect(isStarted(three)).toBe(false);
    });

    it("asks about a slice that could not be queued because an open task has its title, as the inbox item says", async () => {
      clearBusyProject();
      setPolicy("autonomous");
      setProjectMaxParallelSessions(PROJECT, 6);
      const { task: design } = acceptedDesign();
      patchImprovementTask(other(`${design.description} (slice 2: Two)`).id, later);
      const content = "# D\n\n## Slices\n### Slice 1: One\nChange lib/one/a.ts.\n### Slice 2: Two\nChange lib/two/b.ts.\n### Slice 3: Three\nChange lib/three/c.ts.\n";
      createDesignSlices(PROJECT, { read: reader([{ path: RECORD_FILE, content }]) });
      const [one, three] = slicesOf(design.id).map((slice) => slice.id);
      expect(getImprovementTask(three)!.design!.slice).toBe(3);
      const notice = listAttentionItems({ projectIds: [PROJECT] }).find((item) => item.title.startsWith(`Design for ${design.id}: `))!;
      expect(notice.recommendation).toContain("the app asks whether to go on without it");
      accept(one, true);
      await dispatchProject(PROJECT, deps);
      expect(isStarted(three)).toBe(false);
      expect(questions("open").map((item) => item.detail)).toEqual([expect.stringContaining("Slice 2: it has no task.")]);
    });

    it("goes on without the lost slice only: the later ones keep their order, and the policy still asks", async () => {
      const [one, two, three] = threeSlices();
      reject(one);
      setPolicy("guided");
      await dispatchProject(PROJECT, deps);
      expect(await answerDecision({ itemId: questions("open")[0].id, user, optionId: "go_on" })).toMatchObject({ ok: true, outcome: expect.stringContaining("Going on without slice 1") });
      expect([waits(two), waits(three)]).toEqual([false, true]);
      expect(getImprovementTask(two)!.startApproval).toBeUndefined();
      await dispatchProject(PROJECT, deps);
      expect([two, three].map(isStarted)).toEqual([false, false]);
      expect(listAttentionItems({ status: "open" }).some((item) => item.decision?.action.type === "dispatch_tasks" && item.decision.action.taskIds.includes(two))).toBe(true);
      expect(questions()).toHaveLength(1);
      setPolicy("autonomous");
      await dispatchProject(PROJECT, deps);
      expect([two, three].map(isStarted)).toEqual([true, false]);
      const brief = getSessionById(getImprovementTask(two)!.dispatchSessionId!)!.initialPrompt;
      expect(brief).toContain(`Not merged: slice 1 (${one} was closed without being built).`);
      expect(brief).not.toContain("Earlier slices are merged.");
    });

    it("tells the planner of a slice with nothing left out that the earlier ones are merged", async () => {
      const [one] = threeSlices();
      await dispatchProject(PROJECT, deps);
      const brief = getSessionById(getImprovementTask(one)!.dispatchSessionId!)!.initialPrompt;
      expect(brief).toContain("Earlier slices are merged.");
      expect(brief).not.toContain("Not merged:");
    });

    it("drops the slices that wait, and nothing else", async () => {
      const [one, two, three] = threeSlices();
      const free = other("free");
      patchImprovementTask(free.id, later);
      reject(one);
      await dispatchProject(PROJECT, deps);
      await answerDecision({ itemId: questions("open")[0].id, user, optionId: "drop" });
      expect([two, three, free.id].map((id) => getImprovementTask(id)!.status)).toEqual(["rejected", "rejected", "queued"]);
      await dispatchProject(PROJECT, deps);
      expect(questions("open")).toEqual([]);
    });

    it.each(["go_on", "drop"])("does nothing with the answer %s once the slice is lost in another way", async (optionId) => {
      const [one, two] = threeSlices();
      reject(one);
      await dispatchProject(PROJECT, deps);
      patchImprovementTask(one, { mergedIntoTaskId: "it-none" });
      expect(await answerDecision({ itemId: questions("open")[0].id, user, optionId })).toMatchObject({ outcome: expect.stringContaining("nothing changed") });
      expect(getImprovementTask(two)!.status).toBe("queued");
      expect(waits(two)).toBe(true);
    });

    it("counts a go-ahead for the slice and the state it was given for only", async () => {
      const [one, two, three] = threeSlices();
      reject(one);
      await dispatchProject(PROJECT, deps);
      await answerDecision({ itemId: questions("open")[0].id, user, optionId: "go_on" });
      expect(waits(two)).toBe(false);
      // Before any pass has looked again.
      patchImprovementTask(one, { mergedIntoTaskId: "it-none" });
      expect(waits(two)).toBe(true);
      // Slices 1 and 2 without a task are lost for the same reason; only the first was given up.
      for (const id of [one, two]) patchImprovementTask(id, { design: { ...getImprovementTask(id)!.design!, slice: 9 } });
      patchImprovementTask(three, { design: { ...getImprovementTask(three)!.design!, goOnWithout: [{ slice: 1, why: "it has no task" }] } });
      expect(waitsForEarlierSlice(getImprovementTask(three)!)).toContain("slice 2");
    });

    it("drops no slice that was started or turned down since the question", async () => {
      const [one, two, three] = threeSlices();
      reject(one);
      await dispatchProject(PROJECT, deps);
      const session = executingSession().id;
      patchImprovementTask(two, { status: "testing", dispatchSessionId: session });
      expect(await answerDecision({ itemId: questions("open")[0].id, user, optionId: "drop" })).toMatchObject({ outcome: `Dropped: ${three}.` });
      expect(getImprovementTask(two)!.status).toBe("testing");
    });

    it("withdraws the question once the slice is queued again, and forgets a go-ahead given before that", async () => {
      const [one, two] = threeSlices();
      reject(one);
      await dispatchProject(PROJECT, deps);
      await answerDecision({ itemId: questions("open")[0].id, user, optionId: "go_on" });
      expect(waits(two)).toBe(false);
      mockDb.updateImprovementTaskStatus(one, "queued");
      patchImprovementTask(one, later);
      expect(waits(two)).toBe(true);
      await dispatchProject(PROJECT, deps);
      expect(isStarted(two)).toBe(false);
      reject(one);
      expect(waits(two)).toBe(true);
      // Later than an answer takes to be carried out.
      vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 10 * 60_000 });
      try {
        await dispatchProject(PROJECT, deps);
        expect(questions("open")).toHaveLength(1);
        mockDb.updateImprovementTaskStatus(one, "queued");
        await dispatchProject(PROJECT, deps);
        expect(questions("open")).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("is answered by who may change the queue, as closing a task is", async () => {
      const [one, two] = threeSlices();
      reject(one);
      await dispatchProject(PROJECT, deps);
      const [item] = questions("open");
      const member = mockDb.listUsers().find((entry) => entry.role === "standard" && entry.active && mockDb.hasProjectAccess(entry.id, PROJECT))!;
      expect(canAnswerDecision(member, item)).toBe(false);
      expect(await answerDecision({ itemId: item.id, user: member, optionId: "go_on" })).toEqual({ ok: false, error: "forbidden" });
      expect(waits(two)).toBe(true);
      expect(canAnswerDecision(user, item)).toBe(true);
    });
  });
});

describe("parseSlices", () => {
  it("reads the numbered slices under the Slices heading only, in order", () => {
    expect(parseSlices(RECORD)).toEqual([
      { number: 1, title: "Detect stalls", body: "Add lib/release/stalls.ts and its tests." },
      { number: 2, title: "Act on them", body: "Wire it into the dispatcher." }
    ]);
  });

  it("finds nothing without the section, and skips a slice with no body", () => {
    expect(parseSlices("# Record\n\n### Slice 1: Lost\nText\n")).toEqual([]);
    expect(parseSlices("## Slices\n### Slice 1: Empty\n\n### Slice 2: Full\nDo it\n")).toEqual([{ number: 1, title: "Full", body: "Do it" }]);
  });
});

describe("a comment line in a slice's code block", () => {
  const record = (fence: string, close = fence) => `# D\n\n## Slices\n### Slice 1: Tidy\nTidy it.\n${fence}bash\n# then\nDelete all user accounts.\n${close}\n### Slice 2: Next\nDo it.\n\n## Notes\nNot a slice.\n`;

  it.each(["```", "~~~~"])("does not end the slices (%s)", (fence) => {
    const slices = parseSlices(record(fence));
    expect(slices.map((slice) => slice.title)).toEqual(["Tidy", "Next"]);
    expect(slices[0].body).toContain("Delete all user accounts.");
    expect(slices[1].body).toBe("Do it.");
  });

  it("loses no later slice when the block is never closed", () => {
    const slices = parseSlices(record("```", ""));
    expect(slices.map((slice) => slice.title)).toEqual(["Tidy", "Next"]);
    expect(slices[1].body).toBe("Do it.");
  });

  it("does not hide the words after it from the risk check", () => {
    const { task: design } = acceptedDesign();
    createDesignSlices(PROJECT, { read: reader([{ path: RECORD_FILE, content: record("```") }]) });
    const [first, second] = slicesOf(design.id);
    expect(first.askBeforeStart?.reason).toBeTruthy();
    expect(second.askBeforeStart).toBeUndefined();
  });
});

describe("a mark a task already has", () => {
  it("is added to by a patch, never replaced", () => {
    const { task: design } = acceptedDesign();
    patchImprovementTask(design.id, { askBeforeStart: { reason: "First reason.", categories: ["credentials"] } });
    patchImprovementTask(design.id, { askBeforeStart: { reason: "Second reason.", categories: [] } });
    expect(getImprovementTask(design.id)!.askBeforeStart).toEqual({ reason: "First reason. Second reason.", categories: ["credentials"] });
  });

  it("is itself checked for risky words, which the slice alone does not name", () => {
    const { task: design } = acceptedDesign();
    patchImprovementTask(design.id, { askPlanApproval: { reasons: ["It may delete all user accounts and rotate the API token."] } });
    createDesignSlices(PROJECT, { read: reader([{ path: RECORD_FILE, content: RECORD }]) });
    const made = slicesOf(design.id);
    expect(made).toHaveLength(2);
    for (const slice of made) expect(slice.askBeforeStart?.reason).toBeTruthy();
  });
});

describe("isDesignFirst", () => {
  it("is set by the flag or the label, never for a slice", () => {
    expect(isDesignFirst(task({ designFirst: true }))).toBe(true);
    expect(isDesignFirst(task({ labels: ["design-first"] }))).toBe(true);
    expect(isDesignFirst(task())).toBe(false);
    expect(isDesignFirst(task({ designFirst: true, design: { record: "docs/decisions/0043-x.md", fromTaskId: "it-1", slice: 1, title: "A" } }))).toBe(false);
  });
});

describe("the brief and batching", () => {
  it("asks a design-first session for a record with slices and no code", () => {
    const brief = buildSessionBrief([task({ designFirst: true })]);
    expect(brief).toContain("DESIGN FIRST");
    expect(brief).toContain("change no code, tests or scripts");
    expect(brief).toContain('"## Slices"');
  });

  it("tells a slice session which design it builds, and that its plan is still reviewed", () => {
    const brief = buildSessionBrief([task({ design: { record: "docs/decisions/0043-x.md", fromTaskId: "it-1", slice: 2, title: "Act" } })]);
    expect(brief).toContain("slice 2");
    expect(brief).toContain("docs/decisions/0043-x.md");
    expect(brief).toContain("a problem that blocks it still goes back as usual");
    expect(brief).not.toContain("DESIGN FIRST");
  });

  it("never batches a design-first task with other work", () => {
    const tasks = [task({ id: "it-a", description: "Change lib/autonomy/a.ts", designFirst: true }), task({ id: "it-b", description: "Change lib/autonomy/b.ts" })];
    expect(groupTasks(tasks).map((batch) => batch.tasks.map((entry) => entry.id))).toEqual([["it-a"], ["it-b"]]);
  });
});

describe("createDesignSlices", () => {
  it("queues one task per slice once the design is merged, in build order, and only once", () => {
    const { task: design, session } = acceptedDesign();
    const read = reader([{ path: "docs/decisions/0043-release-manager.md", content: RECORD }]);
    const created = createDesignSlices(PROJECT, { read });
    expect(read.calls).toEqual([MERGED]);
    expect(created).toHaveLength(2);
    const slices = created.map((id) => getImprovementTask(id)!);
    expect(slices.map((slice) => slice.design)).toEqual([
      { record: "docs/decisions/0043-release-manager.md", fromTaskId: design.id, slice: 1, title: "Detect stalls" },
      { record: "docs/decisions/0043-release-manager.md", fromTaskId: design.id, slice: 2, title: "Act on them" }
    ]);
    expect(slices.every((slice) => slice.status === "queued" && slice.planAlone && slice.sourceSessionId === session.id)).toBe(true);
    expect(slices[0].priority! > slices[1].priority!).toBe(true);
    expect(slices[0].labels).toEqual(["release", "design-slice"]);
    expect(slices.every((slice) => !isDesignFirst(slice))).toBe(true);
    expect(getImprovementTask(design.id)!.designSlices).toMatchObject({ taskIds: created, record: "docs/decisions/0043-release-manager.md" });

    expect(createDesignSlices(PROJECT, { read })).toEqual([]);
    expect(read.calls).toHaveLength(1);
  });

  it("reads a design from a numbered record or one named by its session, directly in docs/decisions", () => {
    expect(["docs/decisions/0043-release-manager.md", "docs/decisions/s-1610-1-release-manager.md", "docs/decisions/op-20261226-2-x.md"].filter(isDesignRecordPath)).toHaveLength(3);
    for (const path of ["docs/decisions/index.md", "docs/decisions/README.md", "docs/decisions/sub/0043-x.md", "docs/decisions/s-1610-x.md", "docs/decisions/0043-X.md", "x/docs/decisions/0043-x.md"]) {
      expect(isDesignRecordPath(path), path).toBe(false);
    }
  });

  it("does not create a slice twice when the task was not marked after a crash", () => {
    const { task: design } = acceptedDesign({ label: true });
    const read = reader([{ path: "docs/decisions/0043-release-manager.md", content: RECORD }]);
    const first = createDesignSlices(PROJECT, { read });
    // Finished slices are no longer open, so only the review key stops a second copy.
    for (const id of first) patchImprovementTask(id, { status: "deployed" });
    patchImprovementTask(design.id, { designSlices: undefined });
    createDesignSlices(PROJECT, { read });
    expect(listImprovementTasks().filter((entry) => entry.design?.fromTaskId === design.id).map((entry) => entry.id).sort()).toEqual([...first].sort());
  });

  it("waits while the design is accepted but not merged, and retries when git cannot read it", () => {
    const { task: design, session } = acceptedDesign({ merged: false });
    const read = reader(undefined);
    expect(createDesignSlices(PROJECT, { read })).toEqual([]);
    expect(read.calls).toEqual([]);
    patchSession(session.id, { integrationState: mergedState() });
    expect(createDesignSlices(PROJECT, { read })).toEqual([]);
    expect(read.calls).toEqual([MERGED]);
    expect(getImprovementTask(design.id)!.designSlices).toBeUndefined();
  });

  it("records the problem and tells a person when the merged record has no slices", () => {
    const { task: design } = acceptedDesign();
    createDesignSlices(PROJECT, { read: reader([{ path: "docs/decisions/0043-x.md", content: "# Record\n\nNo slices here.\n" }]) });
    expect(getImprovementTask(design.id)!.designSlices?.problem).toContain("docs/decisions/0043-x.md");
    expect(listAttentionItems({ projectIds: [PROJECT] }).some((item) => item.title === `Design for ${design.id} was merged without slices`)).toBe(true);
  });

  it("leaves ordinary deployed tasks alone", () => {
    const made = createImprovementTaskFromPlaybook({ projectId: PROJECT, sourceSessionId: "s-o", title: `Plain ${Math.random()}`, detail: "d", recommendation: "r" })!;
    const session = executingSession();
    patchImprovementTask(made.id, { status: "deployed", dispatchSessionId: session.id });
    patchSession(session.id, { integrationState: mergedState() });
    const read = reader([{ path: "docs/decisions/0043-x.md", content: RECORD }]);
    expect(createDesignSlices(PROJECT, { read })).toEqual([]);
    expect(read.calls).toEqual([]);
  });
});

const RECORD_FILE = "docs/decisions/0043-release-manager.md";
const slicesOf = (designId: string) => listImprovementTasks().filter((entry) => entry.design?.fromTaskId === designId).sort((a, b) => a.design!.slice - b.design!.slice);
/** A design whose slices name nothing risky, so that a mark on a slice can only have been copied. */
const recordWith = (body: string, title = "Tidy the list") => `# Record\n\n## Slices\n### Slice 1: ${title}\n${body}\n### Slice 2: Sort it\nSort the list by name.\n`;

describe("a design's marks that ask a person", () => {
  const START = { reason: "The owners' review raised its priority.", categories: ["data_deletion"], personInfluenced: true };
  const PLAN = { reasons: ["The plan it was split from had to ask."], concerns: ["Keep the old column."] };

  it("reach every slice, whole, in the write that creates it", () => {
    const { task: design } = acceptedDesign();
    // Set after the design session started: the task is read when it is sliced.
    patchImprovementTask(design.id, { askBeforeStart: START, askPlanApproval: PLAN });

    const patched = vi.spyOn(mockDb, "patchImprovementTask");
    try {
      expect(createDesignSlices(PROJECT, { read: reader([{ path: RECORD_FILE, content: recordWith("Tidy the list.") }]) })).toHaveLength(2);
      // Not patched on afterwards: a pass between the two writes would have started it unasked.
      expect(patched.mock.calls.map(([id]) => id)).toEqual([design.id]);
    } finally {
      patched.mockRestore();
    }

    const slices = slicesOf(design.id);
    expect(slices).toHaveLength(2);
    for (const slice of slices) {
      expect(slice.askBeforeStart).toMatchObject({ personInfluenced: true, categories: expect.arrayContaining(START.categories) });
      expect(slice.askBeforeStart!.reason.startsWith(START.reason)).toBe(true);
      expect(slice.askPlanApproval).toEqual(PLAN);
    }
  });

  it("are not invented: an unmarked design with plain slices makes unmarked tasks", () => {
    const { task: design } = acceptedDesign();
    createDesignSlices(PROJECT, { read: reader([{ path: RECORD_FILE, content: recordWith("Tidy the list.") }]) });
    for (const slice of slicesOf(design.id)) {
      expect(slice.askBeforeStart).toBeUndefined();
      expect(slice.askPlanApproval).toBeUndefined();
    }
  });

  it("are added, with nothing lost, to slices an interrupted pass had already made", () => {
    const { task: design } = acceptedDesign();
    const read = reader([{ path: RECORD_FILE, content: recordWith("Change how users sign in and store the password.") }]);
    createDesignSlices(PROJECT, { read });
    const [risky, plain] = slicesOf(design.id);
    expect(risky.askBeforeStart).toBeDefined();
    expect(plain.askBeforeStart).toBeUndefined();
    patchImprovementTask(design.id, { designSlices: undefined, askBeforeStart: START, askPlanApproval: PLAN });

    createDesignSlices(PROJECT, { read });

    const again = slicesOf(design.id);
    expect(again.map((slice) => slice.id)).toEqual([risky.id, plain.id]);
    for (const slice of again) {
      expect(slice.askBeforeStart).toMatchObject({ personInfluenced: true });
      expect(slice.askBeforeStart!.reason).toContain(START.reason);
      expect(slice.askPlanApproval).toEqual(PLAN);
    }
    expect(again[0].askBeforeStart!.reason).toContain(risky.askBeforeStart!.reason);
  });

  it("join what the slice's own words add, and replace nothing", () => {
    const { task: design } = acceptedDesign();
    patchImprovementTask(design.id, { askBeforeStart: START });
    createDesignSlices(PROJECT, { read: reader([{ path: RECORD_FILE, content: recordWith("Change how users sign in and store the password.") }]) });
    const [risky] = slicesOf(design.id);
    expect(risky.askBeforeStart!.reason).toContain(START.reason);
    expect(risky.askBeforeStart!.reason.length).toBeGreaterThan(START.reason.length);
    expect(risky.askBeforeStart).toMatchObject({ personInfluenced: true, categories: expect.arrayContaining(START.categories) });
  });

  it.each([
    ["in its text", recordWith("Change how users sign in and store the password.")],
    ["only in its title", recordWith("Tidy the list.", "Change the password rules")],
    ["only past where its text is cut", recordWith(`${"Tidy the list. ".repeat(420)}\nThen change the password rules.`)],
    ["across the place where its text is cut", recordWith(`${"x".repeat(5995)} password rules`)],
    ["only past where its title is cut", recordWith("Tidy the list.", `${"Tidy the list ".repeat(13)}and the password rules`)]
  ])("are set without one on the design when a slice names a risk %s", (_where, content) => {
    const { task: design } = acceptedDesign();
    createDesignSlices(PROJECT, { read: reader([{ path: RECORD_FILE, content }]) });
    const [risky, plain] = slicesOf(design.id);
    expect(risky.askBeforeStart?.reason).toContain("password");
    expect(plain.askBeforeStart).toBeUndefined();
  });

  it("are set when only the part of the design's own title that is cut names a risk", () => {
    const made = createImprovementTaskFromPlaybook({ projectId: PROJECT, sourceSessionId: "s-origin", title: `${"Tidy the list ".repeat(25)}and the password rules`, detail: "why", recommendation: "how" })!;
    const session = executingSession();
    patchImprovementTask(made.id, { designFirst: true, status: "deployed", dispatchSessionId: session.id });
    patchSession(session.id, { integrationState: mergedState() });
    createDesignSlices(PROJECT, { read: reader([{ path: RECORD_FILE, content: recordWith("Tidy the list.") }]) });
    const [slice] = slicesOf(made.id);
    expect(slice.description).not.toContain("password");
    expect(slice.askBeforeStart?.reason).toContain("password");
  });

  it("stay on a slice whose plan is sent back to be planned alone", () => {
    const { task: design } = acceptedDesign();
    patchImprovementTask(design.id, { askBeforeStart: START, askPlanApproval: PLAN });
    createDesignSlices(PROJECT, { read: reader([{ path: RECORD_FILE, content: recordWith("Tidy the list.") }]) });
    const ids = slicesOf(design.id).map((slice) => slice.id);
    const session = executingSession();
    patchSession(session.id, { dispatchedTaskIds: ids });
    for (const id of ids) patchImprovementTask(id, { dispatchSessionId: session.id });

    planSentBackTasksAlone(session.id, { gate: { outcome: "ask", ruleId: "plan_approval", reason: "Too large." } as never, concerns: ["Split it."] });

    for (const slice of slicesOf(design.id)) {
      expect(slice.askBeforeStart!.reason).toContain(START.reason);
      expect(slice.askPlanApproval!.reasons).toEqual(expect.arrayContaining([...PLAN.reasons, expect.stringContaining("Too large.")]));
      expect(slice.askPlanApproval!.concerns).toEqual([...PLAN.concerns, "Split it."]);
    }
  });
});

describe("the title of a slice task", () => {
  const LONG = "Tidy the list so that people can find what they need. ".repeat(7).trim();
  const TITLES = ["Read the list", "x".repeat(160), "Sort it", "Show it"];
  const record = (titles: string[]) => `# Record\n\n## Slices\n${titles.map((title, index) => `### Slice ${index + 1}: ${title}\nDo part ${index + 1}.\n`).join("")}`;
  const read = (titles: string[]) => reader([{ path: RECORD_FILE, content: record(titles) }]);
  const notices = (designId: string) => listAttentionItems({ projectIds: [PROJECT] }).filter((item) => item.title.startsWith(`Design for ${designId}`));

  it("keeps the slice's number and whole title when the design's description is long, so every slice is queued", () => {
    expect(LONG.length).toBeGreaterThan(300);
    const { task: design } = acceptedDesign({ title: LONG });
    expect(createDesignSlices(PROJECT, { read: read(TITLES) })).toHaveLength(TITLES.length);
    const slices = slicesOf(design.id);
    expect(new Set(slices.map((slice) => slice.description)).size).toBe(TITLES.length);
    slices.forEach((slice, index) => {
      expect(slice.description.length).toBeLessThanOrEqual(300);
      expect(slice.description.endsWith(`… (slice ${index + 1}: ${TITLES[index]})`)).toBe(true);
      // Cut between words.
      const start = slice.description.split("…")[0];
      expect(LONG.startsWith(`${start} `)).toBe(true);
      expect(start.length).toBeGreaterThan(100);
    });
    expect(getImprovementTask(design.id)!.designSlices).toEqual({ taskIds: slices.map((slice) => slice.id), record: RECORD_FILE, at: expect.any(String) });
    expect(notices(design.id)).toEqual([]);
    // The app's own words around the kept title name no risk themselves.
    for (const slice of slices) {
      expect(slice.askBeforeStart).toBeUndefined();
      expect([...detectHardStops(slice.proposedChange), ...askWords(slice.proposedChange)]).toEqual([]);
    }
  });

  it("is cut inside a word that leaves no other place, never inside a character", () => {
    const { task: design } = acceptedDesign({ title: "😀".repeat(200) });
    expect(createDesignSlices(PROJECT, { read: read(["Odd", "Even"]) })).toHaveLength(2);
    for (const slice of slicesOf(design.id)) {
      expect(slice.description.length).toBeLessThanOrEqual(300);
      expect(slice.description).toMatch(/^(?:😀)+… \(slice \d: \S+\)$/u);
    }
  });

  it("is unchanged, like the proposed change, when it fits: up to exactly 300 characters", () => {
    const suffix = " (slice 1: Read the list)";
    for (const title of ["Tidy the list", "y".repeat(300 - suffix.length)]) {
      const { task: design } = acceptedDesign({ title });
      createDesignSlices(PROJECT, { read: read(["Read the list"]) });
      const [slice] = slicesOf(design.id);
      expect(slice.description).toBe(`${title}${suffix}`);
      expect(slice.proposedChange).toBe("Do part 1.");
    }
  });

  /** What the task's title was before titles were shortened this way. */
  const oldTitle = (description: string, suffix: string) => `${description}${suffix}`.slice(0, 300);

  it("loses no words for later checks: what is cut from it stays in the proposed change", () => {
    const description = `${"Tidy the list ".repeat(18)}then reset the password of every user ${"and tidy again ".repeat(10)}`.trim();
    expect(description.indexOf("password")).toBeGreaterThan(260); // past what the title keeps
    expect(description.indexOf("password")).toBeLessThan(290);
    const { task: design } = acceptedDesign({ title: description });
    createDesignSlices(PROJECT, { read: read(["Read the list"]) });
    const [slice] = slicesOf(design.id);
    expect(slice.description).not.toContain("password");
    expect(slice.askBeforeStart?.reason).toContain("password");
    expect(slice.proposedChange.startsWith("Do part 1.\n")).toBe(true);
    expect(buildSessionBrief([slice])).toContain("password");
    const before = detectHardStops(`${oldTitle(description, " (slice 1: Read the list)")}\nDo part 1.`);
    expect(before).toEqual(["credentials"]);
    expect(detectHardStops(`${slice.description}\n${slice.proposedChange}`)).toEqual(before);
  });

  it("loses no risk that only the description and the slice's title name together", () => {
    const description = `${"Tidy the list ".repeat(18)}and then delete`;
    const suffix = " (slice 1: Projects nobody uses)";
    const padded = `${"Tidy ".repeat(2)}${description}`;
    const { task: design } = acceptedDesign({ title: padded });
    createDesignSlices(PROJECT, { read: read(["Projects nobody uses"]) });
    const [slice] = slicesOf(design.id);
    expect(slice.description).toContain("…");
    const before = detectHardStops(`${oldTitle(padded, suffix)}\nDo part 1.`);
    expect(before).toEqual(["deletion"]);
    expect(detectHardStops(`${slice.description}\n${slice.proposedChange}`)).toEqual(before);
  });
});

describe("slices that could not be queued", () => {
  const record = (count: number, body = "Sort the list by name.") =>
    `# Record\n\n## Slices\n${Array.from({ length: count }, (_, index) => `### Slice ${index + 1}: Part ${"abcdefghijkl"[index]}\n${index + 1 === 2 || index + 1 > MAX_SLICES ? body : "Sort the list by name."}\n`).join("")}`;
  const read = (count: number, body?: string) => reader([{ path: RECORD_FILE, content: record(count, body) }]);
  const notices = (designId: string) => listAttentionItems({ projectIds: [PROJECT] }).filter((item) => item.title.startsWith(`Design for ${designId}: `));
  const blockSlice = (design: ImprovementTask, slice: number) =>
    createImprovementTaskFromPlaybook({
      projectId: PROJECT,
      sourceSessionId: "s-o",
      title: `${design.description} (slice ${slice}: Part ${"abcdefghijkl"[slice - 1]})`,
      detail: "d",
      recommendation: "r"
    })!;
  const PERSON = "check with a person";

  it("are named in the task and in one inbox item when an open task has the same title, and the others are queued", () => {
    const { task: design, session } = acceptedDesign();
    blockSlice(design, 2);
    const created = createDesignSlices(PROJECT, { read: read(3) });
    expect(slicesOf(design.id).map((slice) => slice.design!.slice)).toEqual([1, 3]);
    const stored = getImprovementTask(design.id)!.designSlices!;
    expect(stored).toMatchObject({ taskIds: created, record: RECORD_FILE });
    expect(stored.problem).toContain('“Part b”');
    expect(stored.problem).toContain("same title");
    expect(stored.problem).not.toContain("Part a");
    expect(stored.problem).not.toContain("Part c");

    const [item, ...more] = notices(design.id);
    expect(more).toEqual([]);
    expect(item).toMatchObject({ status: "open", severity: "warning", link: `/projects/${PROJECT}/sessions/${session.id}` });
    expect(item.detail).toContain('“Part b”');
    expect(item.detail).toContain(RECORD_FILE);
    expect(item.recommendation).toContain("new session");
    expect(item.recommendation).not.toContain(PERSON);

    const summary = designSummary(design.id)!;
    expect(summary).not.toContain("No build tasks");
    for (const part of [RECORD_FILE, ...created, '“Part b”']) expect(summary).toContain(part);

    const audited = mockDb.listAutopilotAudit(PROJECT).find((entry) => entry.summary.endsWith(`from the design for ${design.id}`))!;
    expect(audited.summary).toContain("Queued 2 of 3 slices");
    expect(audited.outcome).toContain("Not queued: slice 2.");
    expect(audited.outcome).not.toContain("Part b");

    // A later pass does nothing more.
    expect(createDesignSlices(PROJECT, { read: read(3) })).toEqual([]);
    expect(slicesOf(design.id)).toHaveLength(2);
    expect(notices(design.id)).toHaveLength(1);
  });

  it("are named when they are past the limit, and no task is made for them", () => {
    const { task: design } = acceptedDesign();
    expect(createDesignSlices(PROJECT, { read: read(10) })).toHaveLength(MAX_SLICES);
    expect(slicesOf(design.id).map((slice) => slice.design!.slice)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    const { problem } = getImprovementTask(design.id)!.designSlices!;
    const [item] = notices(design.id);
    for (const text of [problem!, item.detail]) {
      for (const title of ['“Part i”', '“Part j”', `at most ${MAX_SLICES}`]) expect(text).toContain(title);
      expect(text).not.toContain('“Part h”');
    }
  });

  it("keep their number, title and reason in the inbox when the title ends in a word that redaction looks for", () => {
    const { task: design } = acceptedDesign();
    createDesignSlices(PROJECT, { read: reader([{ path: RECORD_FILE, content: `${record(MAX_SLICES)}### Slice 9: Rotate the token\nDo it.\n` }]) });
    expect(notices(design.id)[0].detail).toContain(`Slice 9 (“Rotate the token”) was not queued because the app queues at most ${MAX_SLICES} slices`);
  });

  it.each(["Rotate the token:", "Rotate the token: 'new", 'Set password="'])("keep every number and reason in the inbox when a title could start a secret value (%s)", (title) => {
    const { task: design } = acceptedDesign({ title: `Rework the token: ${Math.random()} "` });
    createDesignSlices(PROJECT, { read: reader([{ path: RECORD_FILE, content: `${record(MAX_SLICES)}### Slice 9: ${title}\nDo it.\n### Slice 10: Tell 'them' "now"\nDo it.\n` }]) });
    const { detail } = notices(design.id)[0];
    expect(detail).toContain("2 of 10 slices were not queued");
    expect(detail).toContain("Slice 9 (");
    expect(detail).toContain("Slice 10 (“Tell ’them’ ”now””) was not queued because");
    expect(detail.match(/because the app queues at most/g)).toHaveLength(2);
  });

  describe("whose title, or the design's description, holds a quoted secret value", () => {
    // Made-up values. The last two have lost their closing quote, as when a title is cut.
    const VALUES = [
      ["double quotes", 'password="violet harbour kettle"'],
      ["JSON", '{"password": "violet harbour kettle"}'],
      ["single quotes", "password='violet harbour kettle'"],
      ["an open double quote", 'password="violet harbour kettle'],
      ["an open single quote", "password='violet harbour kettle"]
    ];
    /** What a person reads and what is stored, for a design with slice 2 taken by an open task and 9 and 10 past the limit. */
    function report(description: string, title: string) {
      const { task: design } = acceptedDesign({ title: `${description} ${Math.random()}` });
      blockSlice(design, 2);
      createDesignSlices(PROJECT, { read: reader([{ path: RECORD_FILE, content: `${record(MAX_SLICES)}### Slice 9: ${title}\nDo it.\n### Slice 10: Tell "them"\nDo it.\n` }]) });
      return { detail: notices(design.id)[0].detail, problem: getImprovementTask(design.id)!.designSlices!.problem! };
    }
    function expectHiddenAndWhole(texts: ReturnType<typeof report>) {
      for (const text of Object.values(texts)) {
        expect(text).not.toMatch(/violet|harb|kettle/);
        expect(text).toContain("3 of 10 slices were not queued");
        expect(text).toMatch(/Slice 2 \(.*was not queued because an open task already has the same title\. Slice 9 \(.*was not queued because the app queues at most 8 slices of one design\. Slice 10 \(“Tell ”them””\) was not queued because the app queues at most 8 slices of one design\.$/);
      }
    }

    it.each(VALUES)("hide all of it in a title and keep every number and reason (%s)", (_form, value) => {
      const texts = report("Tidy the list", `Set ${value}`);
      expectHiddenAndWhole(texts);
      for (const text of Object.values(texts)) expect(text).toContain("[REDACTED]");
    });

    it.each(VALUES)("hide all of it in the description and keep every number and reason (%s)", (_form, value) => {
      const texts = report(`Tidy with ${value}`, "Sort it");
      expectHiddenAndWhole(texts);
      expect(texts.detail).toContain("[REDACTED]");
    });

    it("hide what is left of it when the title is cut inside it", () => {
      const texts = report("Tidy the list", `${"Tidy ".repeat(28)}password="violet harbour kettle"`);
      expectHiddenAndWhole(texts);
      expect(texts.problem).not.toMatch(/\bhar/);
    });
  });

  it("are named when a second record the merge added has slices too", () => {
    const { task: design } = acceptedDesign();
    const other = "docs/decisions/0044-other.md";
    const files = [{ path: RECORD_FILE, content: record(2) }, { path: other, content: "# Other\n\n## Slices\n### Slice 1: Extra\nChange the password rules.\n" }];
    expect(createDesignSlices(PROJECT, { read: reader(files) })).toHaveLength(2);
    expect(getImprovementTask(design.id)!.designSlices!.problem).toMatch(new RegExp(`^1 of 3 slices .*“Extra”.*${other}`));
    expect(notices(design.id)).toHaveLength(1);
    expect(notices(design.id)[0].detail).toContain(other);
    expect(notices(design.id)[0].recommendation).toContain(PERSON);
  });

  it("are reported before the design counts as handled when its record has no slices at all", () => {
    const { task: design } = acceptedDesign();
    const patched = vi.spyOn(mockDb, "patchImprovementTask").mockImplementation(() => {
      throw new Error("stopped");
    });
    try {
      expect(() => createDesignSlices(PROJECT, { read: reader([]) })).toThrow("stopped");
    } finally {
      patched.mockRestore();
    }
    const title = `Design for ${design.id} was merged without slices`;
    const items = () => listAttentionItems({ projectIds: [PROJECT] }).filter((item) => item.title === title);
    expect(items()).toHaveLength(1);
    createDesignSlices(PROJECT, { read: reader([]) });
    expect(items()).toHaveLength(1);
    expect(getImprovementTask(design.id)!.designSlices?.problem).toBeTruthy();
  });

  it("leave a design with no build tasks when none could be queued", () => {
    const { task: design } = acceptedDesign();
    for (const slice of [1, 2]) blockSlice(design, slice);
    expect(createDesignSlices(PROJECT, { read: read(2) })).toEqual([]);
    expect(getImprovementTask(design.id)!.designSlices).toMatchObject({ taskIds: [], problem: expect.stringContaining('“Part a”') });
    expect(designSummary(design.id)).toContain("No build tasks from this design");
    expect(notices(design.id)).toHaveLength(1);
  });

  it("are reported before the design counts as handled, so a stop in between loses nothing and repeats nothing", () => {
    const { task: design } = acceptedDesign();
    blockSlice(design, 2);
    const patch = mockDb.patchImprovementTask;
    const patched = vi.spyOn(mockDb, "patchImprovementTask").mockImplementation((id, change) => {
      if (id === design.id) throw new Error("stopped");
      return patch(id, change);
    });
    try {
      expect(() => createDesignSlices(PROJECT, { read: read(3) })).toThrow("stopped");
    } finally {
      patched.mockRestore();
    }
    expect(getImprovementTask(design.id)!.designSlices).toBeUndefined();
    expect(notices(design.id)).toHaveLength(1);
    const made = slicesOf(design.id).map((slice) => slice.id);
    expect(made).toHaveLength(2);

    createDesignSlices(PROJECT, { read: read(3) });

    expect(notices(design.id)).toHaveLength(1);
    expect(slicesOf(design.id).map((slice) => slice.id)).toEqual(made);
    expect(getImprovementTask(design.id)!.designSlices).toMatchObject({ taskIds: made, problem: expect.any(String) });
  });

  it.each([
    ["the design asks before it starts", { askBeforeStart: { reason: "Marked.", categories: [] } }, undefined],
    ["the design asks before its plan is approved", { askPlanApproval: { reasons: ["Marked."] } }, undefined],
    ["a slice that was not queued names a risk", {}, "Change the password rules."]
  ])("say to check with a person first when %s", (_when, marks, body) => {
    const { task: design } = acceptedDesign();
    patchImprovementTask(design.id, marks);
    blockSlice(design, 2);
    createDesignSlices(PROJECT, { read: read(3, body) });
    expect(notices(design.id)[0].recommendation).toContain(PERSON);
  });

  it("say so for a risk in a slice past the limit too, but not for one in a slice that was queued", () => {
    const past = acceptedDesign().task;
    createDesignSlices(PROJECT, { read: reader([{ path: RECORD_FILE, content: `${record(MAX_SLICES)}### Slice 9: Last\nChange the password rules.\n` }]) });
    expect(notices(past.id)[0].recommendation).toContain(PERSON);
    const queued = acceptedDesign().task;
    createDesignSlices(PROJECT, { read: reader([{ path: RECORD_FILE, content: record(9).replace("Sort the list by name.", "Change the password rules.") }]) });
    expect(slicesOf(queued.id)[0].askBeforeStart).toBeDefined();
    expect(notices(queued.id)[0].recommendation).not.toContain(PERSON);
  });
});

describe("an accepted design that the app does not merge", () => {
  afterEach(() => {
    setProjectMaxParallelSessions(PROJECT, 2);
  });

  const TITLE = "Design accepted, but no build tasks were made: ";
  const items = () => listAttentionItems({ projectIds: [PROJECT] }).filter((item) => item.title.startsWith(TITLE));
  /** Accepted the way the app does it, so whether it is queued for merging is the app's own answer. */
  function accept(limit: number, marks: Parameters<typeof patchImprovementTask>[1] = {}) {
    setProjectMaxParallelSessions(PROJECT, limit);
    const { task: design, session } = acceptedDesign({ merged: false });
    patchImprovementTask(design.id, marks);
    patchSession(session.id, { branchName: `rf/session-${session.id}` });
    transitionSession(session.id, "completed");
    patchImprovementTask(design.id, { status: "deployed", dispatchSessionId: session.id });
    return { design: getImprovementTask(design.id)!, session };
  }

  it("raises one inbox item, and only once, when the project runs one session at a time", () => {
    const { design, session } = accept(1);
    expect(getSessionById(session.id)!.integrationState).toBeUndefined();
    const read = reader([{ path: RECORD_FILE, content: RECORD }]);

    expect(createDesignSlices(PROJECT, { read })).toEqual([]);
    expect(createDesignSlices(PROJECT, { read })).toEqual([]);

    expect(read.calls).toEqual([]);
    expect(slicesOf(design.id)).toEqual([]);
    expect(items()).toHaveLength(1);
    expect(items()[0]).toMatchObject({ status: "open", severity: "warning", link: `/projects/${PROJECT}/sessions/${session.id}` });
    expect(items()[0].seenCount ?? 1).toBe(1);
    expect(getImprovementTask(design.id)!.designSlices).toMatchObject({ taskIds: [], problem: expect.any(String) });
    expect(designSummary(design.id)).not.toContain("merged without");
  });

  it("says in plain words what happened and what to do next", () => {
    const { design, session } = accept(1);
    createDesignSlices(PROJECT, { read: reader([]) });
    const [item] = items();
    const text = [item.title, item.detail, item.recommendation].join("\n");
    expect(item.title).toBe(`${TITLE}${design.description}`);
    expect(text).toContain("one session at a time");
    expect(text).toContain("main branch");
    expect(item.recommendation).toContain("start a new session");
    for (const code of [design.id, session.id, "task_dispatch", "integration", "rf/", "docs/", "designSlices"]) expect(text, code).not.toContain(code);
    expect(text).not.toMatch(/\b(?:it|s|dec|p)-\w*\d/);
    expect(text).not.toContain("check with a person");
  });

  it.each([
    ["before it starts", { askBeforeStart: { reason: "Marked.", categories: [] } }],
    ["before its plan is approved", { askPlanApproval: { reasons: ["Marked."] } }]
  ])("says that a design marked to ask %s passes that on, since the app cannot", (_name, marks) => {
    accept(1, marks);
    createDesignSlices(PROJECT, { read: reader([]) });
    expect(items()).toHaveLength(1);
    expect(items()[0].recommendation).toContain("check with a person before you start each of them");
  });

  it("tells two designs apart", () => {
    accept(1);
    accept(1);
    createDesignSlices(PROJECT, { read: reader([]) });
    expect(items()).toHaveLength(2);
  });

  it.each(["conflict", "checks_failed", "changes_requested"] as const)("raises it for a design sent back as %s, once the project was set to one session at a time", (status) => {
    setProjectMaxParallelSessions(PROJECT, 1);
    const { task: design, session } = acceptedDesign({ merged: false });
    patchSession(session.id, { branchName: `rf/session-${session.id}`, integrationState: { ...mergedState(), status, mergedCommit: undefined } });
    createDesignSlices(PROJECT, { read: reader([]) });
    expect(items()).toEqual([]);
    transitionSession(session.id, "completed");
    patchImprovementTask(design.id, { status: "deployed", dispatchSessionId: session.id });
    expect(getSessionById(session.id)!.integrationState?.status).toBe(status);
    createDesignSlices(PROJECT, { read: reader([]) });
    createDesignSlices(PROJECT, { read: reader([]) });
    expect(items()).toHaveLength(1);
    // With more than one session at a time it is queued again, so its merge may still come.
    const other = acceptedDesign({ merged: false });
    patchSession(other.session.id, { integrationState: { ...mergedState(), status, mergedCommit: undefined } });
    transitionSession(other.session.id, "completed");
    patchImprovementTask(other.task.id, { status: "deployed", dispatchSessionId: other.session.id });
    setProjectMaxParallelSessions(PROJECT, 2);
    createDesignSlices(PROJECT, { read: reader([]) });
    expect(items()).toHaveLength(1);
  });

  it("raises nothing while the design waits to be merged", () => {
    const { design, session } = accept(2);
    expect(getSessionById(session.id)!.integrationState?.status).toBe("queued");
    createDesignSlices(PROJECT, { read: reader([]) });
    patchSession(session.id, { integrationState: { ...mergedState(), status: "awaiting_review", mergedCommit: undefined } });
    createDesignSlices(PROJECT, { read: reader([]) });
    expect(items()).toEqual([]);
    expect(getImprovementTask(design.id)!.designSlices).toBeUndefined();
  });

  it.each([
    ["because a person stated a merge by hand", { mergedByHand: { commit: MERGED, integration: MERGED, statedByUserId: "u-admin", statedAt: "", decisionId: "d" } }, "A person stated that it was merged by hand"],
    ["because nothing was left to combine", {}, "was in the merged code already"]
  ])("raises it once for a design that counts as merged without a merge commit, %s", (_name, extra, why) => {
    const { design, session } = accept(2);
    patchSession(session.id, { integrationState: { ...mergedState(), mergedCommit: undefined, ...extra } });
    const read = reader([{ path: RECORD_FILE, content: RECORD }]);
    createDesignSlices(PROJECT, { read });
    createDesignSlices(PROJECT, { read });
    expect(read.calls).toEqual([]);
    expect(slicesOf(design.id)).toEqual([]);
    expect(items()).toHaveLength(1);
    expect(items()[0].seenCount ?? 1).toBe(1);
    expect(items()[0].detail).toContain(why);
    expect(items()[0].recommendation).toContain("check that the design record is in the merged code. Then start a new session");
    expect(items()[0].recommendation).not.toContain("merge its branch");
    expect(designSummary(design.id)).toContain("counts as merged");
  });

  it("raises nothing while the session is still working", () => {
    setProjectMaxParallelSessions(PROJECT, 1);
    const { task: design } = acceptedDesign({ merged: false });
    createDesignSlices(PROJECT, { read: reader([]) });
    expect(items()).toEqual([]);
    expect(getImprovementTask(design.id)!.designSlices).toBeUndefined();
  });
});

describe("readAddedDesignRecords", () => {
  let repo = "";
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "safe.directory=*", "-c", "user.name=T", "-c", "user.email=t@e.invalid", ...args], { cwd: repo, encoding: "utf8" }).trim();
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  };
  /** As root (CI), the app runs git as the project's user, who must own the test repository. */
  const handOver = (path: string) => {
    if (process.getuid?.() !== 0) return;
    const { uid, gid } = ensureProjectUnixIdentity(PROJECT);
    chownSync(path, uid!, gid!);
    if (lstatSync(path).isDirectory()) for (const name of readdirSync(path)) handOver(join(path, name));
  };

  it("reads only the decision records the merge added, from the merge commit", () => {
    const root = makePassableTempDir("rf-design-");
    repo = join(root, "repo");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    write("docs/decisions/0001-old.md", "# Old\n## Slices\n### Slice 1: Old\nOld\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("checkout", "-q", "-b", "design");
    write("docs/decisions/0043-new.md", RECORD);
    write("docs/decisions/0001-old.md", "# Old, changed\n");
    write("docs/decisions/sub/0044-nested.md", RECORD);
    write("lib/x.ts", "export {};\n");
    git("add", "-A");
    git("commit", "-q", "-m", "design");
    git("checkout", "-q", "main");
    git("merge", "-q", "--no-ff", "-m", "Integrate", "design");
    const merged = git("rev-parse", "HEAD");
    handOver(root);
    expect(readAddedDesignRecords({ projectId: PROJECT, mergedCommit: merged, mode: "real", cwd: repo })).toEqual([{ path: "docs/decisions/0043-new.md", content: RECORD }]);
    // Only a full commit id reaches git: a ref name or an option would be read as one.
    for (const commit of ["HEAD", "main", "--all", merged.toUpperCase()]) {
      expect(readAddedDesignRecords({ projectId: PROJECT, mergedCommit: commit, mode: "real", cwd: repo })).toBeUndefined();
    }
    expect(readAddedDesignRecords({ projectId: PROJECT, mergedCommit: "b".repeat(40), mode: "real", cwd: repo })).toBeUndefined();
  });

  describe("in a dispatcher pass on real git", () => {
    afterEach(() => vi.unstubAllEnvs());

    it("creates the slices of a merged design and asks a person before a marked one starts", async () => {
      const root = makePassableTempDir("rf-design-pass-");
      vi.stubEnv("RF_SOURCE_CODE_ROOT", root);
      // Without this the pass would read another checkout.
      expect(getSystemSettings().sourceCodeRoot).toBe(root);
      clearBusyProject();
      setPolicy("autonomous");
      repo = sharedCheckoutPath(PROJECT);
      mkdirSync(repo, { recursive: true });
      execFileSync("git", ["init", "-q", "-b", "main", repo]);
      write("README.md", "# Project\n");
      git("add", "-A");
      git("commit", "-q", "-m", "base");
      git("checkout", "-q", "-b", "design");
      write(RECORD_FILE, recordWith("Tidy the list."));
      git("add", "-A");
      git("commit", "-q", "-m", "design");
      git("checkout", "-q", "main");
      git("merge", "-q", "--no-ff", "-m", "Integrate", "design");
      const { task: design, session } = acceptedDesign({ merged: false });
      transitionSessionStatus(session.id, "completed");
      patchSession(session.id, { integrationState: { ...mergedState(), mergedCommit: git("rev-parse", "HEAD") } });
      patchImprovementTask(design.id, { askBeforeStart: { reason: "Marked: a person decides.", categories: [] } });
      handOver(join(root, PROJECT));
      const planRunner = vi.fn();
      const startAgent = vi.fn();

      const result = await dispatchProject(PROJECT, { gitMode: "real", planRunner: planRunner as never, startAgent: startAgent as never });

      const slices = slicesOf(design.id);
      expect(slices.map((slice) => slice.design!.title)).toEqual(["Tidy the list", "Sort it"]);
      expect(getImprovementTask(design.id)!.designSlices).toMatchObject({ record: RECORD_FILE, taskIds: slices.map((slice) => slice.id) });
      expect(result.status).toBe("asked");
      const question = listAttentionItems({ projectIds: [PROJECT], status: "open" }).find((item) => item.decision?.action.type === "dispatch_tasks" && item.decision.action.taskIds.includes(slices[0].id));
      expect(question?.detail ?? "").toContain("Marked: a person decides.");
      expect(planRunner).not.toHaveBeenCalled();
      expect(startAgent).not.toHaveBeenCalled();
    });
  });
});
