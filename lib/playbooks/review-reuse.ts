/**
 * One review per unchanged change. A turn that changed nothing (an answer, a host update) is checked again;
 * an owner that already reviewed exactly this work is not asked a second time: its stored answer is used.
 *
 * Exactly this work means that everything the owner is told and judges by is the same, one hash over all of it: the
 * commit and its whole diff, the commit the base branch is at (any move of it counts), the owner's instructions, version
 * and paths, its model and what decides the default model (`modelSources`), the task, the plan, what earlier reviews asked for, and every answer a person gave about this session. What
 * is left out on purpose is what the run of the same work writes with every turn: the agent's closing message, which is a
 * claim, and the results of the checks and reviews themselves.
 *
 * Reused only within one running process of the app: a restart may bring other review rules, which nothing here can name.
 *
 * Only an approval or an escalation is kept. A review that did not run or did not count, a request for changes, and
 * anything that cannot be read lead to a new review.
 */
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";

import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { baseInstructions } from "@/lib/developer-profile";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { getCurrentPlaybookVersionNumber, getSessionById, listAttentionItems, ownerReviewsKey, readMetadataValue, writeMetadataValue } from "@/lib/mock-db";
import { isInstructionsFile } from "@/lib/playbooks/builder-instructions";
import { concernsSession, reviewChangeAsOwner } from "@/lib/playbooks/owner-review";
import type { ChangeSet, OwnerDecisionSummary, OwnerGateDeps, OwnerMatch, PreviousRound } from "@/lib/playbooks/owner-review";
import { ownerCodeRoot } from "@/lib/playbooks/owner-run";
import { readProjectFile } from "@/lib/project-files";
import { resolveProjectUnixIdentity } from "@/lib/project-user-runtime";
import type { Playbook } from "@/lib/types";

const logger = getLogger("playbooks.review-reuse");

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
  const fingerprint = fingerprintOf(sessionId, match, change, deps, [...sentBack, previous?.requests ?? ""]);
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
  if (fingerprint && counts(decision, change)) {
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

const MODEL_ENV = /^ANTHROPIC_(MODEL|SMALL_FAST_MODEL|DEFAULT_[A-Z]+_MODEL)$/;
const SETTINGS_FILES = [".claude/settings.json", ".claude/settings.local.json"];

/**
 * What Claude Code takes its default model from, and what can replace a model that is named: the variables the run gets
 * and the settings files of the project's user and of the session's folder, read as that user. Throws when a file is there
 * and cannot be read. What the CLI itself takes as its default without any of these is not known to the app.
 */
function modelSources(projectId: string, folder: string): unknown[] {
  const env = Object.entries(process.env).filter(([name]) => MODEL_ENV.test(name)).sort();
  const user = resolveProjectUnixIdentity(projectId);
  return [env, ...[join(user.homeDir, SETTINGS_FILES[0]), ...SETTINGS_FILES.map((file) => join(folder, file))].map((path) => readProjectFile(user, path) ?? null)];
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
        modelSources: modelSources(session.projectId, session.worktreePath),
        effort: owner.effort,
        budget: owner.budget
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
