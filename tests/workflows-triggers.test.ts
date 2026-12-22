import { beforeEach, describe, expect, it } from "vitest";

import { emitDispatchEvent } from "@/lib/dispatch/events";
import { createFeedbackRecord } from "@/lib/mock-db";
import { startWorkflowController } from "@/lib/workflows/controller";
import { installWorkflowTemplates } from "@/lib/workflows/resume";
import { emitWorkflowSignal } from "@/lib/workflows/signals";
import { getDefinition, listRuns, saveDefinition } from "@/lib/workflows/store";
import { startFromTrigger, triggerFromDispatchEvent, triggerFromSignal } from "@/lib/workflows/triggers";
import type { TriggerDefinition } from "@/lib/workflows/types";
import { PROJECT } from "./autonomy-helpers";

function slotWorkflow(templateKey: string, triggers: TriggerDefinition[]) {
  const saved = saveDefinition(
    { ...getDefinition(PROJECT, templateKey)!, enabled: true, triggers, steps: [{ id: "a", name: "A", role: "a", kind: "gate", uses: "report", needs: [] }] },
    "test",
    "test"
  );
  if (!saved.ok) throw new Error(saved.errors.join(" "));
  return saved.value;
}

const runsOf = (templateKey: string) => listRuns(PROJECT).filter((run) => run.templateKey === templateKey);

beforeEach(() => {
  installWorkflowTemplates();
});

describe("triggers", () => {
  it("installs disabled templates that never start by themselves, without overwriting edits", () => {
    expect(getDefinition(PROJECT, "release")?.enabled).toBe(false);
    expect(triggerFromSignal({ kind: "integration_ready", projectId: PROJECT, head: "abc" })).toEqual([]);
    slotWorkflow("release", [{ kind: "manual" }]);
    expect(installWorkflowTemplates()).toBe(0);
    expect(getDefinition(PROJECT, "release")?.steps).toHaveLength(1);
  });

  it("starts one run per occurrence for events, findings, completions and by hand", async () => {
    slotWorkflow("release", [{ kind: "event", event: "integration_ready" }]);
    slotWorkflow("incident", [{ kind: "finding", severity: "critical", findingKind: "attention" }, { kind: "workflow", templateKey: "release", status: "failed" }]);
    slotWorkflow("new-feature", [{ kind: "manual" }]);
    slotWorkflow("process-improvement", [{ kind: "event", event: "session_ended" }]);

    triggerFromSignal({ kind: "integration_ready", projectId: PROJECT, head: "abc" });
    await new Promise((resolve) => setImmediate(resolve));
    triggerFromSignal({ kind: "integration_ready", projectId: PROJECT, head: "abc" });
    expect(runsOf("release")).toHaveLength(1);

    triggerFromSignal({ kind: "finding", projectId: PROJECT, runId: "r", severity: "warning", findingKind: "attention", title: "Slow" });
    expect(runsOf("incident")).toHaveLength(0);
    triggerFromSignal({ kind: "finding", projectId: PROJECT, runId: "r", severity: "critical", findingKind: "attention", title: "Down" });
    triggerFromSignal({ kind: "finding", projectId: PROJECT, runId: "r", severity: "critical", findingKind: "attention", title: "Down" });
    expect(runsOf("incident")).toHaveLength(1);
    await new Promise((resolve) => setImmediate(resolve));
    triggerFromSignal({ kind: "workflow_finished", projectId: PROJECT, workflowRunId: runsOf("release")[0].id, templateKey: "release", status: "failed" });
    expect(runsOf("incident")).toHaveLength(2);

    triggerFromDispatchEvent({ projectId: PROJECT, kind: "session_ended" });
    expect(runsOf("process-improvement")).toHaveLength(1);

    const manual = getDefinition(PROJECT, "new-feature")!;
    startFromTrigger(manual, "manual", "one");
    startFromTrigger(manual, "manual", "one");
    startFromTrigger(manual, "manual", "two");
    expect(runsOf("new-feature")).toHaveLength(2);
  });

  it("follows signals once the controller runs", async () => {
    slotWorkflow("feedback-to-work", [{ kind: "event", event: "feedback" }]);
    slotWorkflow("process-improvement", [{ kind: "event", event: "tasks_queued" }]);

    const stop = startWorkflowController();
    createFeedbackRecord({ userId: "u-admin", projectId: PROJECT, rating: "bad", comment: "Broken", subjectType: "page", subjectId: "/x" } as never);
    emitDispatchEvent(PROJECT, "tasks_queued");
    emitWorkflowSignal({ kind: "feedback", projectId: PROJECT, feedbackId: "none" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    stop();
    expect(runsOf("feedback-to-work").length).toBeGreaterThan(0);
    expect(runsOf("process-improvement")).toHaveLength(1);
  });

});
