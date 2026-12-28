/**
 * One check before any push of a session's branch (point 1 of the review of batch 2; decision 0062): nothing is pushed
 * while something the push publishes (`takesEffectWhenPushed`: a secret, or what could not be read) has no person's yes
 * for exactly that commit. Every route that publishes work goes through `pushSessionWork` (lib/mock-db.ts), which asks
 * `publishRefusal` first; the check itself is written only by the app (`recordPublishCheck`), never from what an agent
 * or a request says.
 */
import { getLogger, serializeError } from "@/lib/logging/logger";
import { getSessionById, getUserById, listPublishQuestionsOf, patchSession } from "@/lib/mock-db";
import type { PublishCheck, Session } from "@/lib/types";

import { personAnswered } from "./answers";
import type { MustAskEffect } from "./effects";
import { mergeYeses } from "./spent";
import { takesEffectWhenPushed } from "./when";

const logger = getLogger("must-ask");

/** What the session page says while the app has not checked the version to be pushed. */
export const NOT_CHECKED_YET =
  "Not pushed yet: the app has not checked this version of the work for anything that needs your yes before it is published. It checks it by itself on its next pass, and then pushes it, or asks you first.";
/** What the session page says while a person's yes is missing. */
export const WAITS_FOR_YES = "Not pushed: it holds something you decide yourself before it is published. You are asked in Needs your yes; it is pushed after your yes.";

/** What the session page says after a person kept the work unpublished. */
export function keptUnpublished(name: string, at: string): string {
  return `Not pushed: ${name} chose to keep this work unpublished on ${at.slice(0, 10)}. It stays unpublished. To publish it later, press "Push branch" on this page: the app checks it again and asks first.`;
}
/** What the session page says when the app cannot tell which commit of the branch it would check. */
export const CANNOT_CHECK =
  "Not pushed: the app cannot tell which version of this work's branch it would publish (the branch may be gone, or it shares no history with the project), so it cannot check it. The app tries again on each pass; until then it stays unpublished. Open the session and ask an administrator to look at the branch.";

/** Stores the app's check of the work at `commit`: what a push of it would publish, before any yes. */
export function recordPublishCheck(sessionId: string, check: { commit: string; from: string; effects: readonly MustAskEffect[] }): PublishCheck | undefined {
  const stored: PublishCheck = { commit: check.commit, from: check.from, effects: check.effects.filter((effect) => takesEffectWhenPushed(effect)), at: new Date().toISOString() };
  try {
    return patchSession(sessionId, { publishCheck: stored }) ? stored : undefined;
  } catch (error) {
    logger.error("could not store the check before a push", { sessionId, error: serializeError(error) });
    return undefined;
  }
}

/** What of the stored check a person has not said yes to for its commit. */
export function openAtPush(session: Pick<Session, "id" | "projectId" | "publishCheck">): MustAskEffect[] {
  const check = session.publishCheck;
  if (!check) return [];
  const answered = mergeYeses(session.projectId, { sessionId: session.id, commit: check.commit }, true);
  return check.effects.filter(({ fingerprint }) => !answered.has(fingerprint));
}

export type PublishRefusal = { reason: "unchecked" | "needs_yes" | "kept"; message: string };

/**
 * A person's "Keep it unpublished" for exactly this commit, while it is the last answer about that commit and no question
 * about it is open: it still holds when the session is completed again without a new commit (review of 06371662). Only
 * "Push branch", which asks anew, or a new commit ends it.
 */
function keptFor(session: Pick<Session, "id" | "projectId">, commit: string): { name: string; at: string } | undefined {
  const mine = listPublishQuestionsOf(session.projectId, session.id).filter(({ decision }) => decision?.action.type === "record_only" && decision.action.topic === "publish" && decision.action.commit === commit);
  if (mine.some(({ status }) => status === "open")) return undefined;
  const answered = mine.filter(({ status, decision }) => status === "answered" && decision?.answer).sort((one, other) => one.decision!.answer!.answeredAt.localeCompare(other.decision!.answer!.answeredAt)).at(-1);
  const answer = answered?.decision?.answer;
  if (!answer || answer.optionId !== "keep" || !personAnswered(answer)) return undefined;
  return { name: getUserById(answer.answeredByUserId)?.username ?? "a person", at: answer.answeredAt };
}

/**
 * Why the session's branch may not be pushed now; undefined when it may, at `commit` only (the push is told to send the
 * branch only while it is there). Fails closed: no check, or one that cannot be read, refuses.
 */
export function publishRefusal(sessionId: string): ({ refused: PublishRefusal } | { commit: string }) {
  try {
    const session = getSessionById(sessionId);
    const check = session?.publishCheck;
    if (!session || !check?.commit) return { refused: { reason: "unchecked", message: NOT_CHECKED_YET } };
    if (openAtPush(session).length) {
      const kept = keptFor(session, check.commit);
      return { refused: kept ? { reason: "kept", message: keptUnpublished(kept.name, kept.at) } : { reason: "needs_yes", message: WAITS_FOR_YES } };
    }
    return { commit: check.commit };
  } catch (error) {
    logger.error("could not tell whether work may be pushed", { sessionId, error: serializeError(error) });
    return { refused: { reason: "unchecked", message: NOT_CHECKED_YET } };
  }
}
