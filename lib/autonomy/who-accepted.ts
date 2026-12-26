/**
 * Whose yes to finished work it was, for the review of its merge (docs/decisions/0053-account-kinds.md, gap 89). Only a
 * person's yes combines work without another look. The operator's overrides an owner's ordinary question at the merge
 * (`ownersOperatorAnswered`) and nothing else: never a request for changes, a missing review, or what needs a person. A change to this file needs a person (`GATE_CODE_FILES`).
 */
import { describeRule } from "@/lib/autonomy/labels";
import { personRequest } from "@/lib/autonomy/policy";
import { getSessionById, getUserById, listAttentionItems, OPERATOR_USER_ID } from "@/lib/mock-db";
import type { ActorKind, AttentionItem, DecisionRecord, ReviewPoint, Session, SessionReviewRecord } from "@/lib/types";

/**
 * Until the operator had an account of its own, it answered through the owner's (`u-admin`). Those stored answers are
 * the operator's. They are read this way here and never rewritten.
 */
const OPERATOR_USED_ADMIN_UNTIL = Date.parse("2026-12-26T03:16:00.000Z");
const ADMIN_USER_ID = "u-admin";

/** How the outcomes begin that lib/autonomy/continuations.ts stores with an answer that was carried out. */
export const ACCEPTED_OUTCOME = "Work accepted";
export const NOTE_SENT_OUTCOME = "Your note was sent";

/**
 * Whose answer it was. A person's only if it was recorded as one and the account still exists as a person's: a kind that
 * was changed later, in either direction, or an account that is gone makes nothing a person's.
 */
export function answererKind(answer: DecisionRecord["answer"]): ActorKind {
  if (!answer) return "unknown";
  if (answer.answeredByUserId === OPERATOR_USER_ID) return "operator";
  // An answer without a readable time could be from before.
  if (answer.answeredByUserId === ADMIN_USER_ID && !(Date.parse(answer.answeredAt) >= OPERATOR_USED_ADMIN_UNTIL)) return "operator";
  if (answer.answeredByKind !== "person") return answer.answeredByKind ?? "unknown";
  return getUserById(answer.answeredByUserId)?.kind ?? "unknown";
}

type Question = Pick<DecisionRecord, "ruleId" | "action">;

/**
 * Whether only a person's answer settles this point: it says so, or an owner asked for a person and did not itself call
 * its question ordinary (`calledOrdinary`), as in everything older code stored.
 */
export const pointNeedsPerson = (point: Pick<ReviewPoint, "kind" | "needsPerson" | "calledOrdinary">): boolean => Boolean(point.needsPerson) || (point.kind === "escalate" && !point.calledOrdinary);

/** What in a question about finished work, or in what an owner said in it, waits for a person whoever else answers. */
function personNeededFor(decision: Question | undefined): string | undefined {
  const action = decision?.action;
  if (action?.type !== "accept_work") return undefined;
  if (decision!.ruleId.startsWith("hard_stop:")) return `${describeRule(decision!.ruleId)}.`;
  if (action.instructionVersions?.length) return "It changes the instructions planners and builders follow in a way that needs a person.";
  if (action.weakenings?.length || action.securityReview?.some((review) => review.weakened.length)) return "It weakens a security policy, or may.";
  // Older code asked an owner's question without storing what the owners said.
  if (!action.points && decision!.ruleId === "owner_review") return "An owner asked about it, and an earlier version of the app did not record what.";
  const point = [...(action.points ?? []), ...(action.waiting ?? [])].find(pointNeedsPerson);
  return point && `${point.ownerName} asked for a person, or named something in it that needs one.`;
}

export const questionNeedsPerson = (decision: Question | undefined): boolean => personNeededFor(decision) !== undefined;

/** The rule a question is asked under when the agent itself asked for a person. */
export const AGENT_ASKED_RULE = "hard_stop:agent_requested";

/**
 * Why only a person may say yes to this question about finished work now; undefined when the operator may too. Not only
 * for what the question itself says: a yes completes the session, so it would also pass over what is open beside it, and
 * its merge would be held. Held work that changes a protected file can then only be combined by hand.
 */
export function whyPersonAccepts(decision: Question | undefined): string | undefined {
  if (decision?.action.type !== "accept_work") return undefined;
  const { sessionId } = decision.action;
  const own = personNeededFor(decision);
  if (own) return own;
  const session = getSessionById(sessionId);
  if (session?.integrationState?.personMustAccept) return "The review of its merge held this work or sent it back before.";
  if (session?.carriedEscalations?.some(pointNeedsPerson)) return "Something about this work that needs a person is not answered yet.";
  // Also when the question is about an earlier turn, or was asked by older code, and does not say so.
  if (session?.agentTurn?.state !== "working" && personRequest(session?.agentTurn?.lastText)) return "The agent itself asked for a person.";
  const beside = listAttentionItems({ projectIds: session ? [session.projectId] : [], status: "open" }).some(
    ({ decision: other }) =>
      (other?.action.type === "accept_work" && other.action.sessionId === sessionId && questionNeedsPerson(other)) ||
      (other?.action.type === "agent_question" && other.action.sessionId === sessionId && other.ruleId === AGENT_ASKED_RULE)
  );
  return beside ? "Another open question about this work needs a person." : undefined;
}

