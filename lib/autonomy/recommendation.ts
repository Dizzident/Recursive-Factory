import { isQuestionKey } from "@/lib/autonomy/decision-keys";
import { describeRule } from "@/lib/autonomy/labels";
import { getSessionById } from "@/lib/mock-db";
import { redactText, truncateAtSentence } from "@/lib/playbooks/text";
import type { AttentionItem, DecisionAction, DecisionOption, Session } from "@/lib/types";

/**
 * The advice shown with a question: what approving does, why the person is asked, what the owners said, the risk, and a
 * suggested answer only when every owner approved and nothing else blocks. It is text for a person: nothing reads it to
 * answer, select or decide anything.
 */

export interface OwnerAdvice {
  ownerName: string;
  decision: "approve" | "request_changes" | "escalate" | "unavailable";
  summary: string;
  /** The owner saw only part of the work: said instead of `decision`. */
  partial?: boolean;
}

export interface AdviceBasis {
  /** The owners asked about what the person is shown; absent when none was. */
  owners?: OwnerAdvice[];
  /** Nothing but the person's own policy keeps this from going ahead. Anything but `true` suggests no answer. */
  nothingBlocks?: boolean;
  /** The sentence saying why the person is asked; without it the rule's name stands in. */
  reason?: string;
  /** Only a risk the app assessed (`assessedRisk`), never the reason for asking. */
  risk?: string;
}

/** The plan risk assessment as a sentence; undefined when it found nothing. */
export function assessedRisk(found: readonly string[]): string | undefined {
  const text = found.join("; ");
  return text ? `${text[0].toUpperCase()}${text.slice(1)}.` : undefined;
}

export const NO_ADVICE = "There is no advice for this question.";
export const STALE_ADVICE = "The advice may be out of date, so it is not shown. Read the latest work before you answer.";

const MAX_LINE = 200;
const MAX_OWNERS = 8;
const SAID = { approve: "approved", request_changes: "asked for changes", escalate: "asked for a person", unavailable: "could not review it" } as const;

/** One line, so an owner's words cannot pose as a line of the advice itself. */
const line = (text: string, max = MAX_LINE) => truncateAtSentence(redactText(text).replace(/\s+/g, " ").trim(), max);

function whyNoSuggestion(owners: readonly OwnerAdvice[], nothingBlocks: boolean | undefined): string | undefined {
  if (!owners.length) return "no owner was asked about this.";
  if (owners.some((owner) => owner.decision === "unavailable" && !owner.partial)) return "an owner could not review it.";
  if (owners.some((owner) => owner.partial)) return "an owner saw only part of the work.";
  if (owners.some((owner) => owner.decision !== "approve")) return "the owners did not all approve.";
  return nothingBlocks === true ? undefined : "every owner approved, but something else here needs your judgement.";
}

/** Undefined for a tool permission, which only the person in the conversation can judge. */
export function buildRecommendation(draft: { action: DecisionAction; options: DecisionOption[]; ruleId: string }, basis: AdviceBasis = {}): string | undefined {
  if (draft.action.type === "tool_permission") return undefined;
  const approve = draft.options.find((option) => option.id === "approve" || option.id === "accept");
  const owners = basis.owners ?? [];
  const why = whyNoSuggestion(owners, basis.nothingBlocks) ?? (approve ? undefined : "this question has no yes answer.");
  return [
    why ? `No suggested answer: ${why}` : `Suggested answer: "${approve!.label}". Every owner who was asked approved.`,
    ...(approve ? [`What approving does: ${line(approve.description)}`] : []),
    `Why you are asked: ${basis.reason?.trim() ? line(basis.reason, 600) : `${line(describeRule(draft.ruleId))}.`}`,
    ...(owners.length ? ["What the owners said:", ...owners.slice(0, MAX_OWNERS).map((owner) => `- ${line(owner.ownerName, 60)} ${owner.partial ? "saw only part of the work" : SAID[owner.decision]}: ${line(owner.summary)}`)] : []),
    ...(owners.length > MAX_OWNERS ? [`- ${owners.length - MAX_OWNERS} more owners are not listed here.`] : []),
    `Risk: ${basis.risk ? line(basis.risk, 400) : "The app has not assessed it."}`
  ].join("\n");
}

/** Whether what the advice was written about is still what the question is about. */
function isCurrent(item: AttentionItem, session: (id: string) => Session | undefined): boolean {
  const action = item.decision?.action;
  if (action?.type === "approve_plan") {
    const plan = session(action.sessionId)?.plan;
    // The question quotes the plan it asked about.
    return plan !== undefined && item.detail.includes(`\n\nPlan:\n${plan}\n\nApproving`);
  }
  if (action?.type === "accept_work") {
    // The question is keyed on the agent turn it judged.
    const turn = session(action.sessionId)?.agentTurn?.endedAt;
    return turn !== undefined && isQuestionKey(item.decision!.dedupeKey, `accept:${action.sessionId}:${turn}`);
  }
  return true;
}

/** What the panel shows: the advice, or one sentence saying why there is none to show. */
export function shownAdvice(item: AttentionItem, session: (id: string) => Session | undefined = getSessionById): string {
  if (!item.recommendation?.trim()) return NO_ADVICE;
  try {
    return isCurrent(item, session) ? item.recommendation : STALE_ADVICE;
  } catch {
    return STALE_ADVICE;
  }
}
