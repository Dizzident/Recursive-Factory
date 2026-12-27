/**
 * Owners' questions for a person that travel with a send-back. When one owner asks for changes and another asks for a
 * person (or could not review), the requests go back to the agent first; what the other owner said is stored on the
 * session before the agent starts, so a restart, a failed session, a reached limit or a new commit does not lose it.
 *
 * The same store takes what an owner said while a person answered another question about the work: an answer settles what
 * its question showed and nothing else, so the rest is kept here and the review of the merge holds the work for it.
 *
 * The agent's own request for a person is kept here too when somebody else than a person answered it, or when the work goes
 * on without an answer, a question about it that is still open included: it stays until a person answers a question that shows it.
 *
 * An entry leaves the session in two ways only: a question that showed it was answered, by a person where it needs one, or,
 * for a review that could not run and for a request that needs no person, that owner reviewed a later round. An escalation
 * is not settled by a later approval of the same owner, nor is anything that needs a person.
 */
import { randomBytes } from "node:crypto";

import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { AGENT_ASKED_RULE, answererKind, pointNeedsPerson, questionNeedsPerson, wasCarriedOut } from "@/lib/autonomy/who-accepted";
import { personRequest } from "@/lib/autonomy/policy";
import { getLogger } from "@/lib/logging/logger";
import { createAttentionItem, findDecisionByKey, getSessionById, listAttentionItems, patchAcceptQuestion, patchSession, withdrawDecisionItem } from "@/lib/mock-db";
import { everyReason, isSessionWords } from "@/lib/playbooks/owner-review";
import type { OwnerDecisionSummary, OwnerGateResult } from "@/lib/playbooks/owner-review";
import { redactText } from "@/lib/playbooks/text";
import type { AttentionItem, CarriedEscalation, DecisionAction, ReviewPoint } from "@/lib/types";

const logger = getLogger("autonomy.carried-escalations");

const asksOrMissing = (decision: OwnerDecisionSummary) => decision.decision === "escalate" || decision.decision === "unavailable";

/** The owners that asked for a person or could not review. */
export function escalationsOf(decisions: readonly OwnerDecisionSummary[]): OwnerDecisionSummary[] {
  return decisions.filter(asksOrMissing);
}

const KIND_WORDS: Record<CarriedEscalation["kind"], string> = { escalate: "asked for a person", unavailable: "could not review it", request: "asked for changes" };

/**
 * Text the app did not write, for a person: every line is marked, so none can pass for a heading of the app's or for what an
 * owner said, however long the text is.
 */
export const quotedLines = (text: string): string => text.split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/).map((line) => `> ${line}`).join("\n");

/** Whether a question's text holds these words whole, marked as they are now or, in one of older code, as they were written. */
const holdsWords = (item: AttentionItem, words: string): boolean => item.detail.includes(quotedLines(words)) || item.detail.includes(words);

/** One line per entry, for the agent and later reviewers. */
export function escalationLines(entries: ReadonlyArray<Pick<CarriedEscalation, "ownerName" | "kind" | "text">>): string[] {
  return entries.map((entry) => `${entry.ownerName} ${KIND_WORDS[entry.kind]}: ${entry.text}`);
}

/** Ends a line that goes to the agent although only a person may answer it. */
export const FOR_A_PERSON = " [For a person, who is asked when your work returns. Do not answer it yourself; say in your report if your fix settles it.]";

/** The same lines as they go back to the agent with other owners' requests. */
export function linesForAgent(entries: readonly CarriedEscalation[]): string[] {
  return entries.map((entry) => `${escalationLines([entry])[0]}${entry.kind === "request" ? "" : FOR_A_PERSON}`);
}

/**
 * The same lines as the owners' next review reads them, under the reviews' name: of what no owner said only that it waits.
 * Its words go to that review under a heading of their own (`withIntegrationRequests`).
 */
export function linesForReviews(entries: readonly CarriedEscalation[]): string[] {
  return entries.flatMap((entry) => (isSessionWords(entry) ? [`${entry.ownerName} asked for a person, and nobody has answered it yet.${FOR_A_PERSON}`] : linesForAgent([entry])));
}

export function carriedEscalations(sessionId: string): CarriedEscalation[] {
  return getSessionById(sessionId)?.carriedEscalations ?? [];
}

