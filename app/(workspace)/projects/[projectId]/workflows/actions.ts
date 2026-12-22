"use server";

import { redirect } from "next/navigation";

import { requireProjectAccess } from "@/lib/access-control";
import { runLoggedAction } from "@/lib/actions/run-action";
import { getLogger } from "@/lib/logging/logger";
import { canManagePlaybooks } from "@/lib/playbooks/access";
import { changeWorkflow } from "@/lib/workflows/editing";
import type { ChangeResult, WorkflowPatch } from "@/lib/workflows/editing";
import { cancelRun } from "@/lib/workflows/engine";
import { getDefinition, getRun } from "@/lib/workflows/store";
import { startFromTrigger } from "@/lib/workflows/triggers";

const logger = getLogger("action.workflows");

function base(projectId: string) {
  return `/projects/${encodeURIComponent(projectId)}/workflows`;
}

function outcomeQuery(result: ChangeResult): string {
  return result.status === "saved" ? "saved=1" : result.status === "asked" ? "asked=1" : `error=${encodeURIComponent(result.errors.join(" ").slice(0, 300))}`;
}

/** Project access for everything; changing or running workflows needs an administrator or power user. */
async function manager(projectId: string, setMeta: (meta: Record<string, unknown>) => void) {
  const actor = await requireProjectAccess(projectId);
  setMeta({ userId: actor.id });
  if (!canManagePlaybooks(actor)) {
    setMeta({ rejected: "forbidden" });
    redirect(`${base(projectId)}?error=forbidden`);
  }
  return actor;
}

/** Enable or disable, retry limits and budget. Loosening becomes a decision instead of being applied. */
export async function saveWorkflowSettingsAction(formData: FormData) {
  const projectId = String(formData.get("projectId") || "");
  const templateKey = String(formData.get("templateKey") || "");
  await runLoggedAction(logger, { route: "/projects/[projectId]/workflows#settings", projectId }, async (_log, setMeta) => {
    const actor = await manager(projectId, setMeta);
    const patch: WorkflowPatch = { enabled: formData.get("enabled") === "on" };
    // Passed on as typed: changeWorkflow refuses what is not a number or is out of range.
    const budget = String(formData.get("budgetUsd") ?? "").trim();
    if (budget) patch.budgetUsd = Number(budget);
    const limits: Record<string, number> = {};
    for (const [key, value] of formData.entries()) {
      if (key.startsWith("limit:") && String(value).trim() !== "") limits[key.slice(6)] = Number(value);
    }
    patch.retryLimits = limits;
    const result = changeWorkflow(projectId, templateKey, patch, actor.id);
    setMeta({ templateKey, result: result.status });
    redirect(`${base(projectId)}?${outcomeQuery(result)}`);
  });
}

/** Editing the graph itself is an administrator's action. */
export async function saveWorkflowGraphAction(formData: FormData) {
  const projectId = String(formData.get("projectId") || "");
  const templateKey = String(formData.get("templateKey") || "");
  await runLoggedAction(logger, { route: "/projects/[projectId]/workflows#graph", projectId }, async (_log, setMeta) => {
    const actor = await requireProjectAccess(projectId);
    setMeta({ userId: actor.id });
    if (actor.role !== "admin") {
      setMeta({ rejected: "forbidden" });
      redirect(`${base(projectId)}?error=forbidden`);
    }
    let parsed: { steps?: unknown; triggers?: unknown };
    try {
      parsed = JSON.parse(String(formData.get("graph") || ""));
    } catch {
      redirect(`${base(projectId)}?error=invalid_json`);
    }
    const shaped =
      Array.isArray(parsed.steps) &&
      parsed.steps.every((step) => step && typeof step === "object" && Array.isArray((step as { needs?: unknown }).needs)) &&
      Array.isArray(parsed.triggers) &&
      parsed.triggers.every((trigger) => trigger && typeof trigger === "object");
    if (!shaped) redirect(`${base(projectId)}?error=invalid_graph`);
    const result = changeWorkflow(projectId, templateKey, { steps: parsed.steps, triggers: parsed.triggers } as WorkflowPatch, actor.id);
    setMeta({ templateKey, result: result.status });
    redirect(`${base(projectId)}?${outcomeQuery(result)}`);
  });
}

export async function startWorkflowAction(formData: FormData) {
  const projectId = String(formData.get("projectId") || "");
  const templateKey = String(formData.get("templateKey") || "");
  const text = String(formData.get("description") || "").trim().slice(0, 4000);
  await runLoggedAction(logger, { route: "/projects/[projectId]/workflows#start", projectId }, async (_log, setMeta) => {
    const actor = await manager(projectId, setMeta);
    const definition = getDefinition(projectId, templateKey);
    // Delivery runs come from the dispatcher and from sessions, never from a button.
    if (!definition || templateKey === "change-delivery" || !definition.triggers.some((trigger) => trigger.kind === "manual" || trigger.kind === "cron")) {
      redirect(`${base(projectId)}?error=not_manual`);
    }
    if (templateKey === "new-feature" && !text) redirect(`${base(projectId)}?error=description_required`);
    const run = startFromTrigger(definition, "manual", `manual:${Date.now().toString(36)}`, { text: text || undefined, userId: actor.id });
    if (!run) redirect(`${base(projectId)}?error=not_started`);
    setMeta({ templateKey, runId: run.id });
    redirect(`${base(projectId)}/${run.id}`);
  });
}

export async function cancelRunAction(formData: FormData) {
  const projectId = String(formData.get("projectId") || "");
  const runId = String(formData.get("runId") || "");
  await runLoggedAction(logger, { route: "/projects/[projectId]/workflows/[runId]#cancel", projectId }, async (_log, setMeta) => {
    const actor = await manager(projectId, setMeta);
    // The run must belong to the project the person was authorised for.
    const cancelled = getRun(runId)?.projectId === projectId && cancelRun(runId, actor.id);
    setMeta({ runId, cancelled });
    redirect(`${base(projectId)}/${encodeURIComponent(runId)}`);
  });
}
