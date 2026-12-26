/**
 * Which open questions the delegate's trial offers, and what it is given of them. A list of what may be offered, never of
 * what may not: a question that fits none of the five kinds, or whose facts are missing, stale or in doubt, is not
 * offered. Reads records only; it changes nothing and answers nothing.
 */
import { isQuestionKey } from "@/lib/autonomy/decision-keys";
import { mustAskReason } from "@/lib/delegate/must-ask";
import type { MustAskReason } from "@/lib/delegate/must-ask";
import { getImprovementTask, getPlaybook, getSessionById, improvementTaskProjectId, listActiveDecisionRules, listPlaybookRunsForProject } from "@/lib/mock-db";
import { quote, redactText } from "@/lib/playbooks/text";
import type { AttentionItem, DecisionRecord, DelegateQuestionKind, ImprovementTask, OwnerVerdict, PlaybookRun, Session } from "@/lib/types";

/** Longer material is not cut: the delegate would judge a part as if it were the whole. */
export const MAX_QUESTION_CHARS = 100_000;
/** A run stores at most this many file names (lib/playbooks/owner-review.ts): at the limit some may be missing. */
const MAX_RUN_FILES = 50;

export type NotOfferedReason = MustAskReason | "kind" | "members_only" | "standing_rule" | "facts_missing" | "owners" | "owner_finding" | "too_long";

export interface Offer {
  offered: true;
  kind: DelegateQuestionKind;
  /** The question, the work and the owners' full verdicts, redacted and marked as quoted text. */
  material: string;
}
export type Eligibility = Offer | { offered: false; why: NotOfferedReason };

const no = (why: NotOfferedReason): Eligibility => ({ offered: false, why });

/** The kind by the question's stored fields, all of which app code sets. No text is read here. */
export function routineKind(decision: Pick<DecisionRecord, "action" | "ruleId" | "dedupeKey">): DelegateQuestionKind | undefined {
  const { action, ruleId, dedupeKey } = decision;
  switch (action.type) {
    case "close_task":
      return ruleId === "task_dispatch" ? "close_task" : undefined;
    case "dispatch_tasks":
      return ruleId === "task_dispatch" && dedupeKey.startsWith("dispatch:") ? "dispatch" : undefined;
    case "release_plan":
      return ruleId === "give_way" ? "give_way" : undefined;
    case "approve_plan":
      return ruleId === "plan_approval" ? "plan_approval" : undefined;
    case "accept_work":
      return ruleId === "owner_review" && !action.instructionVersions?.length && !hasSafetyConcern(action) ? "send_back" : undefined;
    case "integration_review":
      return ruleId === "owner_review" ? "send_back" : undefined;
    default:
      return undefined;
  }
}

type SecurityReview = NonNullable<Extract<DecisionRecord["action"], { type: "accept_work" }>["securityReview"]>[number];
const hasSecurityConcern = (review: SecurityReview) =>
  Boolean(review.weakened.length || review.notShown || review.reviewMissing || review.codeRuleFiles?.length || review.sensitiveCode) || review.decision === "escalate" || review.decision === "unavailable" || review.ownAnswer === "escalate";

/** Whether a question about finished work names a weakening or a concern of Security. */
export const hasSafetyConcern = (action: DecisionRecord["action"]) => action.type === "accept_work" && Boolean(action.weakenings?.length || action.securityReview?.some(hasSecurityConcern));

/** Every string in a value, so a new text field of a verdict or a document change is read without being listed here. */
function stringsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  return value && typeof value === "object" ? Object.values(value).flatMap(stringsIn) : [];
}

interface Facts {
  tasks: ImprovementTask[];
  session?: Session;
  /** The owners' reviews this question is about, oldest first. */
  reviews: PlaybookRun[];
}

type Verdict = OwnerVerdict;
const verdictOf = (run: PlaybookRun): Verdict | undefined => (run.status === "completed" ? run.owner?.verdict : undefined);

/** The last review of each owner. */
function lastPerOwner(runs: readonly PlaybookRun[]): PlaybookRun[] {
  const last = new Map<string, PlaybookRun>();
  for (const run of runs) last.set(run.playbookId, run);
  return [...last.values()];
}

function ownerRuns(session: Session, kind: "review" | "plan_review", since: string): PlaybookRun[] {
  return listPlaybookRunsForProject(session.projectId, since)
    .filter((run) => run.owner?.kind === kind && run.owner.sessionId === session.id)
    .reverse();
}

