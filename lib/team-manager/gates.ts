/**
 * What a person accepted the Team Manager may do by itself, one constant per choice of the approved plan of session
 * s-1410. No setting, environment variable, report field or playbook edit can change these values: they change only by
 * a change to this file.
 *
 * A: resume an interrupted session, retry a failed plan once, re-queue a task that lost its session (runs and spend).
 * B: queue a fix task marked owner-approved from model output.
 * C: file a proposed policy or rule change as a task. It never edits policy.
 * D: change queued tasks' priorities. It closes nothing.
 * E: be the workflow owner of change delivery and incident, and chair the owners' review.
 * F: send a fixed nudge into an idle agent's conversation.
 * G: let untrusted task, session and log text reach a scheduled tool-less Claude call.
 */
export type GateLetter = "A" | "B" | "C" | "D" | "E" | "F" | "G";
export type TeamManagerGates = Readonly<Record<GateLetter, boolean>>;

/** The fail-closed form: it detects and reports, and changes nothing. */
export const NOTHING_ACCEPTED: TeamManagerGates = Object.freeze({ A: false, B: false, C: false, D: false, E: false, F: false, G: false });

/**
 * A person approved the plan of s-1410 on 2026-12-23 19:22 UTC with no conditions; that plan says approving without
 * exclusions accepts A to G (docs/security/change-log.md).
 */
export const TEAM_MANAGER_GATES: TeamManagerGates = Object.freeze({ A: true, B: true, C: true, D: true, E: true, F: true, G: true });

/** Both keys are one template: choice E changes which one a new install gets. */
export const TEAM_MANAGER_KEYS: ReadonlySet<string> = new Set(["team-manager", "team-manager-owner"]);

/** Only the owner key makes it a workflow owner (lib/workflows/templates.ts looks for it). */
export function teamManagerTemplateKey(gates: TeamManagerGates): string {
  return gates.E ? "team-manager-owner" : "team-manager";
}

export const TEAM_MANAGER_TEMPLATE_KEY = teamManagerTemplateKey(TEAM_MANAGER_GATES);
