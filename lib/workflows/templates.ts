/**
 * The workflows that ship with the app. A project gets a copy it may edit; removing or bypassing a review or a gate
 * in delivery or release is a policy loosening (lib/workflows/loosening.ts). Changing this file needs a person
 * (diffHardStopPaths in lib/playbooks/owner-review.ts).
 */
import { TEAM_MANAGER_TEMPLATE_KEY } from "@/lib/team-manager/gates";
import type { StepDefinition, TriggerDefinition, WorkflowDefinition } from "@/lib/workflows/types";

export type WorkflowTemplate = Pick<WorkflowDefinition, "templateKey" | "name" | "description" | "ownerRoles" | "steps" | "triggers" | "budgetUsd" | "enabled">;

const TEAM_OWNERS = ["team-manager-owner", "architect-owner"];

function playbookStep(id: string, templateKey: string, name: string, extra: Partial<StepDefinition> = {}): StepDefinition {
  return { id, name, role: name, kind: "playbook", uses: "playbook", params: { templateKey }, needs: [], ...extra };
}

export const DAILY_CYCLE = "daily-cycle";
export const CHANGE_DELIVERY = "change-delivery";
export const OWNERS_REVIEW = "owners-review";

const dailyInputs = ["log_monitor", "cost_monitor", "deployment_check", "security_audit", "feedback_triage", "team_manager"];

const dailyCycle: WorkflowTemplate = {
  templateKey: DAILY_CYCLE,
  name: "Daily cycle",
  description: "The monitors, the security audit and feedback triage, then the Playbook Reviewer grades them and the Daily Orchestrator reports.",
  enabled: true,
  ownerRoles: ["daily-orchestrator"],
  triggers: [{ kind: "cron", cron: "0 6 * * *" }],
  budgetUsd: 6,
  steps: [
    playbookStep("log_monitor", "log-monitor", "Log Monitor"),
    playbookStep("cost_monitor", "cost-monitor", "Cost Monitor"),
    playbookStep("deployment_check", "deployment-check", "Deployment Check"),
    playbookStep("security_audit", "security-owner", "Security audit"),
    playbookStep("feedback_triage", "feedback-triage", "Feedback Triage"),
    playbookStep("team_manager", TEAM_MANAGER_TEMPLATE_KEY, "Team Manager pass", { role: "Team Manager" }),
    playbookStep("reviewer", "playbook-reviewer", "Playbook Reviewer", { needs: dailyInputs, join: true }),
    playbookStep("digest", "daily-orchestrator", "Daily Orchestrator digest", { needs: [...dailyInputs, "reviewer"], join: true })
  ]
};

const manual: TriggerDefinition[] = [{ kind: "manual" }];

function ownerReview(id: string, name: string, templateKey: string, needs: string[], extra: Partial<StepDefinition> = {}): StepDefinition {
  return { id, name, role: name, kind: "owner", uses: "delivery.owner_review", params: { templateKey }, needs, guard: true, ...extra };
}

const changeDelivery: WorkflowTemplate = {
  templateKey: CHANGE_DELIVERY,
  name: "Change delivery",
  description: "Plan, owner plan review, approval, developer session, checks, owner reviews, acceptance and integration of one batch of work.",
  enabled: true,
  ownerRoles: TEAM_OWNERS,
  triggers: manual,
  budgetUsd: 60,
  steps: [
    { id: "plan", name: "Plan", role: "developer", kind: "session", uses: "delivery.plan", needs: [] },
    { id: "plan_review", name: "Design and plan review", role: "Architect", kind: "owner", uses: "delivery.plan_review", needs: ["plan"], guard: true },
    { id: "approval", name: "Plan approval", role: "policy", kind: "decision", uses: "delivery.approval", needs: ["plan_review"], guard: true },
    { id: "develop", name: "Developer session", role: "developer", kind: "session", uses: "delivery.develop", needs: ["approval"] },
    { id: "checks", name: "Finished-work checks", role: "checks", kind: "gate", uses: "delivery.checks", needs: ["develop"], guard: true },
    ownerReview("architect_review", "Architect review", "architect-owner", ["checks"]),
    ownerReview("security_review", "Security review", "security-owner", ["checks"]),
    ownerReview("ux_review", "UX review", "ux-designer-owner", ["checks"]),
    ownerReview("quality_manager_review", "Quality review", "quality-manager-owner", ["checks"]),
    ownerReview("quality_review", "Other owners' review", "*others", ["checks"]),
    {
      id: "acceptance",
      name: "Acceptance",
      role: "policy",
      kind: "decision",
      uses: "delivery.acceptance",
      needs: ["architect_review", "security_review", "ux_review", "quality_manager_review", "quality_review"],
      join: true,
      guard: true,
      loop: { request_changes: { to: "develop", limit: 10 } }
    },
    { id: "integrate", name: "Integrate", role: "merge", kind: "action", uses: "delivery.integrate", needs: ["acceptance"] },
    { id: "report", name: "Report", role: "Team Manager", kind: "action", uses: "report", needs: ["integrate"] }
  ]
};