const samePoint = (a: ReviewPoint, b: ReviewPoint) => a.ownerId === b.ownerId && a.kind === b.kind && a.text === b.text;

/** `shown` says everything `point` does: the same words, and that they need a person where they do. */
const says = (shown: ReviewPoint, point: ReviewPoint) => samePoint(shown, point) && (pointNeedsPerson(shown) || !pointNeedsPerson(point));

/** A question for a person is anybody's to answer only when its owner called it ordinary; a request or a missing review only when nothing in it says otherwise. */
function marksOf(decision: OwnerDecisionSummary): Pick<ReviewPoint, "needsPerson" | "calledOrdinary"> {
  // A loosening Security found unnamed and called exploitable, or was unsure of, is for a person whatever else it said.
  const named = decision.weakens?.length || decision.security?.weakened.length || decision.hardStops?.some(({ finding }) => finding !== "mentions_only") || decision.question?.loosening === "some" || decision.question?.namesStop || decision.unnamedLoosenings?.some(({ exploitable }) => exploitable !== "no");
  if (named || (decision.decision === "escalate" && !decision.calledOrdinary)) return { needsPerson: true };
  return decision.calledOrdinary ? { calledOrdinary: true } : {};
}

/** What one owner said that is not an approval. Whole: Security's own requests can stand in the summary of its escalation. */
function pointOf(decision: OwnerDecisionSummary): ReviewPoint {
  const reasons = everyReason(decision);
  const text = [decision.summary, ...(reasons.length ? [`Requests: ${reasons.join("; ")}`] : []), decision.recommendation && `Recommendation: ${decision.recommendation}`];
  return {
    ownerId: decision.ownerId,
    ownerName: decision.ownerName,
    kind: decision.decision === "escalate" ? "escalate" : decision.decision === "unavailable" ? "unavailable" : "request",
    text: redactText(text.filter(Boolean).join(" ")),
    ...marksOf(decision),
    ...(decision.judgedCommit ? { commit: decision.judgedCommit } : {})
  };
}

/** Everything a review of finished work left open. A change nobody could read is one entry of the app's own. */
export function pointsOf(review: OwnerGateResult): ReviewPoint[] {
  if (review.status === "none") return [];
  if (review.status === "escalate" && !review.decisions.length) return [{ ownerId: "app", ownerName: "The app", kind: "unavailable", text: redactText(`${review.summary} Recommendation: ${review.recommendation}`) }];
  return review.decisions.filter((decision) => decision.decision !== "approve").map(pointOf);
}

type AcceptAction = Extract<DecisionAction, { type: "accept_work" }>;

/** The questions about this session's finished work. */
function acceptQuestions(sessionId: string): Array<{ item: AttentionItem; action: AcceptAction }> {
  const projectId = getSessionById(sessionId)?.projectId;
  return listAttentionItems({ projectIds: projectId ? [projectId] : [] }).flatMap((item) => (item.decision?.action.type === "accept_work" && item.decision.action.sessionId === sessionId ? [{ item, action: item.decision.action }] : []));
}

/** What a question put before the person who answers it, each point with the commit it is about where that is known. */
function shownBy(action: AcceptAction): ReviewPoint[] {
  return [...(action.points ?? []).map((point) => aboutCommit(point, action.reviewedCommit)), ...(action.waiting ?? [])];
}

const aboutCommit = (point: ReviewPoint, commit: string | undefined): ReviewPoint => (point.commit || !commit ? point : { ...point, commit });

type Settled = ReviewPoint & { byPerson: boolean };

/**
 * The same words about the same commit, answered by a person where they need one now. A new wording may be a new concern,
 * and an unknown commit is no match.
 */
const answers = (settled: readonly Settled[], point: ReviewPoint) => Boolean(point.commit) && settled.some((other) => samePoint(other, point) && other.commit === point.commit && (other.byPerson || !pointNeedsPerson(point)));

/**
 * What an answered question settled. A person's answer settles all it showed. Any other account's leaves what needs a
 * person, and its note to the agent leaves an owner's ordinary question too unless every other owner approved. The other
 * owners' requests and missing reviews are not decided by it: those owners look again, at the next turn or at the merge.
 */
