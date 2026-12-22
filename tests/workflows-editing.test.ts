import { beforeEach, describe, expect, it, vi } from "vitest";

const cookieStore = new Map<string, string>();

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: (name: string) => (cookieStore.has(name) ? { name, value: cookieStore.get(name)! } : undefined),
    set: (name: string, value: string) => void cookieStore.set(name, value),
    delete: (name: string) => void cookieStore.delete(name)
  }))
}));

import { cancelRunAction, saveWorkflowGraphAction, saveWorkflowSettingsAction } from "@/app/(workspace)/projects/[projectId]/workflows/actions";
import { GET } from "@/app/api/projects/[projectId]/workflows/stream/route";
import { controlFlowOutcome } from "@/lib/actions/run-action";
import { loginWithInternalOAuth } from "@/lib/auth";
import { answerDecision } from "@/lib/autonomy/decisions";
import { listAttentionItems } from "@/lib/mock-db";
import { startRun } from "@/lib/workflows/engine";
import { getDefinition, getRun } from "@/lib/workflows/store";
import { PROJECT } from "./autonomy-helpers";

async function signInAs(account: "admin" | "power" | "dev") {
  cookieStore.clear();
  expect(await loginWithInternalOAuth(account, account)).toBeTruthy();
}

function form(values: Record<string, string>) {
  const data = new FormData();
  for (const [key, value] of Object.entries({ projectId: PROJECT, ...values })) data.set(key, value);
  return data;
}

const run = (action: (data: FormData) => Promise<void>, data: FormData) =>
  action(data).then(
    () => undefined,
    (error: unknown) => controlFlowOutcome(error)?.redirectTo
  );

const delivery = () => getDefinition(PROJECT, "change-delivery")!;

beforeEach(() => cookieStore.clear());

describe("changing workflows", () => {
  it("saves limits and budgets as a new version", async () => {
    await signInAs("admin");
    await run(saveWorkflowSettingsAction, form({ templateKey: "change-delivery", enabled: "on", budgetUsd: "20", "limit:acceptance": "3" }));
    expect(delivery()).toMatchObject({ budgetUsd: 20, version: 2 });
    expect(delivery().steps.find((step) => step.id === "acceptance")?.loop?.request_changes?.limit).toBe(3);
  });

  it("asks a person before a review is removed, and applies it only on approval", async () => {
    await signInAs("admin");
    const current = delivery();
    const steps = current.steps.filter((step) => step.id !== "security_review").map((step) => ({ ...step, needs: step.needs.filter((need) => need !== "security_review") }));
    await run(saveWorkflowGraphAction, form({ templateKey: "change-delivery", graph: JSON.stringify({ steps, triggers: current.triggers }) }));
    expect(delivery().steps.map((step) => step.id)).toContain("security_review");
    const [decision] = listAttentionItems({ status: "open" }).filter((item) => item.kind === "decision" && item.decision?.action.type === "workflow_change");
    expect(decision.detail).toContain("Security review");
    await answerDecision({ itemId: decision.id, user: { id: "u-admin", role: "admin" }, optionId: "approve" });
    expect(delivery().steps.map((step) => step.id)).not.toContain("security_review");
  });

  it("refuses an invalid graph and keeps graph editing to administrators", async () => {
    await signInAs("admin");
    await run(saveWorkflowGraphAction, form({ templateKey: "change-delivery", graph: '{"steps":[null],"triggers":[]}' }));
    expect(delivery().version).toBe(1);
    await signInAs("power");
    await run(saveWorkflowGraphAction, form({ templateKey: "change-delivery", graph: JSON.stringify({ steps: delivery().steps, triggers: [] }) }));
    expect(delivery().version).toBe(1);
  });

  it("authorises inside the actions and the stream", async () => {
    const started = startRun({ definition: getDefinition(PROJECT, "new-feature")!, trigger: { kind: "manual", key: "x" }, title: "x" }).run;
    const stream = () => GET(new Request("http://test/stream", { signal: AbortSignal.timeout(50) }), { params: Promise.resolve({ projectId: PROJECT }) });
    expect((await stream()).status).toBe(401);
    expect(await run(cancelRunAction, form({ runId: started.id }))).toBeTruthy();
    expect(getRun(started.id)?.status).toBe("running");

    await signInAs("dev");
    await run(saveWorkflowSettingsAction, form({ templateKey: "change-delivery" }));
    await run(cancelRunAction, form({ runId: started.id }));
    expect(delivery().version).toBe(1);
    expect(getRun(started.id)?.status).toBe("running");

    await signInAs("admin");
    const response = await stream();
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = response.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain('"templateKey":"new-feature"');
    await reader.cancel();
    await run(cancelRunAction, form({ runId: started.id }));
    expect(getRun(started.id)?.status).toBe("cancelled");
  });
});
