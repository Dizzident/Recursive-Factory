/** Handler registry. A function, not a table, so the import cycle with the delivery services is harmless. */
import type { StepHandler } from "@/lib/workflows/engine";
import * as delivery from "@/lib/workflows/steps/delivery";
import * as generic from "@/lib/workflows/steps/generic";
import * as ownersReview from "@/lib/workflows/steps/owners-review";
import * as process from "@/lib/workflows/steps/process";

export function handlerFor(uses: string): StepHandler {
  switch (uses) {
    case "slot": return generic.slot;
    case "playbook": return generic.playbook;
    case "consult": return generic.consult;
    case "join": return generic.join;
    case "ask": return generic.ask;
    case "report": return generic.report;
    case "release_review": return process.releaseReview;
    case "release_outcome": return process.releaseOutcome;
    case "queue_fix": return process.queueFix;
    case "tasks_delivered": return process.tasksDelivered;
    case "dispatch": return process.dispatch;
    case "clarify": return process.clarify;
    case "backlog": return process.backlog;
    case "apply_proposals": return process.applyProposals;
    case "owners_review.review": return ownersReview.review;
    case "owners_review.discuss": return ownersReview.discuss;
    case "owners_review.prioritise": return ownersReview.prioritise;
    case "delivery.plan": return delivery.plan;
    case "delivery.plan_review": return delivery.planReview;
    case "delivery.approval": return delivery.approval;
    case "delivery.develop": return delivery.develop;
    case "delivery.checks": return delivery.checks;
    case "delivery.owner_review": return delivery.ownerReview;
    case "delivery.acceptance": return delivery.acceptance;
    case "delivery.integrate": return delivery.integrate;
    default: throw new Error(`Unknown workflow step handler: ${uses}`);
  }
}
