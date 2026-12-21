import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { normalizeOverrides, POLICY_PRESETS, resolvePolicy } from "@/lib/autonomy/policy";
import type { ResolvedPolicy } from "@/lib/autonomy/policy";
import { getLogger } from "@/lib/logging/logger";
import { ensureInterventionPolicy, hasProjectAccess, listUsers, saveInterventionPolicy, listAllProjects } from "@/lib/mock-db";
import type { InterventionPolicy, PolicyOverrides, PolicyPreset, User } from "@/lib/types";

const logger = getLogger("autonomy.policy-store");

/** The project's policy (Balanced when none is stored yet) resolved to rules. */
export function loadPolicy(projectId: string): ResolvedPolicy {
  return resolvePolicy(ensureInterventionPolicy(projectId));
}

export function loadStoredPolicy(projectId: string): InterventionPolicy {
  return ensureInterventionPolicy(projectId);
}

/**
 * Changing the policy is a hard stop: only an administrator, or a power user who is a member of the project, may do it
 * directly. Anyone else's change becomes a decision request an authorized person has to answer.
 */
export function canChangePolicy(user: Pick<User, "id" | "role">, projectId: string): boolean {
  return user.role === "admin" || (user.role === "power_user" && hasProjectAccess(user.id, projectId));
}

export function isPolicyPreset(value: unknown): value is PolicyPreset {
  return typeof value === "string" && (POLICY_PRESETS as readonly string[]).includes(value);
}

export interface PolicyChange {
  preset: PolicyPreset;
  overrides: PolicyOverrides;
}

/** Applies a change without an authorization check: callers (the server action, an answered decision) have done theirs. */
export function applyPolicyChange(projectId: string, change: PolicyChange, actorUserId: string): InterventionPolicy {
  const existing = ensureInterventionPolicy(projectId);
  const saved = saveInterventionPolicy({
    ...existing,
    preset: change.preset,
    overrides: normalizeOverrides(change.preset, change.overrides),
    updatedByUserId: actorUserId,
    actingUserId: existing.actingUserId ?? actorUserId
  });
  recordAutopilotEvent({
    projectId,
    actor: actorUserId,
    ruleId: "hard_stop:policy_change",
    kind: "decision_answered",
    summary: `Intervention policy set to ${resolvePolicy(saved).label}.`,
    outcome: "applied"
  });
  logger.info("intervention policy changed", { projectId, userId: actorUserId, label: resolvePolicy(saved).label });
  return saved;
}

/**
 * The user the autopilot acts as when it completes work, so the branch is pushed with a real GitHub connection:
 * the person who last set the policy, otherwise an administrator.
 */
export function autopilotActorUserId(projectId: string): string | undefined {
  const stored = ensureInterventionPolicy(projectId);
  const active = new Map(listUsers().filter((user) => user.active).map((user) => [user.id, user]));
  const candidates = [stored.actingUserId, stored.updatedByUserId].filter((id): id is string => Boolean(id));
  for (const id of candidates) {
    if (active.has(id)) {
      return id;
    }
  }
  return [...active.values()].find((user) => user.role === "admin")?.id;
}

/** Projects the autopilot works on. */
export function listAutopilotProjectIds(): string[] {
  return listAllProjects()
    .filter((project) => project.status === "active")
    .map((project) => project.id);
}
