import { describe, expect, it } from "vitest";

import { getDb } from "@/lib/db/connection";
import { createSession, getSessionById, patchImprovementTask, patchSession, createImprovementTaskFromPlaybook, runDataUpgrades } from "@/lib/mock-db";

const PROJECT = "p-recursive-core";

function dispatched(taskId: string) {
  const session = createSession({ projectId: PROJECT, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "Improve" });
  patchSession(session.id, { dispatchedTaskIds: [taskId] });
  return session.id;
}

describe("data upgrade v11", () => {
  it("closes dispatched sessions whose plan was rejected and leaves the others", () => {
    const task = (title: string) => createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: title, title, detail: "d", recommendation: "r" })!;
    const rejected = dispatched(task("rejected").id);
    const planned = task("still planned");
    const alive = dispatched(planned.id);
    patchImprovementTask(planned.id, { status: "testing", dispatchSessionId: alive });
    const manual = createSession({ projectId: PROJECT, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "Mine" }).id;
    getDb().prepare("UPDATE metadata SET value = '10' WHERE key = 'data_schema_version'").run();

    runDataUpgrades();

    expect(getSessionById(rejected)).toMatchObject({ status: "failed" });
    expect(getSessionById(rejected)?.plan).toContain("rejected");
    expect(getSessionById(rejected)?.reflectionStatus).toBeUndefined();
    expect(getSessionById(alive)?.status).toBe("refining");
    expect(getSessionById(manual)?.status).toBe("refining");
  });
});