function settledBy({ item, action }: { item: AttentionItem; action: AcceptAction }): Settled[] {
  const shown = shownBy(action);
  const byPerson = answererKind(item.decision!.answer) === "person";
  // After an "accept" the merge asks every owner again where one did not approve (`ownersOperatorAnswered`).
  const all = byPerson || item.decision!.answer?.optionId === "accept" || shown.every((point) => point.kind === "escalate" && !pointNeedsPerson(point));
  return shown.filter((point) => readIn(item, point) && (byPerson || !pointNeedsPerson(point)) && (all || point.kind !== "escalate")).map((point) => ({ ...point, byPerson }));
}

/** The words of an agent's request, and what the app kept of a question, count as shown only where the question's text holds them whole. */
const readIn = (item: AttentionItem, point: ReviewPoint): boolean => !isSessionWords(point) || holdsWords(item, point.text);

/** Questions whose "accept", or note to the agent, was carried out. An answer that did nothing settles nothing (`wasCarriedOut`). */
const answeredQuestions = (questions: ReturnType<typeof acceptQuestions>) => questions.filter(({ item }) => wasCarriedOut(item));

/**
 * The points no question showed whose "accept", or note to the agent, was carried out. Only the same words about
 * the very same commit count. A question asked before `points` existed counts as having shown nothing.
 */
export function unansweredPoints(sessionId: string, points: readonly ReviewPoint[], commit: string | undefined): ReviewPoint[] {
  const shown = answeredQuestions(acceptQuestions(sessionId)).flatMap(settledBy);
  return points.map((point) => aboutCommit(point, commit)).filter((point) => !answers(shown, point));
}

/** The question exists already and may show less: what it does not show is kept. */
export function carryUnshown(sessionId: string, question: AttentionItem, points: readonly ReviewPoint[]): void {
  const action = question.decision?.action;
  const shown = action?.type === "accept_work" ? (action.points ?? []) : [];
  carryPoints(sessionId, points.filter((point) => !shown.some((other) => says(other, point))));
}

/** The lines a question still needs so that it shows everything the review left open; "" when its text has it all. */
export function unshownNote(text: string, review: OwnerGateResult): string {
  if (review.status === "none") return "";
  const missing = review.decisions.filter((decision) => decision.decision !== "approve" && [decision.summary, ...everyReason(decision), decision.recommendation ?? ""].some((part) => !text.includes(part)));
  return missing.length ? `\n\nWhat the owners left open:\n${escalationLines(missing.map(pointOf)).map((line) => `- ${line}`).join("\n")}` : "";
}

/**
 * A person answered one of several open questions about this work: what only another one about the same commit, or a
 * newer one, shows is kept for a person, once per question. An older question about another commit was
 * taken over when the newer one was asked (`takeOverEarlier`), or stays open. An older question about the same commit is closed when nothing in it is still open.
 */
export function settleOtherQuestions(answered: AttentionItem, sessionId: string): void {
  const questions = acceptQuestions(sessionId);
  const done = [...answeredQuestions(questions), ...questions.filter(({ item }) => item.id === answered.id)];
  const { reviewedCommit } = done.at(-1)?.action ?? {};
  const shown = done.flatMap(settledBy);
  if (answered.decision?.answer?.optionId === "accept") carryAgentQuestions(sessionId, answered);
  for (const { item, action } of questions) {
    if (item.id === answered.id || item.status !== "open") continue;
    const sameCommit = action.reviewedCommit === reviewedCommit;
    if (!sameCommit && item.createdAt < answered.createdAt) continue;
    if (!action.pointsKept) {
      // From here on the session keeps them, and drops them only as it drops any other entry.
      carryPoints(sessionId, shownBy(action).slice(0, action.points?.length ?? 0).filter((point) => !answers(shown, point)));
      if (action.points) patchAcceptQuestion(item.id, { pointsKept: true });
    }
    if (answered.decision?.answer?.optionId === "accept" && answererKind(answered.decision.answer) !== "person" && isHardStop(item)) {
      // The accepted question did not say that this one needs a person.
      const point = pointOfQuestion(item, action);
      if (point.commit && !answers(shown, point)) carryPoints(sessionId, [point]);
    }
    if (answered.decision?.answer?.optionId === "accept" && answererKind(answered.decision.answer) === "person" && agentAsked(item, action)) {
      // The person accepted a question that did not show what the agent asked for here.
      const point = pointOfQuestion(item, action);
      const same = done.some((other) => answererKind(other.item.decision!.answer) === "person" && showsRequest(other.item, requestOf(item)) && other.action.reviewedCommit === reviewedCommit && other.action.otherReason === action.otherReason);
      if (!same && !answers(shown, point)) carryPoints(sessionId, [point]);
    }
    const why = done.some((other) => (!agentAsked(item, action) || showsRequest(other.item, requestOf(item))) && (!questionNeedsPerson(item.decision) || answererKind(other.item.decision!.answer) === "person") && other.action.reviewedCommit === reviewedCommit && other.action.otherReason === action.otherReason);
    const waits = shownBy(action).some((point) => carriedEscalations(sessionId).some((entry) => samePoint(entry, point)));
    if (sameCommit && reviewedCommit && item.createdAt <= answered.createdAt && action.points && !waits && (why || !action.otherReason)) closeAnswered(item, answered, reviewedCommit);
  }
}

