/**
 * The review of a merge before rf/integration moves to it (lib/integration.ts): owners review the exact change the merge
 * would make, and a change to a protected file asks a person. This file holds the rules for when that review is skipped;
 * a change to it needs a person (`diffHardStopPaths`).
 */
import { getLogger, serializeError } from "@/lib/logging/logger";
import { getSessionById, patchSession } from "@/lib/mock-db";
import {
  changeRequestLines,
  combineOwnerDecisions,
  describeOwnerDecisions,
  diffHardStopPaths,
  ownerMatches,
  readCommitChange,
  reversalNote,
  reviewChangeAsOwner,
  withIntegrationRequests
} from "@/lib/playbooks/owner-review";
import type { ChangeSet, OwnerDecisionSummary, OwnerMatch } from "@/lib/playbooks/owner-review";
import { MAX_REASON_CHARS } from "@/lib/playbooks/owner-run";
import type { OwnerRunDeps } from "@/lib/playbooks/owner-run";
import { QUALITY_MANAGER_TEMPLATE_KEY } from "@/lib/playbooks/owner-templates";
import { redactText, truncateAtSentence } from "@/lib/playbooks/text";
import type { AsyncRunResult } from "@/lib/project-user-runtime";
import type { Session, SessionReviewRecord } from "@/lib/types";

const logger = getLogger("integration.review");

const MAX_NAMED_FILES = 15;
const MAX_SUMMARY_CHARS = 4000;

export type MergeReview =
  | { verdict: "pass" }
  | { verdict: "changes"; reasons: string[] }
  /** A person decides. `concerns` is what the agent and later reviewers are told if the work is sent back. */
  | { verdict: "hold"; summary: string; concerns: string[] };

export interface MergeReviewInput {
  session: Session;
  /** The integration worktree: the only place the owners read while they review. */
  path: string;
  /** rf/integration before the merge. */
  before: string;
  /** The merge commit and its tree. */
  merged: string;
  tree: string;
  /** One hardened git command in `path`. */
  git: (args: string[]) => AsyncRunResult;
  owner?: OwnerRunDeps;
}

const clean = (text: string) => truncateAtSentence(redactText(text), MAX_REASON_CHARS);

/**
 * Whether the record is about exactly this merge result: the same tree, judged from the very commit the merge starts from.
 * Then what the merge changes is what was judged. From any other commit it may bring in content that was never looked at,
 * or drop work combined since (`git merge -s ours`), with the tree still the recorded one.
 */
function isApprovedResult(input: MergeReviewInput, record: SessionReviewRecord | undefined): record is SessionReviewRecord {
  return Boolean(record?.tree) && record!.tree === input.tree && record!.from === input.before;
}

function hold(summary: string, concerns: string[] = []): MergeReview {
  return { verdict: "hold", summary: truncateAtSentence(redactText(summary), MAX_SUMMARY_CHARS), concerns: concerns.length ? concerns.map(clean) : [clean(summary)] };
}

