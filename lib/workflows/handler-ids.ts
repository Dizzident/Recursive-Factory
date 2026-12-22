/** The step handlers a definition may name (lib/workflows/steps). */
export const HANDLER_IDS = [
  "slot", "playbook", "consult", "join", "ask", "report",
  "release_review", "release_outcome", "queue_fix", "tasks_delivered", "dispatch", "clarify", "backlog", "apply_proposals",
  "delivery.plan", "delivery.plan_review", "delivery.approval", "delivery.develop", "delivery.checks", "delivery.owner_review", "delivery.acceptance", "delivery.integrate"
] as const;