/** Open questions about another commit of this work than `commit`. One that does not say its commit or what it showed is left alone. */
function openAboutOtherCommit(sessionId: string, commit: string | undefined): ReturnType<typeof acceptQuestions> {
  if (!commit) return [];
  return acceptQuestions(sessionId).filter(({ item, action }) => item.status === "open" && action.points && action.reviewedCommit && action.reviewedCommit !== commit);
}

/**
 * A question about a newer commit is about to be asked: what older open ones about other commits show, and nobody
 * answered, is kept on the session, so that the new one shows it as waiting. Not what the new one says anyway in the
 * same words, nor a missing review, or a request that needs no person, of an owner that has now reviewed.
 */
export function takeOverEarlier(sessionId: string, commit: string | undefined, points: readonly ReviewPoint[], decisions: readonly OwnerDecisionSummary[]): void {
  const answered = answeredQuestions(acceptQuestions(sessionId)).flatMap(settledBy);
  for (const { item, action } of openAboutOtherCommit(sessionId, commit)) {
    if (action.pointsKept) continue;
    const own = action.points!.map((point) => aboutCommit(point, action.reviewedCommit));
    carryPoints(sessionId, own.filter((point) => !answers(answered, point) && !points.some((other) => says(other, point))));
    patchAcceptQuestion(item.id, { pointsKept: true });
  }
  settleMissingReviews(sessionId, decisions);
}

/**
 * The newer question was asked: an older open one about another commit is closed once the newer one shows everything in it
 * that nobody answered, any other reason it was asked for included. Otherwise it stays.
 */
export function closeTakenOver(newer: AttentionItem, sessionId: string): void {
  const action = newer.decision?.action;
  if (newer.status !== "open" || action?.type !== "accept_work" || !action.reviewedCommit) return;
  const shown = shownBy(action);
  const waiting = carriedEscalations(sessionId);
  for (const { item, action: older } of openAboutOtherCommit(sessionId, action.reviewedCommit)) {
    if (item.id === newer.id || item.createdAt > newer.createdAt || !older.pointsKept) continue;
    if (older.otherReason && older.otherReason !== action.otherReason) continue;
    if (shownBy(older).some((point) => waiting.some((entry) => samePoint(entry, point)) && !shown.some((other) => says(other, point)))) continue;
    withdrawDecisionItem(item.id);
    recordAutopilotEvent({
      projectId: item.projectId,
      ruleId: item.decision!.ruleId,
      kind: "recorded",
      summary: `Closed an older question: ${item.title}`,
      outcome: `A newer question about commit ${action.reviewedCommit.slice(0, 12)} shows everything the older one, about commit ${older.reviewedCommit!.slice(0, 12)}, left unanswered.`,
      refs: { decisionId: item.id, newerDecisionId: newer.id }
    });
  }
}

function closeAnswered(item: AttentionItem, answered: AttentionItem, commit: string): void {
  withdrawDecisionItem(item.id);
  recordAutopilotEvent({
    projectId: item.projectId,
    ruleId: item.decision!.ruleId,
    kind: "recorded",
    summary: `Closed an older question: ${item.title}`,
    outcome: `A newer question about the same commit (${commit.slice(0, 12)}) was answered, and nothing the older one shows is still open.`,
    refs: { decisionId: item.id, answeredDecisionId: answered.id }
  });
}