function tasksOf(ids: readonly string[], projectId: string): ImprovementTask[] | undefined {
  const tasks = ids.map((id) => getImprovementTask(id));
  return tasks.every((task): task is ImprovementTask => task !== undefined && improvementTaskProjectId(task) === projectId && task.type !== "playbook_update") ? tasks : undefined;
}

/** What the question is about, or undefined when something is missing or no longer what was asked about. */
function factsOf(item: AttentionItem, decision: DecisionRecord): Facts | undefined {
  const { action } = decision;
  if (action.type === "close_task" || action.type === "dispatch_tasks") {
    const tasks = tasksOf(action.type === "close_task" ? [action.taskId, action.fixedByTaskId] : action.taskIds, item.projectId);
    return tasks?.length ? { tasks, reviews: [] } : undefined;
  }
  if (!("sessionId" in action) || !action.sessionId) return undefined;
  const session = getSessionById(action.sessionId);
  if (!session || session.projectId !== item.projectId || !session.plan.trim()) return undefined;
  // A give-way question also names the work that waits: those tasks are read too.
  const named = action.type === "release_plan" ? [...item.detail.matchAll(/\bit-\d+\b/g)].map((match) => match[0]) : [];
  const tasks = tasksOf([...new Set([...(session.dispatchedTaskIds ?? []), ...named])], item.projectId);
  if (!tasks) return undefined;
  if (action.type === "release_plan") return { tasks, session, reviews: [] };
  if (action.type === "approve_plan") {
    // The question quotes the plan it asks about.
    return item.detail.includes(session.plan) ? { tasks, session, reviews: lastPerOwner(ownerRuns(session, "plan_review", "")) } : undefined;
  }
  // Reviews since the agent's last turn ended: those of this finished work, and of its merge.
  const turn = session.agentTurn?.endedAt;
  if (!turn) return undefined;
  if (action.type === "accept_work" && !isQuestionKey(decision.dedupeKey, `accept:${session.id}:${turn}`)) return undefined;
  if (action.type === "integration_review" && (session.integrationState?.status !== "awaiting_review" || session.integrationState.heldTree !== action.tree)) return undefined;
  return { tasks, session, reviews: ownerRuns(session, "review", turn) };
}

/**
 * Whether an owner asked for a person, or could not review, in an earlier round (lib/autonomy/carried-escalations.ts). Its
 * review is not among those since the last turn: the work went back for other requests first.
 */
function waitsForPerson({ action }: DecisionRecord, session: Session | undefined): boolean {
  return Boolean(session?.carriedEscalations?.length || (action.type === "accept_work" && (action.escalations?.length || action.waiting?.length || action.points?.some((point) => point.kind !== "request"))));
}

/** Whether what the owners said makes this a routine question. */
function ownersAllow(kind: DelegateQuestionKind, facts: Facts, item: AttentionItem): NotOfferedReason | undefined {
  if (kind !== "plan_approval" && kind !== "send_back") return undefined;
  const last = lastPerOwner(facts.reviews);
  if (!last.length || last.some((run) => !verdictOf(run))) return "owners";
  if (waitsForPerson(item.decision!, facts.session)) return "owners";
  // An owner whose review never started has no run, and the question about a held merge stores no list; the text says so.
  if (/\((?:unavailable|escalate)\)|\basked for a person\b|\bwas not asked to review\b|\bcould not (?:be asked|be consulted|review)\b/i.test(item.detail)) return "owners";
  const verdicts = facts.reviews.map(verdictOf).filter((verdict): verdict is Verdict => verdict !== undefined);
  if (verdicts.some((verdict) => verdict.decision === "escalate")) return "owners";
  if (verdicts.some((verdict) => verdict.hardStops?.length || verdict.weakeningVerdicts?.some((entry) => entry.verdict !== "does_not_weaken") || (verdict.sinceAcceptance && verdict.sinceAcceptance.verdict !== "no_new_weakening"))) return "owner_finding";
  if (verdicts.some((verdict) => verdict.decision === "request_changes" && (verdict.instructionProposal || verdict.reversal))) return "owner_finding";
  if (kind === "plan_approval") {
    // Each approval must be listed in the question, so one given for an earlier version of the plan does not count.
    const approved = last.every((run) => verdictOf(run)!.decision === "approve" && item.detail.includes(`\n- ${getPlaybook(run.playbookId)?.name} (approve): `));
    return approved ? undefined : "owners";
  }
  return last.some((run) => verdictOf(run)!.decision === "request_changes") ? undefined : "owners";
}