const slot = (id: string, name: string, role: string, needs: string[], reason: string): StepDefinition => ({ id, name, role, kind: "gate", uses: "slot", needs, slot: reason });

const feedbackToWork: WorkflowTemplate = {
  templateKey: "feedback-to-work",
  name: "Feedback to work",
  description: "Triage new feedback, consult the Architect about where it belongs, queue the tasks and dispatch them.",
  enabled: false,
  ownerRoles: ["architect-owner"],
  triggers: [{ kind: "event", event: "feedback" }, ...manual],
  budgetUsd: 4,
  steps: [
    playbookStep("triage", "feedback-triage", "Feedback Triage"),
    {
      id: "consult",
      name: "Architect consult",
      role: "Architect",
      kind: "owner",
      uses: "consult",
      params: { templateKey: "architect-owner", question: "Which part of the code do these triaged items concern, and do SPEC.md or a design document need to change?" },
      needs: ["triage"]
    },
    { id: "dispatch", name: "Queue and dispatch", role: "developer", kind: "action", uses: "dispatch", needs: ["consult"] },
    { id: "report", name: "Report", role: "Architect", kind: "action", uses: "report", needs: ["dispatch"] }
  ]
};

const release: WorkflowTemplate = {
  templateKey: "release",
  name: "Release",
  description: "Reviews the combined work on rf/integration, asks you to merge and deploy it, then checks the deployment.",
  enabled: false,
  ownerRoles: ["quality-manager-owner", "architect-owner"],
  triggers: [{ kind: "event", event: "integration_ready" }, ...manual],
  budgetUsd: 6,
  steps: [
    slot("qa_journeys", "QA journey suite", "Quality Manager", [], "No preview environment or journey suite exists yet."),
    { id: "architect_release", name: "Architect release review", role: "Architect", kind: "owner", uses: "release_review", params: { templateKey: "architect-owner" }, needs: ["qa_journeys"], guard: true },
    { id: "security_release", name: "Security release review", role: "Security", kind: "owner", uses: "release_review", params: { templateKey: "security-owner" }, needs: ["qa_journeys"], guard: true },
    {
      id: "quality_release",
      name: "Quality Manager release review",
      role: "Quality Manager",
      kind: "owner",
      uses: "release_review",
      params: {
        templateKey: "quality-manager-owner",
        question:
          "Release review: check each user journey you own against the combined work on rf/integration, from the code and the tests only (you run nothing and see no rendered page). May it go to the main branch?"
      },
      needs: ["qa_journeys"],
      guard: true
    },
    { id: "release_gate", name: "Release reviews", role: "Quality Manager", kind: "gate", uses: "join", needs: ["architect_release", "security_release", "quality_release"], join: true, guard: true },
    { id: "merge", name: "Merge to the main branch", role: "merge", kind: "decision", uses: "ask", params: { topic: "merge" }, needs: ["release_gate"], guard: true },
    { id: "deploy", name: "Deploy by the operator", role: "release", kind: "decision", uses: "ask", params: { topic: "deploy" }, needs: ["merge"], guard: true },
    playbookStep("post_deploy", "deployment-check", "Post-deploy check", { needs: ["deploy"], guard: true, params: { templateKey: "deployment-check", failOnFailing: "true" } }),
    { id: "report", name: "Report or roll back", role: "release", kind: "action", uses: "release_outcome", needs: ["post_deploy"], join: true }
  ]
};

