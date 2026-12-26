/**
 * One review per unchanged change. A turn that changed nothing (an answer, a host update) is checked again;
 * an owner that already reviewed exactly this work is not asked a second time: its stored answer is used.
 *
 * Exactly this work means that everything the owner is told and judges by is the same, one hash over all of it: the
 * commit and its whole diff, the commit the base branch is at (any move of it counts), the owner's instructions, version
 * and paths, the rules of its that are accepted or proposed, its model, the login the call would run on and the environment it would get (`oneShotCallFingerprint`,
 * lib/claude/one-shot-login.ts), the task, the plan, what earlier reviews asked for, and every answer given about this
 * session. A one-shot call reads no settings file of the project's user or of the session's folder, so none is looked at.
 * What is left out on purpose is what the run of the same work writes with every turn: the agent's closing message, which
 * is a claim, and the results of the checks and reviews themselves.
 *
 * Reused only within one running process of the app: a restart may bring other review rules, other arguments that isolate
 * the call or another CLI, which nothing here can name.
 *
 * Only an approval or an escalation is kept. A review that did not run or did not count, a request for changes, and
 * anything that cannot be read lead to a new review.
 */
import { createHash, randomUUID } from "node:crypto";

import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { describeOpenProposals } from "@/lib/playbooks/instruction-proposals";
import { oneShotCallFingerprint } from "@/lib/claude/one-shot-login";
import { baseInstructions } from "@/lib/developer-profile";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { getCurrentPlaybookVersionNumber, getSessionById, listAttentionItems, ownerReviewsKey, readMetadataValue, writeMetadataValue } from "@/lib/mock-db";
import { isInstructionsFile } from "@/lib/playbooks/builder-instructions";
import { concernsSession, reviewChangeAsOwner } from "@/lib/playbooks/owner-review";
import type { ChangeSet, OwnerDecisionSummary, OwnerGateDeps, OwnerMatch, PreviousRound } from "@/lib/playbooks/owner-review";
import { ownerCodeRoot } from "@/lib/playbooks/owner-run";
import { resolveProjectUnixIdentity } from "@/lib/project-user-runtime";
import type { Playbook } from "@/lib/types";

const logger = getLogger("playbooks.review-reuse");

/**
 * How finished work is reviewed: what a reviewer reads, on its own and from the app, and what counts as an answer. Raise it
 * with a change after which earlier answers must not count: reviews finished before are then run once more for a turn that
 * is still being checked (`evaluateDeliveryTurn`, lib/workflows/delivery.ts). 1: calls that load nothing agents can write.
 */
export const REVIEW_METHOD = 1;

const globalProcess = globalThis as typeof globalThis & { __rfReviewProcess?: string };
const processId = () => (globalProcess.__rfReviewProcess ??= randomUUID());

interface StoredReview {
  fingerprint: string;
  decision: OwnerDecisionSummary;
}

/**
 * `reviewChangeAsOwner` for finished work, unless this owner already gave a counted review of exactly this work.
 * `sentBack` is everything the work was sent back for so far, which the notes show among the rest of the run.
 */