/** Stores what these owners said for a person. The same words of the same owner are kept once, and that they need a person is never lost. Returns all entries. */
export function carryEscalations(sessionId: string, decisions: readonly OwnerDecisionSummary[], now: Date = new Date()): CarriedEscalation[] {
  return carryPoints(sessionId, escalationsOf(decisions).map(pointOf), now);
}

export function carryPoints(sessionId: string, points: readonly ReviewPoint[], now: Date = new Date()): CarriedEscalation[] {
  const entries = [...carriedEscalations(sessionId)];
  let added = 0;
  for (const point of points) {
    const at = entries.findIndex((entry) => samePoint(entry, point));
    const before = at < 0 ? undefined : entries[at];
    const mark = pointNeedsPerson(point) || (before && pointNeedsPerson(before));
    if (before?.commit === point.commit && before && Boolean(mark) === pointNeedsPerson(before)) continue;
    // Under an id no question has shown yet: the same words about another commit, or now said to need a person, take the older entry's place.
    const { needsPerson: _needs, calledOrdinary, ...rest } = point;
    entries.splice(at < 0 ? entries.length : at, at < 0 ? 0 : 1, { ...rest, ...(mark ? { needsPerson: true as const } : calledOrdinary ? { calledOrdinary } : {}), id: `esc-${randomBytes(6).toString("hex")}`, at: now.toISOString() });
    added += 1;
  }
  if (added) {
    patchSession(sessionId, { carriedEscalations: entries });
    logger.info("owners' questions for a person kept on the session", { sessionId, added, waiting: entries.length });
  }
  return entries;
}

/** Drops "could not review" entries and requests of owners that have now reviewed. An escalation, and what needs a person, stays, whatever the owner says now. */
export function settleMissingReviews(sessionId: string, decisions: readonly OwnerDecisionSummary[]): void {
  const reviewed = new Set(decisions.filter((decision) => decision.decision !== "unavailable" && !decision.folderUnverified).map((decision) => decision.ownerId));
  const entries = carriedEscalations(sessionId);
  const left = entries.filter((entry) => entry.kind === "escalate" || pointNeedsPerson(entry) || !reviewed.has(entry.ownerId));
  if (left.length < entries.length) patchSession(sessionId, { carriedEscalations: left.length ? left : undefined });
}

/**
 * An answer is about to go to the agent, which nothing can take back: what of the question still waits for a person after
 * it is kept first, so that an app that stops in between has it. Only adds; what the answer settles is dropped once the
 * agent has it (`settleShown`, `settleAgentQuestion`).
 */
export function keepForPerson(answered: AttentionItem): void {
  const action = answered.decision?.action;
  if (action?.type === "accept_work") carryPoints(action.sessionId, leftForPerson(answered, action, false));
  if (action?.type === "agent_question") carryPoints(action.sessionId, agentRequestLeft(answered));
}

/** What this answer leaves for a person of what its own question said, apart from entries that were on the session already. */
function leftForPerson(answered: AttentionItem, action: AcceptAction, accepted: boolean): ReviewPoint[] {
  if (answererKind(answered.decision!.answer) === "person") {
    if (!agentAsked(answered, action) || showsRequest(answered)) return [];
    return [requestOf(answered) ? agentRequest(requestOf(answered)!) : pointOfQuestion(answered, action)];
  }
  const open = shownBy(action).filter(pointNeedsPerson);
  if (agentAsked(answered, action) || (accepted && (isHardStop(answered) || (!open.length && questionNeedsPerson(answered.decision))))) open.push(pointOfQuestion(answered, action));
  return open;
}

/** The agent's own request for a person, unless a person answered a question that showed it whole. */
function agentRequestLeft(answered: AttentionItem): ReviewPoint[] {
  if (answered.decision!.ruleId !== AGENT_ASKED_RULE) return [];
  if (answererKind(answered.decision!.answer) === "person" && showsRequest(answered)) return [];
  return [agentRequest(requestOf(answered) ?? answered.detail)];
}

/**
 * This question was answered: the entries it showed are settled, and those it did not show stay. Where the answer is not a
 * person's, what needs one stays too, or is kept from now on, the agent's own request for a person included; `accepted`: so
 * is any question that needed one itself.
 * Returns whether something is left for a person.
 */
