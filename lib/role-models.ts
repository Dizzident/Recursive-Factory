/**
 * The model and effort of the two roles that are not playbooks: the planner and the builder of a project. Playbooks
 * keep theirs on the playbook. Read when a run starts, so a change reaches every run that starts after it.
 */
import { MODEL_REFUSED, modelRefusedSentence } from "@/lib/claude/models";
import { getLogger } from "@/lib/logging/logger";
import { createAttentionItem, getProjectById, setRoleModelRefused } from "@/lib/mock-db";
import type { ModelChoice, ModelRole } from "@/lib/types";

const logger = getLogger("role-models");

export { MODEL_REFUSED };
export const MODELS_PATH = "/playbooks/models";
export const ROLE_LABELS: Record<ModelRole, string> = { planner: "Planner", builder: "Builder" };

export function modelsPageFor(projectId: string): string {
  return `${MODELS_PATH}?projectId=${encodeURIComponent(projectId)}`;
}

/** Undefined fields mean that no flag is passed, so Claude Code uses its own default. */
export function getRoleModel(projectId: string, role: ModelRole): ModelChoice {
  const stored = getProjectById(projectId)?.roleModels?.[role];
  return { ...(stored?.model ? { model: stored.model } : {}), ...(stored?.effort ? { effort: stored.effort } : {}) };
}

const settingName = (role: ModelRole) => `the ${role} under Playbooks, Models and Effort`;

export function roleModelRefusedReason(role: ModelRole, model: string | undefined): string {
  return modelRefusedSentence(model, settingName(role));
}

/**
 * Why this role starts nothing: Claude refused the model that is set. It holds until a person saves the setting again,
 * the same value included, so a wrong model fails once and not in every session.
 */
export function roleModelHold(projectId: string, role: ModelRole): string | undefined {
  const stored = getProjectById(projectId)?.roleModels?.[role];
  return stored?.refusedAt ? roleModelRefusedReason(role, stored.model) : undefined;
}

/** Claude refused `model` for this role: holds the role and tells a person. A setting changed meanwhile is not held. */
export function noteRoleModelRefused(projectId: string, role: ModelRole, model: string | undefined): void {
  if (!setRoleModelRefused(projectId, role, model)) return;
  logger.warn("a role's model was refused; the role waits for a person", { projectId, role, model });
  createAttentionItem({
    projectId,
    severity: "critical",
    title: refusedTitle(role),
    detail: `${roleModelRefusedReason(role, model)} ${role === "planner" ? "No new plan is written" : "No session is started or resumed"} until then.`,
    recommendation: "Open Models and Effort, choose a model your Claude account can use, and save.",
    link: modelsPageFor(projectId)
  });
}

/** A session is not started: its model was refused before, and nobody has chosen another one yet. */
export class ModelRefusedError extends Error {
  static [Symbol.hasInstance](value: unknown): boolean {
    return value instanceof Object && (value as { code?: unknown }).code === MODEL_REFUSED;
  }
  readonly code = MODEL_REFUSED;
}

export function refusedTitle(role: ModelRole): string {
  return `The ${role}'s model cannot be used`;
}
