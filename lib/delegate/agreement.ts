/**
 * What may be shown of the delegate's trial, and how often it agreed with the real answers. Pages read proposals only
 * from here: one is left out while its question, or another one about the same thing, is still open, because a person
 * who saw it before answering might follow it and the figure would mean nothing.
 */
import { listAttentionItems, listDelegateProposals } from "@/lib/mock-db";
import type { ActorKind, AttentionItem, DecisionAction, DelegateProposal, DelegateQuestionKind } from "@/lib/types";

/** The answers that let things go ahead. */
const YES = new Set(["approve", "accept", "close", "release"]);

export interface SettledProposal {
  proposal: DelegateProposal;
  title: string;
  /** The real answer's option, its label, and the kind of account that gave it. */
  answer: { optionId: string; label: string; byKind?: ActorKind; at: string };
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

/** Proposals whose question was answered, newest first. A withdrawn question had no answer to compare with. */
export function settledProposals(projectId: string): SettledProposal[] {
  const proposals = listDelegateProposals(projectId);
  if (!proposals.length) return [];
  const items = listAttentionItems({ projectIds: [projectId] }).filter((item) => item.kind === "decision" && item.decision);
  const open = new Set(items.filter((item) => item.status === "open").flatMap((item) => subjectsOf(item.decision!.action)));
  const byId = new Map(items.map((item) => [item.id, item]));
  return proposals
    .flatMap((proposal) => {
      const item = byId.get(proposal.decisionId);
      return item && isSettled(item) && !subjectsOf(item.decision!.action).some((subject) => open.has(subject)) ? [compare(proposal, item)] : [];
    })
    .sort((a, b) => b.answer.at.localeCompare(a.answer.at));
}

const isSettled = (item: AttentionItem) => item.status === "answered" && item.decision?.answer !== undefined;

function compare(proposal: DelegateProposal, item: AttentionItem): SettledProposal {
  const { options, answer } = item.decision!;
  const label = (id: string) => options.find((option) => option.id === id)?.label ?? id;
  const proposed = proposal.status === "proposed" ? proposal.proposal?.optionId : undefined;
  return {
    proposal,
    title: item.title,
    answer: { optionId: answer!.optionId, label: label(answer!.optionId), byKind: answer!.answeredByKind, at: answer!.answeredAt },
    alwaysYesAgrees: (options.find((option) => YES.has(option.id)) ?? options[0])?.id === answer!.optionId,
    ...(proposed ? { proposedLabel: label(proposed), agreed: proposed === answer!.optionId } : {})
  };
}

/** Compares the option only: the wording of a note is not judged. */
export function agreementOf(settled: readonly SettledProposal[]): Agreement {
  const result: Agreement = { compared: 0, agreed: 0, alwaysYesAgreed: 0, turnedDown: 0, turnedDownAgreed: 0, leftToPerson: 0, failed: 0, byKind: {}, byAnswerer: {}, notOffered: {} };
  for (const { proposal, answer, agreed, alwaysYesAgrees } of settled) {
    if (proposal.status === "not_offered") result.notOffered[proposal.why ?? "unknown"] = (result.notOffered[proposal.why ?? "unknown"] ?? 0) + 1;
    else if (proposal.status === "ask_person") result.leftToPerson += 1;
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
