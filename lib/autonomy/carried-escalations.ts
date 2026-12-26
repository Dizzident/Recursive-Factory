/**
 * Owners' questions for a person that travel with a send-back. When one owner asks for changes and another asks for a
 * person (or could not review), the requests go back to the agent first; what the other owner said is stored on the
 * session before the agent starts, so a restart, a failed session, a reached limit or a new commit does not lose it.
 *
 * An entry leaves the session in two ways only: a person answered a question that showed it, or, for a review that could
 * not run, that owner reviewed a later round. An escalation is not settled by a later approval of the same owner.
 */
import { randomBytes } from "node:crypto";

import { getLogger } from "@/lib/logging/logger";
import { createAttentionItem, getSessionById, patchSession } from "@/lib/mock-db";
import type { OwnerDecisionSummary } from "@/lib/playbooks/owner-review";
import { redactText } from "@/lib/playbooks/text";
import type { CarriedEscalation } from "@/lib/types";

const logger = getLogger("autonomy.carried-escalations");

const asksOrMissing = (decision: OwnerDecisionSummary) => decision.decision === "escalate" || decision.decision === "unavailable";

/** The owners that asked for a person or could not review. */
export function escalationsOf(decisions: readonly OwnerDecisionSummary[]): OwnerDecisionSummary[] {
  return decisions.filter(asksOrMissing);
}

/** One line per entry, for the agent, later reviewers and a person. */
export function escalationLines(entries: ReadonlyArray<Pick<CarriedEscalation, "ownerName" | "kind" | "text">>): string[] {
  return entries.map((entry) => (entry.kind === "escalate" ? `${entry.ownerName} asked for a person: ${entry.text}` : `${entry.ownerName} could not review it: ${entry.text}`));
}

/** The same lines as they go back with other owners' requests, to the agent and to the owners' next review. */
export function linesForAgent(entries: readonly CarriedEscalation[]): string[] {
  return escalationLines(entries).map((line) => `${line} [For a person, who is asked when your work returns. Do not answer it yourself; say in your report if your fix settles it.]`);
}

export function carriedEscalations(sessionId: string): CarriedEscalation[] {
  return getSessionById(sessionId)?.carriedEscalations ?? [];
}

/** Stores what these owners said for a person. The same words of the same owner are kept once. Returns all entries. */
export function carryEscalations(sessionId: string, decisions: readonly OwnerDecisionSummary[], now: Date = new Date()): CarriedEscalation[] {
  const entries = [...carriedEscalations(sessionId)];
  const before = entries.length;
  for (const decision of escalationsOf(decisions)) {
    const kind = decision.decision === "escalate" ? "escalate" : "unavailable";
    // Whole: Security's own requests can stand in the summary of its escalation. A verdict's fields are cut when it is read.
    const text = redactText([decision.summary, decision.recommendation && `Recommendation: ${decision.recommendation}`].filter(Boolean).join(" "));
    if (entries.some((entry) => entry.ownerId === decision.ownerId && entry.kind === kind && entry.text === text)) continue;
    entries.push({
      id: `esc-${randomBytes(6).toString("hex")}`,
      ownerId: decision.ownerId,
      ownerName: decision.ownerName,
      kind,
      text,
      ...(decision.judgedCommit ? { commit: decision.judgedCommit } : {}),
      at: now.toISOString()
    });
  }
  if (entries.length > before) {
    patchSession(sessionId, { carriedEscalations: entries });
    logger.info("owners' questions for a person carried with a send-back", { sessionId, added: entries.length - before, waiting: entries.length });
  }
  return entries;
}

/** Drops "could not review" entries of owners that have now reviewed. An escalation stays, whatever the owner says now. */
export function settleMissingReviews(sessionId: string, decisions: readonly OwnerDecisionSummary[]): void {
  const reviewed = new Set(decisions.filter((decision) => decision.decision !== "unavailable" && !decision.folderUnverified).map((decision) => decision.ownerId));
  const entries = carriedEscalations(sessionId);
  const left = entries.filter((entry) => entry.kind !== "unavailable" || !reviewed.has(entry.ownerId));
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
