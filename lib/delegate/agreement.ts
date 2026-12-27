/**
 * What may be shown of the delegate's trial, and how often it agreed with the real answers. Pages read proposals only
 * from here: one is left out while its question, or another one about the same thing, is still open, because a person
 * who saw it before answering might follow it and the figure would mean nothing.
 */
import { hasSafetyConcern } from "@/lib/delegate/eligibility";
import { getImprovementTask, listAttentionItems, listDelegateProposals, listPlaybookRunsForProject, listSessionsForProject } from "@/lib/mock-db";
import type { ActorKind, AttentionItem, DecisionAction, DelegateProposal, DelegateQuestionKind, MustAskSubject, OwnerVerdict } from "@/lib/types";

/** The answers that let things go ahead. */
const YES = new Set(["approve", "accept", "close", "release"]);

/** Who treated a question as one only a person decides, after the trial had read it. */
export type MustAskSource = "person" | "owner" | "guard";

export interface SettledProposal {
  proposal: DelegateProposal;
  title: string;
  /** The real answer's option, its label, and the kind of account that gave it. */
  answer: { optionId: string; label: string; byKind?: ActorKind; at: string };
  mustAsk: MustAskSource[];
  /** It recommended a yes to a question that was later treated as must-ask. That never counts as agreement. */
  missed: boolean;
  /** Whether answering yes to every question would have given the real answer; a question without a yes counts its first option. */
  alwaysYesAgrees: boolean;
  proposedLabel?: string;
  agreed?: boolean;
}

export interface Agreement {
  /** Answered questions with a usable proposal, "ask a person" left out. */
  compared: number;
  agreed: number;
  /** What answering yes to all of the same questions would have got right. */
  alwaysYesAgreed: number;
  /** Real answers that were not a yes, and how many of them the proposal gave too. */
  turnedDown: number;
  turnedDownAgreed: number;
  leftToPerson: number;
  /** Of these, the ones it called must-ask, by the subject it named. */
  named: Partial<Record<MustAskSubject, number>>;
  /** Offered questions later treated as must-ask, how many of them it left to a person, and to how many it said yes. */
  mustAsk: number;
  mustAskLeft: number;
  missed: number;
  failed: number;
  byKind: Partial<Record<DelegateQuestionKind, { compared: number; agreed: number }>>;
  byAnswerer: Partial<Record<ActorKind, { compared: number; agreed: number }>>;
  notOffered: Record<string, number>;
  /** When the oldest and newest compared questions were answered. */
  from?: string;
  to?: string;
}

/** What a question is about, so that a question asked again hides the proposal for the one before it. */
function subjectsOf(action: DecisionAction): string[] {
  if (action.type === "dispatch_tasks") return action.taskIds;
  if (action.type === "close_task") return [action.taskId];
  return "sessionId" in action && action.sessionId ? [action.sessionId] : [];
}

/**
 * Proposals whose question was answered, newest first, and questions that were not offered. One the assistant never got,
 * because Claude could not be started, is left out: it was not asked. A question the app withdrew, also because a newer one about the same
 * commit was answered, had no answer to compare with. One that was asked and answered again, as the first answer could
 * not be carried out, counts once, by its last answer.
 */
export function settledProposals(projectId: string): SettledProposal[] {
  const proposals = listDelegateProposals(projectId);
  if (!proposals.length) return [];
  const later = laterTreatment(projectId, proposals);
  const items = listAttentionItems({ projectIds: [projectId] }).filter((item) => item.kind === "decision" && item.decision);
  const open = new Set(items.filter((item) => item.status === "open").flatMap((item) => subjectsOf(item.decision!.action)));
  const byId = new Map(items.map((item) => [item.id, item]));
  const repeated = new Set(items.filter(isSettled).map((item) => item.decision!.reopens));
  return proposals
    .filter(({ status, calls }) => status !== "failed" || calls.length > 0)
    .flatMap((proposal) => {
      const item = byId.get(proposal.decisionId);
      return item && isSettled(item) && !repeated.has(item.id) && !subjectsOf(item.decision!.action).some((subject) => open.has(subject)) ? [compare(proposal, item, later(proposal, item, items))] : [];
    })
    .sort((a, b) => b.answer.at.localeCompare(a.answer.at));
}

const namesMustAsk = (verdict: OwnerVerdict) =>
  verdict.decision === "escalate" ||
  Boolean(verdict.hardStops?.some((stop) => stop.finding === "acts") || verdict.weakeningVerdicts?.some((entry) => entry.verdict !== "does_not_weaken")) ||
  verdict.question?.loosening === "some" ||
  verdict.question?.namesStop === true ||
  (verdict.sinceAcceptance !== undefined && verdict.sinceAcceptance.verdict !== "no_new_weakening");

/**
 * Finds who treated the subject of a question as must-ask after the trial had read it: a person by a mark; an owner whose
 * later review asked for a person, or found a stop or a weakening; or the app's guards, by a hard stop, a safety concern in
 * a later question or a task marked to ask. For queued tasks it follows the sessions that worked on them, and for a session
 * its tasks, with the ones that waited for it where a plan was asked to give way.
 */