export function settleShown(answered: AttentionItem, accepted = false): boolean {
  const action = answered.decision?.action;
  if (action?.type !== "accept_work") return false;
  const { sessionId } = action;
  const person = answererKind(answered.decision!.answer) === "person";
  const shown = settledBy({ item: answered, action });
  const entries = carriedEscalations(sessionId);
  const left = entries.filter((entry) => (!person && pointNeedsPerson(entry)) || !((action.escalations?.includes(entry.id) && readIn(answered, entry) && (person || shown.some((point) => samePoint(point, entry)))) || answers(shown, entry)));
  const open = leftForPerson(answered, action, accepted);
  if (person && !open.length) {
    // Also what was kept from this very question while nobody had answered it.
    const own = pointOfQuestion(answered, action);
    const rest = left.filter((entry) => !samePoint(entry, own));
    if (rest.length < entries.length) patchSession(sessionId, { carriedEscalations: rest.length ? rest : undefined });
    return false;
  }
  if (left.length < entries.length) patchSession(sessionId, { carriedEscalations: left.length ? left : undefined });
  carryPoints(sessionId, open);
  return open.length > 0;
}

/** By the rule it was asked under, or beside another hard stop (`agentAsked`). */
const agentAsked = (item: AttentionItem, action: AcceptAction) => action.agentAsked === true || item.decision!.ruleId === AGENT_ASKED_RULE;

const agentRequest = (words: string): ReviewPoint => ({ ownerId: "agent", ownerName: "The agent", kind: "escalate", text: redactText(words.trim()), needsPerson: true });

/**
 * What is stored and shown of a message that asks for a person: all of it. What is asked can stand beside the words that
 * ask, or be read only with the rest, so nothing is picked out or cut. An answer settles it only if its question shows it.
 */
export const requestOfMessage = (message: string): string => redactText(message.trim());

/** The agent asked for a person in this message, and what comes next is not a question under that rule. */
export function carryAgentRequest(sessionId: string, message: string): void {
  carryPoints(sessionId, [agentRequest(requestOfMessage(message))]);
}

/** The agent's request a question is about, as stored with it; for a question of older code, from the turn it was asked for if that is still the last. */
function requestOf(item: AttentionItem): string | undefined {
  const action = item.decision!.action;
  if (action.type !== "accept_work" && action.type !== "agent_question") return undefined;
  if (action.request) return action.request;
  const turn = getSessionById(action.sessionId)?.agentTurn;
  return turn?.endedAt && turn.lastText && item.decision!.dedupeKey.endsWith(`:${turn.endedAt}`) ? requestOfMessage(turn.lastText) : undefined;
}

/** Whether the question put the agent's whole request, its own or another question's, before the person. Without it, an answer settles nothing of the request. */
function showsRequest(item: AttentionItem, request = requestOf(item)): boolean {
  return request !== undefined && holdsWords(item, request);
}

/** Whether a question about the turn that ended at `endedAt`, open or answered, shows this request of it. One of older code may not. */
const shownAboutTurn = (sessionId: string, endedAt: string, request: string): boolean => {
  const projectId = getSessionById(sessionId)?.projectId;
  return Boolean(projectId) && [`accept:${sessionId}:${endedAt}`, `agent_question:${sessionId}:${endedAt}`].some((key) => {
    const item = findDecisionByKey(projectId!, key);
    return item !== undefined && holdsWords(item, request);
  });
};

/**
 * The session goes on (`noteAgentWorking`) or ends (`transitionSession`) after a turn whose work nobody has concluded:
 * a request for a person in it is kept, unless a question shows it. What was said before the work started is not one.
 */
export function carryRequestOfTurn(sessionId: string): void {
  const turn = getSessionById(sessionId)?.agentTurn;
  if (!turn?.finished || !turn.endedAt || !personRequest(turn.lastText) || shownAboutTurn(sessionId, turn.endedAt, requestOfMessage(turn.lastText!))) return;
  carryAgentRequest(sessionId, turn.lastText!);
}

/**
 * Work is accepted, or ended without an answer, while a question of the agent's that asks for a person is open: its request
 * is kept, unless a person has just answered a question that shows it.
 */