export async function reviewUnlessUnchanged(
  sessionId: string,
  match: OwnerMatch,
  change: ChangeSet,
  deps: OwnerGateDeps = {},
  notes = "",
  previous?: PreviousRound,
  sentBack: readonly string[] = []
): Promise<OwnerDecisionSummary> {
  // Taken before the review: an answer given meanwhile makes the next turn a new review.
  const requested = [...sentBack, previous?.requests ?? "", previous?.sessionWords ?? ""];
  const fingerprint = fingerprintOf(sessionId, match, change, deps, requested);
  const known = fingerprint ? storedReviews(sessionId)[match.playbook.id] : undefined;
  if (known && known.fingerprint === fingerprint && counts(known.decision, change)) {
    const projectId = getSessionById(sessionId)!.projectId;
    recordAutopilotEvent({
      projectId,
      ruleId: "owner_review",
      kind: "automatic",
      summary: `${match.playbook.name} on session ${sessionId}: ${known.decision.decision}, as before`,
      outcome: "Not reviewed again: the commit, the base branch and the instructions are the ones already reviewed.",
      refs: { playbookId: match.playbook.id, sessionId, ...(known.decision.runId ? { runId: known.decision.runId } : {}) }
    });
    logger.info("owner review reused for unchanged work", { projectId, sessionId, playbookId: match.playbook.id, decision: known.decision.decision });
    return known.decision;
  }
  const decision = await reviewChangeAsOwner(sessionId, match, change, deps, notes, previous, { coverUnseen: true });
  // Kept only when nothing has changed since: the review may have run on another login than the one looked at before it.
  if (fingerprint && counts(decision, change) && fingerprintOf(sessionId, match, change, deps, requested) === fingerprint) {
    // Read again: another owner's step may have stored its own meanwhile.
    writeMetadataValue(ownerReviewsKey(sessionId), JSON.stringify({ ...storedReviews(sessionId), [match.playbook.id]: { fingerprint, decision } satisfies StoredReview }));
  }
  return decision;
}

const counts = (decision: OwnerDecisionSummary, change: ChangeSet) =>
  (decision.decision === "approve" || decision.decision === "escalate") && !decision.folderUnverified && decision.judgedCommit !== undefined && decision.judgedCommit === change.judged?.commit;

function storedReviews(sessionId: string): Record<string, StoredReview> {
  try {
    const stored: unknown = JSON.parse(readMetadataValue(ownerReviewsKey(sessionId)) || "{}");
    return stored && typeof stored === "object" ? (stored as Record<string, StoredReview>) : {};
  } catch (error) {
    logger.warn("could not read the stored owner reviews", { sessionId, error: serializeError(error) });
    return {};
  }
}

/** Undefined: something the review rests on cannot be named, so nothing is reused and nothing is kept. */
function fingerprintOf(sessionId: string, match: OwnerMatch, change: ChangeSet, deps: OwnerGateDeps, requested: readonly string[]): string | undefined {
  const session = getSessionById(sessionId);
  if (!session || !change.judged || !change.baseTip) return undefined;
  // The owner's documents are part of the commit only when it reads them in the session's own worktree.
  if (!session.worktreePath || (deps.repoRoot ?? ownerCodeRoot(session.projectId, sessionId)) !== session.worktreePath) return undefined;
  // Such a review also decides which rules planners and builders get, which is judged each time.
  if (change.files.some(isInstructionsFile)) return undefined;
  try {
    const call = oneShotCallFingerprint(session.projectId, resolveProjectUnixIdentity(session.projectId));
    if (!call) return undefined;
    const owner = match.playbook as Playbook;
    const answers = listAttentionItems({ projectIds: [session.projectId] })
      .filter((item) => item.decision?.answer && concernsSession(item.decision.action, session))
      .map((item) => [item.id, item.decision!.answer!.optionId, item.decision!.answer!.answeredAt])
      .sort();
    const basis = [
      processId(),
      change,
      {
        id: owner.id,
        name: owner.name,
        version: getCurrentPlaybookVersionNumber(owner.id),
        role: baseInstructions(owner),
        instructions: owner.instructions,
        templateKey: owner.templateKey,
        ownedPaths: owner.ownedPaths,
        reviewPaths: owner.reviewPaths,
        model: owner.model,
        call,
        effort: owner.effort,
        budget: owner.budget,
        accepted: owner.builderInstructions,
        proposals: describeOpenProposals(owner)
      },
      [match.owned, match.watched, match.codeRuleFiles],
      // The lists Security compares the diff with (decision 0060): a new report's loosenings are judged again.
      [session.initialPrompt, session.plan, requested, session.reportedLoosenings?.built ?? null, session.reportedLoosenings?.loosenings ?? null],
      answers
    ];
    return createHash("sha256").update(JSON.stringify(basis)).digest("hex");
  } catch (error) {
    logger.warn("could not tell whether finished work was reviewed before", { projectId: session.projectId, sessionId, error: serializeError(error) });
    return undefined;
  }
}
