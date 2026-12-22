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
import { listAttentionItems, listProjectsForUser, listUsers } from "@/lib/mock-db";
import * as access from "@/lib/playbooks/access";
import { changeWorkflow } from "@/lib/workflows/editing";
import { startRun } from "@/lib/workflows/engine";
import { getDefinition, getRun } from "@/lib/workflows/store";
import type { StepDefinition } from "@/lib/workflows/types";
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

const openChanges = () => listAttentionItems({ status: "open" }).filter((item) => item.kind === "decision" && item.decision?.action.type === "workflow_change");
const answerAll = async () => {
  for (const item of openChanges()) await answerDecision({ itemId: item.id, user: { id: "u-admin", role: "admin" }, optionId: "reject" });
};

const edit = (steps: StepDefinition[], id: string, patch: Partial<StepDefinition>) => steps.map((step) => (step.id === id ? { ...step, ...patch } : step));

const without = (steps: StepDefinition[], id: string) => steps.filter((step) => step.id !== id).map((step) => ({ ...step, needs: step.needs.filter((need) => need !== id) }));

const bypasses: Array<[string, string, (steps: StepDefinition[]) => StepDefinition[]]> = [
  ["a release without its security review", "release", (steps) => without(steps, "security_release")],
  ["join on approval", "change-delivery", (steps) => edit(steps, "approval", { join: true })],
  ["join on the developer step", "change-delivery", (steps) => edit(steps, "develop", { join: true })],
  ["join on merge in a release", "release", (steps) => edit(steps, "merge", { join: true })],
  ["a release gate that no longer joins", "release", (steps) => edit(steps, "release_gate", { join: false })],
  ["a second acceptance step", "change-delivery", (steps) => [...steps, { ...steps.find((step) => step.id === "acceptance")!, id: "early_acceptance", needs: ["checks"] }]],
  [
    "a review rewired behind another",
    "change-delivery",
    (steps) => edit(edit(steps, "security_review", { needs: ["checks", "architect_review"] }), "acceptance", { needs: ["security_review", "quality_review"] })
  ],
  [
    "acceptance rewired through an in-between step",
    "change-delivery",
    (steps) => [
      ...edit(steps, "acceptance", { needs: ["between"] }),
      { id: "between", name: "In between", role: "checks", kind: "gate", uses: "join", needs: ["architect_review", "security_review", "quality_review"], join: true }
    ]
  ]
];

describe("changing workflows", () => {
  it.each(bypasses)("asks a person about %s", async (_name, templateKey, change) => {
    await signInAs("admin");
    await answerAll();
    const current = getDefinition(PROJECT, templateKey)!;
    await run(saveWorkflowGraphAction, form({ templateKey, graph: JSON.stringify({ steps: change(current.steps), triggers: current.triggers }) }));
    expect(openChanges()).toHaveLength(1);
    expect(getDefinition(PROJECT, templateKey)!.version).toBe(current.version);
    await answerAll();
  });

  it("lets only those who could make the edit approve it", async () => {
    await signInAs("admin");
    await answerAll();
    const approveAs = async (id: string, role: "standard" | "power_user") => answerDecision({ itemId: openChanges()[0].id, user: { id, role }, optionId: "approve" });

    const current = delivery();
    await run(saveWorkflowGraphAction, form({ templateKey: "change-delivery", graph: JSON.stringify({ steps: without(current.steps, "security_review"), triggers: current.triggers }) }));
    for (const [id, role] of [["u-standard", "standard"], ["u-power", "power_user"]] as const) {
      expect(await approveAs(id, role)).toMatchObject({ ok: false, error: "forbidden" });
    }
    await answerAll();

    await run(saveWorkflowSettingsAction, form({ templateKey: "change-delivery" }));
    expect(await approveAs("u-standard", "standard")).toMatchObject({ ok: false, error: "forbidden" });
    expect(delivery()).toMatchObject({ enabled: true, version: current.version });
    expect(await approveAs("u-power", "power_user")).toMatchObject({ ok: true });
    expect(delivery().enabled).toBe(false);
    changeWorkflow(PROJECT, "change-delivery", { enabled: true }, "u-admin");
  });

  it("does not apply an approval given for an older version", async () => {
    await signInAs("admin");
    await answerAll();
    const current = delivery();
    await run(saveWorkflowGraphAction, form({ templateKey: "change-delivery", graph: JSON.stringify({ steps: edit(current.steps, "develop", { join: true }), triggers: current.triggers }) }));
    const [decision] = openChanges();
    await run(saveWorkflowSettingsAction, form({ templateKey: "change-delivery", enabled: "on", budgetUsd: "30" }));
    await answerDecision({ itemId: decision.id, user: { id: "u-admin", role: "admin" }, optionId: "approve" });
    expect(delivery()).toMatchObject({ budgetUsd: 30, version: current.version + 1 });
    expect(delivery().steps.find((step) => step.id === "develop")?.join).toBeUndefined();
  });

  it("refuses budgets and retry limits that are not numbers or out of range", async () => {
    await signInAs("admin");
    const { version } = delivery();
    for (const budgetUsd of [Number.NaN, -1, 0, 0.4, 501, Number.POSITIVE_INFINITY]) {
      expect(changeWorkflow(PROJECT, "change-delivery", { budgetUsd }, "u-admin").status).toBe("invalid");
    }
    for (const limit of [Number.NaN, -1, 11, 1.5]) {
      expect(changeWorkflow(PROJECT, "change-delivery", { retryLimits: { acceptance: limit } }, "u-admin").status).toBe("invalid");
    }
    for (const values of [{ budgetUsd: "lots" }, { budgetUsd: "-5" }, { "limit:acceptance": "many" }, { "limit:acceptance": "99" }] as Array<Record<string, string>>) {
      await run(saveWorkflowSettingsAction, form({ templateKey: "change-delivery", enabled: "on", ...values }));
    }
    expect(delivery().version).toBe(version);
  });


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

  it("closes an open stream when the person loses access", async () => {
    await signInAs("admin");
    const response = await GET(new Request("http://test/stream"), { params: Promise.resolve({ projectId: PROJECT }) });
    const reader = response.body!.getReader();
    expect((await reader.read()).done).toBe(false);
    const revoked = vi.spyOn(access, "canAccessPlaybookProject").mockReturnValue(false);
    try {
      expect((await reader.read()).done).toBe(true);
    } finally {
      revoked.mockRestore();
    }
  });

  it("lists only accessible projects for the dashboard", () => {
    for (const user of listUsers()) {
      for (const project of listProjectsForUser(user.id)) expect(access.canAccessPlaybookProject(user, project.id)).toBe(true);
    }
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