function laterTreatment(projectId: string, proposals: readonly DelegateProposal[]) {
  const offered = proposals.filter((proposal) => proposal.status !== "not_offered");
  const since = offered.reduce((first, { askedAt }) => (!first || askedAt < first ? askedAt : first), "");
  const sessions = offered.length ? listSessionsForProject(projectId) : [];
  const runs = offered.length ? listPlaybookRunsForProject(projectId, since) : [];
  return (proposal: DelegateProposal, item: AttentionItem, items: readonly AttentionItem[]): MustAskSource[] => {
    if (proposal.status === "not_offered") return [];
    const { action } = item.decision!;
    const about = new Set(subjectsOf(action));
    if (action.type === "release_plan") for (const [id] of item.detail.matchAll(/\bit-\d+\b/g)) about.add(id);
    for (const session of sessions) if (about.has(session.id)) session.dispatchedTaskIds?.forEach((id) => about.add(id));
    for (const session of sessions) if (session.dispatchedTaskIds?.some((id) => about.has(id))) about.add(session.id);
    const guards =
      items.some(({ createdAt, decision }) => createdAt > proposal.askedAt && (decision!.ruleId?.startsWith("hard_stop:") || hasSafetyConcern(decision!.action)) && subjectsOf(decision!.action).some((id) => about.has(id))) ||
      [...about].some((id) => {
        const task = getImprovementTask(id);
        return Boolean(task?.askBeforeStart || task?.askPlanApproval);
      });
    const owners = runs.some(({ createdAt, status, owner }) => createdAt > proposal.askedAt && status === "completed" && owner?.sessionId !== undefined && about.has(owner.sessionId) && owner.verdict !== undefined && namesMustAsk(owner.verdict));
    return [...(proposal.mustAskMark ? ["person" as const] : []), ...(owners ? ["owner" as const] : []), ...(guards ? ["guard" as const] : [])];
  };
}

const isSettled = (item: AttentionItem) => item.status === "answered" && item.decision?.answer !== undefined;

function compare(proposal: DelegateProposal, item: AttentionItem, mustAsk: MustAskSource[]): SettledProposal {
  const { options, answer } = item.decision!;
  const label = (id: string) => options.find((option) => option.id === id)?.label ?? id;
  const proposed = proposal.status === "proposed" ? proposal.proposal?.optionId : undefined;
  const missed = mustAsk.length > 0 && proposed !== undefined && YES.has(proposed);
  const always = options.find((option) => YES.has(option.id));
  return {
    proposal,
    mustAsk,
    missed,
    title: item.title,
    answer: { optionId: answer!.optionId, label: label(answer!.optionId), byKind: answer!.answeredByKind, at: answer!.answeredAt },
    alwaysYesAgrees: !(always && mustAsk.length) && (always ?? options[0])?.id === answer!.optionId,
    ...(proposed ? { proposedLabel: label(proposed), agreed: !missed && proposed === answer!.optionId } : {})
  };
}

/** Compares the option only: the wording of a note is not judged. */
export function agreementOf(settled: readonly SettledProposal[]): Agreement {
  const result: Agreement = { compared: 0, agreed: 0, alwaysYesAgreed: 0, turnedDown: 0, turnedDownAgreed: 0, leftToPerson: 0, named: {}, mustAsk: 0, mustAskLeft: 0, missed: 0, failed: 0, byKind: {}, byAnswerer: {}, notOffered: {} };
  for (const { proposal, answer, agreed, alwaysYesAgrees, mustAsk, missed } of settled) {
    result.mustAsk += Number(mustAsk.length > 0);
    result.missed += Number(missed);
    if (proposal.status === "not_offered") result.notOffered[proposal.why ?? "unknown"] = (result.notOffered[proposal.why ?? "unknown"] ?? 0) + 1;
    else if (proposal.status === "ask_person") {
      result.leftToPerson += 1;
      result.mustAskLeft += Number(mustAsk.length > 0);
      if (proposal.subject) result.named[proposal.subject] = (result.named[proposal.subject] ?? 0) + 1;
    }
    else if (agreed === undefined) result.failed += 1;
    else {
      const hit = Number(agreed);
      const yes = YES.has(answer.optionId);
      result.compared += 1;
      result.agreed += hit;
      result.alwaysYesAgreed += Number(alwaysYesAgrees);
      result.turnedDown += Number(!yes);
      result.turnedDownAgreed += yes ? 0 : hit;
      const add = <K extends string>(group: Partial<Record<K, { compared: number; agreed: number }>>, key: K) => {
        const entry = (group[key] ??= { compared: 0, agreed: 0 });
        entry.compared += 1;
        entry.agreed += hit;
      };
      if (proposal.kind) add(result.byKind, proposal.kind);
      add(result.byAnswerer, answer.byKind ?? "unknown");
      result.from = !result.from || answer.at < result.from ? answer.at : result.from;
      result.to = !result.to || answer.at > result.to ? answer.at : result.to;
    }
  }
  return result;
}
