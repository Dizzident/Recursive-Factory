/**
 * Owners' questions for a person that travel with a send-back. When one owner asks for changes and another asks for a
 * person (or could not review), the requests go back to the agent first; what the other owner said is stored on the
 * session before the agent starts, so a restart, a failed session, a reached limit or a new commit does not lose it.
 *
 * The same store takes what an owner said while a person answered another question about the work: an answer settles what
 * its question showed and nothing else, so the rest is kept here and the review of the merge holds the work for it.
 *
 * An entry leaves the session in two ways only: a person answered a question that showed it, or, for a review that could
 * not run and for a request, that owner reviewed a later round. An escalation is not settled by a later approval of the
 * same owner.
 */
import { randomBytes } from "node:crypto";

import { getLogger } from "@/lib/logging/logger";
import { createAttentionItem, getSessionById, listAttentionItems, patchSession } from "@/lib/mock-db";
import { everyReason } from "@/lib/playbooks/owner-review";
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

/** One line per entry, for the agent, later reviewers and a person. */
export function escalationLines(entries: ReadonlyArray<Pick<CarriedEscalation, "ownerName" | "kind" | "text">>): string[] {
  return entries.map((entry) => `${entry.ownerName} ${KIND_WORDS[entry.kind]}: ${entry.text}`);
}

/** The same lines as they go back with other owners' requests, to the agent and to the owners' next review. */
export function linesForAgent(entries: readonly CarriedEscalation[]): string[] {
  return entries.map((entry) => (entry.kind === "request" ? escalationLines([entry])[0] : `${escalationLines([entry])[0]} [For a person, who is asked when your work returns. Do not answer it yourself; say in your report if your fix settles it.]`));
}

export function carriedEscalations(sessionId: string): CarriedEscalation[] {
  return getSessionById(sessionId)?.carriedEscalations ?? [];
}

const samePoint = (a: ReviewPoint, b: ReviewPoint) => a.ownerId === b.ownerId && a.kind === b.kind && a.text === b.text;

/** What one owner said that is not an approval. Whole: Security's own requests can stand in the summary of its escalation. */
function pointOf(decision: OwnerDecisionSummary): ReviewPoint {
  const reasons = everyReason(decision);
  const text = [decision.summary, ...(reasons.length ? [`Requests: ${reasons.join("; ")}`] : []), decision.recommendation && `Recommendation: ${decision.recommendation}`];
  return {
    ownerId: decision.ownerId,
    ownerName: decision.ownerName,
    kind: decision.decision === "escalate" ? "escalate" : decision.decision === "unavailable" ? "unavailable" : "request",
    text: redactText(text.filter(Boolean).join(" ")),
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

/**
 * The points no question showed that a person answered with "accept" or a note to the agent. Only a question about the
 * very same commit counts, and only the same words: a new wording may be a new concern. A question asked before `points`
 * existed counts as having shown nothing.
 */
export function unansweredPoints(sessionId: string, points: readonly ReviewPoint[], commit: string | undefined): ReviewPoint[] {
  const shown = acceptQuestions(sessionId)
    .filter(({ item, action }) => ["accept", "keep_going"].includes(item.decision!.answer?.optionId ?? "") && commit && action.reviewedCommit === commit)
    .flatMap(({ action }) => action.points ?? []);
  return points.filter((point) => !shown.some((other) => samePoint(point, other)));
}

/** The question exists already and may show less: what it does not show is kept. */
export function carryUnshown(sessionId: string, question: AttentionItem, points: readonly ReviewPoint[]): void {
  const action = question.decision?.action;
  const shown = action?.type === "accept_work" ? (action.points ?? []) : [];
  carryPoints(sessionId, points.filter((point) => !shown.some((other) => samePoint(point, other))));
}

/** The lines a question still needs so that it shows everything the review left open; "" when its text has it all. */
export function unshownNote(text: string, review: OwnerGateResult): string {
  if (review.status === "none") return "";
  const missing = review.decisions.filter((decision) => decision.decision !== "approve" && [decision.summary, ...everyReason(decision), decision.recommendation ?? ""].some((part) => !text.includes(part)));
  return missing.length ? `\n\nWhat the owners left open:\n${escalationLines(missing.map(pointOf)).map((line) => `- ${line}`).join("\n")}` : "";
}

/**
 * A person answered one of several open questions about this work: what only another one about the same commit, or a
 * newer one, shows is kept for a person. An older question about another commit is superseded by the reviews since.
 */
export function carryOtherQuestions(answered: AttentionItem, sessionId: string): void {
  const questions = acceptQuestions(sessionId);
  const { points: shown = [], reviewedCommit } = questions.find(({ item }) => item.id === answered.id)?.action ?? {};
  const others = questions
    .filter(({ item, action }) => item.id !== answered.id && item.status === "open" && (action.reviewedCommit === reviewedCommit || item.createdAt >= answered.createdAt))
    .flatMap(({ action }) => action.points ?? []);
  carryPoints(sessionId, others.filter((point) => !shown.some((other) => samePoint(point, other))));
}

/** Stores what these owners said for a person. The same words of the same owner are kept once. Returns all entries. */
export function carryEscalations(sessionId: string, decisions: readonly OwnerDecisionSummary[], now: Date = new Date()): CarriedEscalation[] {
  return carryPoints(sessionId, escalationsOf(decisions).map(pointOf), now);
}

export function carryPoints(sessionId: string, points: readonly ReviewPoint[], now: Date = new Date()): CarriedEscalation[] {
  const entries = [...carriedEscalations(sessionId)];
  const before = entries.length;
  for (const point of points) {
    if (!entries.some((entry) => samePoint(entry, point))) entries.push({ ...point, id: `esc-${randomBytes(6).toString("hex")}`, at: now.toISOString() });
  }
  if (entries.length > before) {
    patchSession(sessionId, { carriedEscalations: entries });
    logger.info("owners' questions for a person kept on the session", { sessionId, added: entries.length - before, waiting: entries.length });
  }
  return entries;
}

/** Drops "could not review" entries and requests of owners that have now reviewed. An escalation stays, whatever the owner says now. */
export function settleMissingReviews(sessionId: string, decisions: readonly OwnerDecisionSummary[]): void {
  const reviewed = new Set(decisions.filter((decision) => decision.decision !== "unavailable" && !decision.folderUnverified).map((decision) => decision.ownerId));
  const entries = carriedEscalations(sessionId);
  const left = entries.filter((entry) => entry.kind === "escalate" || !reviewed.has(entry.ownerId));
  if (left.length < entries.length) patchSession(sessionId, { carriedEscalations: left.length ? left : undefined });
}

/** A person answered a question that showed these entries. Entries it did not show stay. */
export function settleShownEscalations(sessionId: string, shown: readonly string[] | undefined): void {
  if (!shown?.length) return;
  const entries = carriedEscalations(sessionId);
  const left = entries.filter((entry) => !shown.includes(entry.id));
  if (left.length < entries.length) patchSession(sessionId, { carriedEscalations: left.length ? left : undefined });
}

/** What a question about the work says about the entries that still wait; "" without any. */
export function escalationNote(entries: readonly CarriedEscalation[]): string {
  if (!entries.length) return "";
  return `The owners left this for a person, and nobody has answered it yet:\n${escalationLines(entries).map((line) => `- ${line}`).join("\n")}`;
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
    title: `${sessionId} ended before anybody answered what its owners asked`,
    detail: escalationNote(entries),
    recommendation: "Read what the owners asked. If the work is done again, keep it in mind for the next session.",
    link: `/projects/${session.projectId}/sessions/${sessionId}`
  });
}