const incident: WorkflowTemplate = {
  templateKey: "incident",
  name: "Incident",
  description: "Investigates a critical finding, fixes it through change delivery at top priority, verifies and writes it up.",
  enabled: false,
  ownerRoles: TEAM_OWNERS,
  triggers: [{ kind: "finding", severity: "critical", findingKind: "attention" }, { kind: "workflow", templateKey: "release", status: "failed" }, ...manual],
  budgetUsd: 6,
  steps: [
    playbookStep("triage", "log-monitor", "Triage and investigation"),
    { id: "security", name: "Security assessment", role: "Security", kind: "owner", uses: "consult", params: { templateKey: "security-owner", question: "Is this incident security related, and what must be contained first?", onlyWhen: "security" }, needs: ["triage"] },
    { id: "fix", name: "Urgent fix", role: "developer", kind: "action", uses: "queue_fix", params: { priority: "100" }, needs: ["security"], join: true },
    { id: "verify", name: "Verify the fix", role: "checks", kind: "gate", uses: "tasks_delivered", needs: ["fix"] },
    slot("policy", "Operating policy proposal", "Team Manager", ["verify"], "docs/operations belongs to the Team Manager, which is added by its own work."),
    { id: "report", name: "Write-up", role: "Team Manager", kind: "action", uses: "report", needs: ["policy"] }
  ]
};

const newFeature: WorkflowTemplate = {
  templateKey: "new-feature",
  name: "New feature",
  description: "From your description: the Architect designs it, tasks are queued and delivered, then released.",
  enabled: false,
  ownerRoles: ["architect-owner"],
  triggers: manual,
  budgetUsd: 10,
  steps: [
    { id: "design", name: "Architect design", role: "Architect", kind: "owner", uses: "consult", params: { templateKey: "architect-owner", question: "Design this feature: what SPEC.md and the design documents must say, and the tasks in dependency order." }, needs: [] },
    { id: "clarify", name: "Clarify if ambiguous", role: "policy", kind: "decision", uses: "clarify", needs: ["design"] },
    { id: "tasks", name: "Queue the tasks", role: "developer", kind: "action", uses: "queue_fix", params: { priority: "50" }, needs: ["clarify"] },
    { id: "delivery", name: "Change delivery", role: "developer", kind: "gate", uses: "tasks_delivered", needs: ["tasks"] },
    slot("journeys", "Journey tests", "Quality Manager", ["delivery"], "The Quality Manager is added by its own work."),
    { id: "report", name: "Report", role: "Architect", kind: "action", uses: "report", needs: ["journeys"] }
  ]
};

const processImprovement: WorkflowTemplate = {
  templateKey: "process-improvement",
  name: "Process improvement",
  description: "When playbook proposals pile up: rank them, grade, apply what the policy allows and verify on later runs.",
  enabled: false,
  ownerRoles: ["playbook-reviewer"],
  triggers: [{ kind: "cron", cron: "0 8 * * 1" }, ...manual],
  budgetUsd: 3,
  steps: [
    { id: "backlog", name: "Rank the backlog", role: "Playbook Reviewer", kind: "gate", uses: "backlog", params: { threshold: "3" }, needs: [] },
    playbookStep("grade", "playbook-reviewer", "Grade and propose", { needs: ["backlog"] }),
    { id: "apply", name: "Apply per policy", role: "policy", kind: "action", uses: "apply_proposals", needs: ["grade"] },
    { id: "verify", name: "Verify over the next runs", role: "Playbook Reviewer", kind: "action", uses: "report", needs: ["apply"] }
  ]
};

const ownersReview: WorkflowTemplate = {
  templateKey: OWNERS_REVIEW,
  name: "Owners' review",
  description:
    "Every owner reviews the whole application, they discuss it in the owners' chat and the chair ranks the queue: up to 8 new tasks and 15 priority changes per run, and nothing is closed. Ships switched off: a person switches it on only after running `npm run smoke:reviewer-schemas` and seeing it pass (agents never run that paid check).",
  enabled: false,
  ownerRoles: TEAM_OWNERS,
  // Before the daily cycle at 06:00, so its digest reports the outcome.
  triggers: [{ kind: "cron", cron: "0 4 * * *" }, ...manual],
  budgetUsd: 12,
  steps: [
    { id: "review", name: "Each owner reviews", role: "owners", kind: "owner", uses: "owners_review.review", needs: [] },
    { id: "discuss", name: "Discussion", role: "owners", kind: "owner", uses: "owners_review.discuss", needs: ["review"] },
    { id: "prioritise", name: "Prioritise", role: "chair", kind: "owner", uses: "owners_review.prioritise", needs: ["discuss"] },
    { id: "report", name: "Report", role: "chair", kind: "action", uses: "report", needs: ["prioritise"] }
  ]
};

export const WORKFLOW_TEMPLATES: WorkflowTemplate[] = [changeDelivery, dailyCycle, release, incident, feedbackToWork, newFeature, processImprovement, ownersReview];

export function workflowTemplate(templateKey: string): WorkflowTemplate | undefined {
  return WORKFLOW_TEMPLATES.find((template) => template.templateKey === templateKey);
}
