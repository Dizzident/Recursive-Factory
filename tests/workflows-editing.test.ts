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
import { loadPolicy } from "@/lib/autonomy/policy-store";
import { answerDecision } from "@/lib/autonomy/decisions";
import { listAttentionItems, listProjectsForUser, listUsers, updateUserRole } from "@/lib/mock-db";
import * as access from "@/lib/playbooks/access";
import { changeWorkflow } from "@/lib/workflows/editing";
import type { WorkflowPatch } from "@/lib/workflows/editing";
import { startRun } from "@/lib/workflows/engine";
import { getDefinition, getRun } from "@/lib/workflows/store";
import type { StepDefinition, WorkflowDefinition } from "@/lib/workflows/types";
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

  it("needs another administrator than the one who asked", async () => {
    await answerAll();
    const answer = (id: string, role: "admin" | "power_user" | "standard", optionId = "approve") => answerDecision({ itemId: openChanges()[0].id, user: { id, role }, optionId });
    const ask = () => changeWorkflow(PROJECT, "change-delivery", { retryLimits: { acceptance: 2 } }, "u-admin");

    ask();
    updateUserRole("u-power", "admin");
    try {
      expect(await answer("u-admin", "admin")).toMatchObject({ ok: false, error: "forbidden" });
      expect(await answer("u-standard", "standard")).toMatchObject({ ok: false, error: "forbidden" });
      expect(await answer("u-power", "admin")).toMatchObject({ ok: true });
      expect(delivery().steps.find((step) => step.id === "acceptance")?.loop?.request_changes?.limit).toBe(2);
    } finally {
      updateUserRole("u-power", "power_user");
    }

    // No other administrator: it is the requester's own decision. Nobody below administrator may approve.
    changeWorkflow(PROJECT, "change-delivery", { retryLimits: { acceptance: 4 } }, "u-admin");
    expect(await answer("u-power", "power_user")).toMatchObject({ ok: false, error: "forbidden" });
    expect(await answer("u-admin", "admin")).toMatchObject({ ok: true });
    expect(delivery().steps.find((step) => step.id === "acceptance")?.loop?.request_changes?.limit).toBe(4);
  });

  it("does not apply an approval given for an older version", async () => {
    await signInAs("admin");
    await answerAll();
    const current = delivery();
    await run(saveWorkflowGraphAction, form({ templateKey: "change-delivery", graph: JSON.stringify({ steps: edit(current.steps, "develop", { join: true }), triggers: current.triggers }) }));
    const [decision] = openChanges();
    await run(saveWorkflowSettingsAction, form({ templateKey: "change-delivery", enabled: "on", budgetUsd: "15" }));
    await answerDecision({ itemId: decision.id, user: { id: "u-admin", role: "admin" }, optionId: "approve" });
    expect(delivery()).toMatchObject({ budgetUsd: 15, version: current.version + 1 });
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


  const spendLimit = () => Math.min(loadPolicy(PROJECT).rules.spend.dailyUsd, loadPolicy(PROJECT).rules.spend.monthlyUsd);
  const approveLast = () => answerDecision({ itemId: openChanges()[0].id, user: { id: "u-admin", role: "admin" }, optionId: "approve" });

  // One case per row of the table in docs/WORKFLOWS.md, for both protected workflows.
  type Definition = WorkflowDefinition;
  const graph = (definition: Definition) => ({ steps: definition.steps, triggers: definition.triggers });
  const rows: Array<[string, "asked" | "saved", (definition: Definition) => WorkflowPatch]> = [
    ["removing a step", "asked", (d) => ({ steps: without(d.steps, d.steps.find((entry) => entry.guard)!.id) })],
    ["reordering the listing", "asked", (d) => ({ steps: [d.steps[1], d.steps[0], ...d.steps.slice(2)] })],
    ["reordering dependencies", "asked", (d) => ({ steps: edit(d.steps, d.steps.at(-1)!.id, { needs: [d.steps[0].id] }) })],
    ["adding a step", "asked", (d) => ({ steps: [...d.steps, { id: "extra", name: "Extra", role: "checks", kind: "gate", uses: "report", needs: [d.steps[0].id] }] })],
    ["changing a join flag", "asked", (d) => ({ steps: edit(d.steps, d.steps[1].id, { join: !d.steps[1].join }) })],
    ["switching off", "asked", () => ({ enabled: false })],
    ["changing triggers", "asked", (d) => ({ triggers: [...graph(d).triggers, { kind: "cron", cron: "0 3 * * *" }] })],
    ["a budget within the spend limits", "saved", () => ({ budgetUsd: spendLimit() })],
    ["a budget above the spend limits", "asked", () => ({ budgetUsd: spendLimit() + 1 })],
    ["step names", "saved", (d) => ({ steps: d.steps.map((entry) => ({ ...entry, name: `${entry.name}.` })) })]
  ];

  describe.each(["change-delivery", "release"])("%s edits", (templateKey) => {
    it.each(rows)("%s: %s", async (_row, expected, patch) => {
      await answerAll();
      changeWorkflow(PROJECT, templateKey, { enabled: true }, "u-admin");
      const current = getDefinition(PROJECT, templateKey)!;
      expect(changeWorkflow(PROJECT, templateKey, patch(current), "u-admin").status).toBe(expected);
      expect(getDefinition(PROJECT, templateKey)!.version).toBe(current.version + (expected === "saved" ? 1 : 0));
      await answerAll();
    });
  });

  it("asks about retry limits", async () => {
    await answerAll();
    const current = delivery();
    expect(changeWorkflow(PROJECT, "change-delivery", { retryLimits: { acceptance: 3 } }, "u-admin").status).toBe("asked");
    expect(delivery().version).toBe(current.version);
    await approveLast();
    expect(delivery().steps.find((step) => step.id === "acceptance")?.loop?.request_changes?.limit).toBe(3);
  });

  it("switches a workflow on at once", async () => {
    await answerAll();
    expect(changeWorkflow(PROJECT, "change-delivery", { enabled: false }, "u-admin").status).toBe("asked");
    await approveLast();
    expect(changeWorkflow(PROJECT, "change-delivery", { enabled: true }, "u-admin").status).toBe("saved");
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
