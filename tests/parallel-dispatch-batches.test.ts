import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { dispatchProject, getWaitingBatches, groupTasks } from "@/lib/autonomy/dispatcher";
import { createImprovementTaskFromPlaybook, getSessionById, listImprovementTasks, listSessionsForProject, setProjectMaxParallelSessions } from "@/lib/mock-db";
import { PROJECT, clearBusyProject, clearQueuedTasks } from "./autonomy-helpers";

const plan = async () =>
  ({ ok: true, text: JSON.stringify({ summary: "x", steps: ["s"], newRepositories: [], filesToModify: 2, testSuites: 1, assumptions: [] }) }) as never;

describe("one pass over a mixed queue", () => {
  beforeEach(() => {
    clearBusyProject();
    clearQueuedTasks();
    setProjectMaxParallelSessions(PROJECT, 3);
  });

  it("splits one busy area into batches, runs one of them beside an unrelated batch and records the other as waiting", async () => {
    for (const name of ["one", "two", "three", "four", "five"]) {
      createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: `r-${name}`, title: `Fix ${name} in lib/git-runtime.ts`, detail: "d", recommendation: `Fix ${name} in lib/git-runtime.ts` });
    }
    createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: "r-x", title: "Tidy lib/other/area.ts", detail: "d", recommendation: "Tidy lib/other/area.ts" });
    const queued = listImprovementTasks("queued").filter((task) => task.projectId === PROJECT);
    expect(groupTasks(queued).map((batch) => [batch.areas, batch.tasks.length])).toEqual([
      [["lib/git-runtime"], 4],
      [["lib/git-runtime"], 1],
      [["lib/other/area"], 1]
    ]);

    const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "r", alreadyRunning: false }));
    const result = await dispatchProject(PROJECT, { planRunner: plan, startAgent });
    expect(result).toMatchObject({ status: "dispatched", also: [expect.objectContaining({ plan: "approved" })] });

    const sessions = listSessionsForProject(PROJECT).filter((session) => session.dispatchedTaskIds?.length);
    expect(sessions.map((session) => session.areas)).toEqual([["lib/git-runtime"], ["lib/other/area"]]);
    expect(getWaitingBatches(PROJECT)).toEqual([
      expect.objectContaining({ title: "Fix five in lib/git-runtime.ts", areas: ["lib/git-runtime"], reason: expect.stringContaining("Changes lib/git-runtime") })
    ]);
    // The waiting batch's tasks stay queued for a later pass.
    expect(getSessionById(sessions[0].id)?.dispatchedTaskIds).toHaveLength(4);
  });
});