/**
 * The answer that completed the session, by the id stored when it did. An answer given later changes nothing, and is not
 * read. Undefined when no answer did. Sessions completed by older code store no id: there it is the last accepted question
 * whose answer was carried out, unless a later one sent the work back.
 */
function completingDecision(session: Pick<Session, "id" | "projectId">): DecisionRecord | undefined {
  const stored = getSessionById(session.id)?.completedByDecisionId;
  if (stored === null) return undefined;
  const answered = listAttentionItems({ projectIds: [session.projectId] })
    .filter(({ decision }) => decision?.answer && decision.action.type === "accept_work" && decision.action.sessionId === session.id)
    .sort((a, b) => a.decision!.answer!.answeredAt.localeCompare(b.decision!.answer!.answeredAt));
  const decision = (stored ? answered.find((item) => item.id === stored) : answered.filter((item) => wasCarriedOut(item) || acceptedWithoutOutcome(item)).at(-1))?.decision;
  return decision?.answer?.optionId === "accept" ? decision : undefined;
}

/**
 * An "accept" that completed the session, or a note that reached the agent, by the outcome stored with it. An answer that
 * found nothing to do, could not be sent, or has no outcome yet did nothing.
 */
export function wasCarriedOut({ decision }: AttentionItem): boolean {
  const { optionId, outcome } = decision?.answer ?? {};
  return Boolean((optionId === "accept" && outcome?.startsWith(ACCEPTED_OUTCOME)) || (optionId === "keep_going" && outcome?.startsWith(NOTE_SENT_OUTCOME)));
}

const acceptedWithoutOutcome = ({ decision }: AttentionItem): boolean => decision!.answer!.optionId === "accept" && !decision!.answer!.outcome;

/**
 * Who accepted the commit this record is about, from the stored answer and not from the record alone: older code wrote
 * `personAccepted` for any account. The operator's yes to a question that needs a person counts as nobody's. Undefined
 * when the session was not completed by an acceptance of that commit.
 */
export function acceptedBy(session: Pick<Session, "id" | "projectId">, record: SessionReviewRecord | undefined): "person" | "operator" | undefined {
  if (!record?.personAccepted && !record?.operatorAccepted) return undefined;
  const decision = completingDecision(session);
  if (decision?.action.type !== "accept_work" || decision.action.reviewedCommit !== record.commit) return undefined;
  const kind = answererKind(decision.answer);
  if (kind === "person") return record.personAccepted ? "person" : undefined;
  return kind === "operator" && !questionNeedsPerson(decision) ? "operator" : undefined;
}

/**
 * The owners whose review of the recorded commit the operator's yes stands in for at the merge: each asked for a person
 * itself, called its question ordinary, and the accepted question showed that (`calledOrdinary`). Undefined, so that every
 * owner is asked, when the operator did not accept that commit, or when the question showed or gave anything else: a request
 * for changes, a review that did not run or saw only a part, what the app itself asked, or another reason.
 */
export function ownersOperatorAnswered(session: Pick<Session, "id" | "projectId">, record: SessionReviewRecord | undefined): string[] | undefined {
  if (acceptedBy(session, record) !== "operator") return undefined;
  const action = completingDecision(session)!.action;
  if (action.type !== "accept_work" || action.otherReason || !action.points?.length) return undefined;
  if (![...action.points, ...(action.waiting ?? [])].every((point) => point.kind === "escalate" && !pointNeedsPerson(point))) return undefined;
  return action.points.filter((point) => point.commit === record!.commit).map((point) => point.ownerId);
}

/** Whether the answer that completed the session was a person's yes to exactly this commit. */
export function personAcceptedCommit(session: Pick<Session, "id" | "projectId">, commit: string): boolean {
  const decision = completingDecision(session);
  return decision?.action.type === "accept_work" && decision.action.reviewedCommit === commit && answererKind(decision.answer) === "person";
}

/** The answer to the question about a held merge that states: this work was merged by hand. Only a person can state that. */
export const MERGED_BY_HAND = "merged_by_hand";

/** The commits the questions about this finished work were asked for, oldest first. */
export function reviewedCommits(session: Pick<Session, "id" | "projectId">): string[] {
  return listAttentionItems({ projectIds: [session.projectId] })
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    .flatMap(({ decision }) => (decision?.action.type === "accept_work" && decision.action.sessionId === session.id && decision.action.reviewedCommit ? [decision.action.reviewedCommit] : []));
}

/**
 * Whether the merge has to wait for a person although the session was completed. Work that was held or sent back before
 * (`heldBefore`) needs a person's yes to `commit`, the one being merged; completing the session on its page is none, and a
 * commit that could not be read is never the one the yes was for. Other work needs a person's when the accepted question said so.
 */
export function waitsForPerson(session: Pick<Session, "id" | "projectId">, heldBefore: boolean, commit: string | undefined): boolean {
  const decision = completingDecision(session);
  if (decision?.action.type !== "accept_work") return heldBefore && getSessionById(session.id)?.completedByDecisionId === null;
  const person = answererKind(decision.answer) === "person";
  return heldBefore ? !person || !commit || decision.action.reviewedCommit !== commit : !person && questionNeedsPerson(decision);
}