/** The parts of a task that say what it is. All of it is read for must-ask words; ids, times and states are not. */
const taskText = (task: ImprovementTask) => ({
  description: task.description,
  proposedChange: task.proposedChange,
  reflection: task.reflectionText,
  labels: task.labels ?? [],
  ownerNotes: task.ownerNotes ?? [],
  docChange: task.docChange
});

const block = (heading: string, text: string) => `${heading}\n${quote(redactText(text))}`;

function materialOf(item: AttentionItem, decision: DecisionRecord, facts: Facts): string {
  const names = new Map(facts.reviews.map((run) => [run.playbookId, getPlaybook(run.playbookId)?.name ?? "an owner"]));
  return [
    `## The question\n${quote(redactText(`${item.title}\n\n${item.detail}`))}`,
    `## The options\n${quote(redactText(decision.options.map((option) => `${option.id}: ${option.label}. ${option.description}${option.needsText ? " (needs a note)" : ""}`).join("\n")))}`,
    ...facts.tasks.map((task) => block(`## Task ${task.id}`, JSON.stringify(taskText(task), null, 2))),
    ...(facts.session && decision.action.type !== "approve_plan" ? [block("## The plan of the work", facts.session.plan)] : []),
    ...(facts.session?.agentTurn?.lastText && decision.action.type !== "approve_plan" ? [block("## The agent's last message", facts.session.agentTurn.lastText)] : []),
    ...facts.reviews.map((run) =>
      block(`## Review ${run.id}`, JSON.stringify({ owner: names.get(run.playbookId), at: run.createdAt, files: run.owner?.files ?? [], verdict: run.owner?.verdict ?? "no verdict: the review did not finish" }, null, 2))
    )
  ].join("\n\n");
}

/** Whether this question may be offered to the delegate, decided on its full stored text before any of it is redacted. */
export function eligibilityOf(item: AttentionItem): Eligibility {
  const decision = item.decision;
  if (item.kind !== "decision" || item.status !== "open" || !decision || decision.answer) return no("kind");
  const kind = routineKind(decision);
  if (!kind) return no("kind");
  if (item.membersOnly) return no("members_only");
  // Wider than the rule itself (lib/autonomy/decision-rules.ts): its reason codes, which no code writes yet, are not compared.
  if (listActiveDecisionRules(item.projectId).some((rule) => rule.choice === "always_ask" && rule.actionType === decision.action.type && rule.ruleId === decision.ruleId)) return no("standing_rule");
  const facts = factsOf(item, decision);
  if (!facts) return no("facts_missing");
  if (facts.tasks.some((task) => task.askBeforeStart || task.askPlanApproval)) return no("must_ask_words");
  const refused = ownersAllow(kind, facts, item);
  if (refused) return no(refused);

  const { session, reviews, tasks } = facts;
  const files = [...reviews.flatMap((run) => run.owner?.files ?? []), ...tasks.flatMap((task) => task.docChange?.files.map((file) => file.path) ?? [])];
  if (kind === "send_back" && (!files.length || reviews.some((run) => (run.owner?.files?.length ?? 0) >= MAX_RUN_FILES))) return no("facts_missing");
  const texts = [
    item.detail,
    decision.question,
    ...decision.options.flatMap((option) => [option.label, option.description]),
    ...tasks.flatMap((task) => stringsIn(taskText(task))),
    // The brief of a session the app dispatched is made of its tasks; a person's own request is text of its own.
    ...(session ? [session.plan, session.refinement ?? "", session.dispatchedTaskIds?.length ? "" : session.initialPrompt, session.agentTurn?.lastText ?? ""] : []),
    ...reviews.flatMap((run) => stringsIn(run.owner?.verdict))
  ];
  const mustAsk = mustAskReason({ texts, titles: [item.title], files, ownerNames: reviews.map((run) => getPlaybook(run.playbookId)?.name ?? "") });
  if (mustAsk) return no(mustAsk);
  const material = materialOf(item, decision, facts);
  return material.length > MAX_QUESTION_CHARS ? no("too_long") : { offered: true, kind, material };
}