export function carryAgentQuestions(sessionId: string, answered?: AttentionItem): void {
  const projectId = getSessionById(sessionId)?.projectId;
  const open = listAttentionItems({ projectIds: projectId ? [projectId] : [], status: "open" }).filter(({ decision }) => decision?.action.type === "agent_question" && decision.action.sessionId === sessionId && decision.ruleId === AGENT_ASKED_RULE);
  const byPerson = answererKind(answered?.decision?.answer) === "person";
  carryPoints(sessionId, open.map((item) => agentRequest(requestOf(item) ?? item.detail)).filter((point) => !byPerson || !holdsWords(answered!, point.text)));
}

/** A later turn is judged while the agent's request of an earlier one is still an open question: the later one must show it too. */
export function carryOpenRequests(sessionId: string, endedAt: string): void {
  const projectId = getSessionById(sessionId)?.projectId;
  if (!projectId) return;
  const points = listAttentionItems({ projectIds: [projectId] }).flatMap((item): ReviewPoint[] => {
    const action = item.decision?.action;
    if (item.status !== "open" || !action || item.decision!.dedupeKey.endsWith(`:${endedAt}`)) return [];
    if (action.type === "accept_work" && action.sessionId === sessionId && agentAsked(item, action)) return [pointOfQuestion(item, action)];
    return action.type === "agent_question" && action.sessionId === sessionId && item.decision!.ruleId === AGENT_ASKED_RULE ? [agentRequest(requestOf(item) ?? item.detail)] : [];
  });
  carryPoints(sessionId, points);
}

/**
 * A question of the agent alone was answered or its work stopped. Its request for a person is settled by a person's answer
 * only, and only when the question showed it whole.
 */
export function settleAgentQuestion(answered: AttentionItem): void {
  const action = answered.decision?.action;
  if (action?.type !== "agent_question" || answered.decision!.ruleId !== AGENT_ASKED_RULE) return;
  const { sessionId } = action;
  const kept = agentRequestLeft(answered);
  if (kept.length) return void carryPoints(sessionId, kept);
  const point = agentRequest(requestOf(answered) ?? answered.detail);
  const entries = carriedEscalations(sessionId);
  const left = entries.filter((entry) => !samePoint(entry, point));
  if (left.length < entries.length) patchSession(sessionId, { carriedEscalations: left.length ? left : undefined });
}

const isHardStop = (item: AttentionItem) => item.decision!.ruleId.startsWith("hard_stop:");

function pointOfQuestion(item: AttentionItem, action: AcceptAction): ReviewPoint {
  const weakened = [...new Set([...(action.weakenings ?? []), ...(action.securityReview ?? []).flatMap((review) => review.weakened)])];
  const why = [action.otherReason ?? item.detail.slice(0, 1000), weakened.length && `It weakens a security policy, or may: ${weakened.join(", ")}.`].filter(Boolean).join(" ");
  return { ownerId: "app", ownerName: "The app", kind: "escalate", text: redactText(`${why} No person has answered this.`), needsPerson: true, ...(action.reviewedCommit ? { commit: action.reviewedCommit } : {}) };
}

/** The entries for a person, one text each: what the owners said first, then the session's own words, marked line by line. */
export function escalationsForPerson(entries: readonly CarriedEscalation[]): string[] {
  return [...escalationLines(entries.filter((entry) => !isSessionWords(entry))), ...entries.filter(isSessionWords).map((entry) => `${entry.ownerName} ${KIND_WORDS[entry.kind]}:\n${quotedLines(entry.text)}`)];
}

/** What a question about the work says about the entries that still wait; "" without any. */
export function escalationNote(entries: readonly CarriedEscalation[]): string {
  if (!entries.length) return "";
  return `This was left for a person, and nobody has answered it yet:\n${escalationsForPerson(entries).map((line) => `- ${line}`).join("\n")}`;
}

/**
 * The session ended with entries nobody was asked about, and nothing later will ask: a person is told. The entries stay
 * on the session, so work that is resumed still asks.
 */
export function reportUnansweredEscalations(sessionId: string): void {
  const session = getSessionById(sessionId);
  const entries = session?.carriedEscalations ?? [];
  if (!session || !entries.length) return;
  createAttentionItem({
    projectId: session.projectId,
    severity: "warning",
    title: `${sessionId} ended before anybody answered what was left for a person`,
    detail: escalationNote(entries),
    recommendation: "Read what was asked. If the work is done again, keep it in mind for the next session.",
    link: `/projects/${session.projectId}/sessions/${sessionId}`
  });
}
