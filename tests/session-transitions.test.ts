import { describe, expect, it } from "vitest";

import { createSession, listImprovementTasks, setSessionPlan, transitionSessionStatus } from "../lib/mock-db";

describe("session transitions", () => {
  it("creates reflection and improvement tasks when session completes", () => {
    const beforeCount = listImprovementTasks("all").length;

    const session = createSession({
      projectId: "p-recursive-core",
      userId: "u-admin",
      agentId: "a-fullstack",
      initialPrompt: "Implement test transition flow"
    });

    setSessionPlan(session.id, "1. Plan created");
    const updated = transitionSessionStatus(session.id, "completed");

    expect(updated?.status).toBe("completed");
    expect(updated?.reflectionData).toContain("What went well");

    const afterCount = listImprovementTasks("all").length;
    expect(afterCount).toBe(beforeCount + 1);
  });
});