export async function reviewMergedChange(input: MergeReviewInput): Promise<MergeReview> {
  const { session } = input;
  const projectId = session.projectId;
  const context = { projectId, sessionId: session.id };
  const stored = getSessionById(session.id);
  // Before anything else, and without asking the owners: nothing they answer now would let it in.
  if (stored?.integrationState?.reacceptanceRequired) {
    logger.info("integration holds work until a person accepts it again", context);
    return hold(
      "A person kept this work out, or it could not be sent back to the agent. A retry does not combine it: send it back, and accept it when it is finished.",
      stored.integrationState.reviewRequests
    );
  }
  // Work that was ever held gets no credit for an earlier approval: a person's "accept the work" alone never combines
  // it. The owners are asked about this exact merge, and a protected file holds it again.
  const heldBefore = Boolean(stored?.integrationState?.personMustAccept);
  const record = heldBefore ? undefined : stored?.reviewRecord;
  const approved = isApprovedResult(input, record) ? record : undefined;
  // A person accepted this very result: nothing is asked again.
  if (approved?.personAccepted) {
    logger.info("integration review skipped: a person accepted this result", context);
    return { verdict: "pass" };
  }

  const change = await readCommitChange(async (args) => input.git(args), input.before, input.merged);
  if (!change) return hold("The app could not read what the merge changes, so nothing could be reviewed.");

  const protectedFiles = diffHardStopPaths(change.files);
  const protectedNote = protectedFiles.length
    ? `The merge changes protected files, which always need a person: ${protectedFiles.slice(0, MAX_NAMED_FILES).join(", ")}${protectedFiles.length > MAX_NAMED_FILES ? `, and ${protectedFiles.length - MAX_NAMED_FILES} more` : ""}.${heldBefore ? " This work was held before, so no earlier acceptance counts for it." : ""}`
    : "";
  const matches = ownerMatches(projectId, change.files, { sessionId: session.id, change, log: true });
  const ownersSkipped = Boolean(approved?.ownersApproved) && matches.every((match) => approved!.ownerIds.includes(match.playbook.id));
  const quoted = change.files.filter((file) => file.startsWith('"'));
  if (quoted.length) return hold(`The app could not read all of the merge: ${quoted.slice(0, MAX_NAMED_FILES).join(", ")}.`);
  if (ownersSkipped || !matches.length) {
    if (ownersSkipped) logger.info("integration owner review skipped: the owners approved this result", context);
    return protectedNote ? hold(protectedNote) : { verdict: "pass" };
  }

  const decisions = await askOwners(input, change, matches);
  const combined = combineOwnerDecisions(decisions);
  logger.info("integration review finished", { ...context, owners: decisions.map((decision) => `${decision.ownerName}:${decision.decision}`) });
  // An owner told of unread content must escalate; an approval that did not is not relied on.
  const unread = [
    ...new Set([
      ...change.files.filter((file) => change.diffs[file] === undefined || change.incomplete?.includes(file)),
      ...decisions.flatMap((decision) => decision.unseen ?? [])
    ])
  ];
  const unreadNote = unread.length ? `The app could not read all of the merge: ${unread.slice(0, MAX_NAMED_FILES).join(", ")}${unread.length > MAX_NAMED_FILES ? `, and ${unread.length - MAX_NAMED_FILES} more` : ""}.` : "";
  const personNeeded = Boolean(protectedNote || unreadNote);
  const reversed = reversalNote(decisions);
  // Whether the requests would go back to the agent by themselves, a marked reversal apart.
  let sendsBack = false;
  if (decisions.some((decision) => decision.decision === "request_changes")) {
    // The rule of finished work (lib/autonomy/finished-work.ts): the Quality Manager takes every change, so its send-back
    // must not put off a question a person would be asked without it, nor its own escalation behind another's request.
    const escalators = decisions.filter((decision) => decision.decision === "escalate" || decision.decision === "unavailable");
    const onlyQuality = decisions.every((decision) => decision.decision !== "request_changes" || decision.reviewsEverything);
    const holds = escalators.some((decision) => decision.reviewsEverything) || (onlyQuality && (escalators.length > 0 || personNeeded));
    sendsBack = !holds;
  }
  if (sendsBack && combined.status === "changes_requested") return { verdict: "changes", reasons: combined.reasons.map(clean) };
  if (combined.status !== "approved" || personNeeded) {
    const words = describeOwnerDecisions(decisions);
    // Held only for a reversal: a send-back by the person carries the requests, as the app's own would have, and not
    // another owner's escalation.
    const concerns = sendsBack
      ? changeRequestLines(decisions)
      : decisions
          .filter((decision) => decision.decision !== "approve")
          .flatMap((decision) => (decision.decision === "request_changes" ? (decision.reasons ?? [decision.summary]) : [decision.summary]).map((concern) => `${decision.ownerName}: ${concern}`));
    // The app's own notes first, so the summary's cut keeps them.
    const notes = [reversed, protectedNote, unreadNote].filter(Boolean);
    return hold(`${notes.join("\n")}${words}`.trim(), [...notes, ...concerns]);
  }
  return { verdict: "pass" };
}

async function askOwners(input: MergeReviewInput, change: ChangeSet, matches: OwnerMatch[]): Promise<OwnerDecisionSummary[]> {
  const { session, path, before, merged } = input;
  // Owners' documents and CLAUDE.md are read from the version before the merge, never from unreviewed merged files.
  const checkout = input.git(["checkout", "--quiet", "--force", "--detach", before]);
  if (checkout.status !== 0) {
    return matches.map((match) => unavailable(match, "The app could not prepare the files for the review."));
  }
  const notes = `This is the change that combining the session's branch into rf/integration would make, from commit ${before} to the trial merge ${merged}: it includes any conflict resolution. The working directory holds the version before the merge.`;
  const previous = withIntegrationRequests(getSessionById(session.id) ?? session);
  // The review of a merge must not replace or drop the instruction versions the finished work left on the session.
  const candidates = getSessionById(session.id)?.instructionCandidates;
  const decisions: OwnerDecisionSummary[] = [];
  try {
    for (const match of matches) {
      try {
        decisions.push(await reviewChangeAsOwner(session.id, match, change, { ...input.owner, repoRoot: path }, notes, previous));
      } catch (error) {
        logger.error("integration owner review failed", { projectId: session.projectId, sessionId: session.id, playbookId: match.playbook.id, error: serializeError(error) });
        decisions.push(unavailable(match, "The review could not run."));
      }
    }
  } finally {
    patchSession(session.id, { instructionCandidates: candidates });
  }
  return decisions;
}

function unavailable(match: OwnerMatch, summary: string): OwnerDecisionSummary {
  const playbook = match.playbook as { name: string; templateKey?: string };
  const reviewsEverything = playbook.templateKey === QUALITY_MANAGER_TEMPLATE_KEY ? { reviewsEverything: true } : {};
  return { ownerId: match.playbook.id, ownerName: playbook.name, decision: "unavailable", summary, ...reviewsEverything };
}
