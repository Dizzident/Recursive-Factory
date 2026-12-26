/**
 * The review of a merge before rf/integration moves to it (lib/integration.ts): owners review the exact change the merge
 * would make, and a change to a protected file asks a person. This file holds the rules for when that review is skipped;
 * a change to it needs a person (`diffHardStopPaths`).
 *
 * Shadow mode: before the owners are asked, the app logs whether the finished-work review could have been reused
 * (`reuseObstacles`). It skips nothing: the owners are still asked, and the answer has no effect on the result.
 */
import { escalationLines, escalationNote, escalationsOf } from "@/lib/autonomy/carried-escalations";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { getSessionById, patchSession } from "@/lib/mock-db";
import {
  BINARY_DIFF,
  combineOwnerDecisions,
  describeOwnerDecisions,
  diffHardStopPaths,
  everyReason,
  ownerMatches,
  readCommitChange,
  reversalNote,
  reviewChangeAsOwner,
  settleWeakeningByOwners,
  withIntegrationRequests
} from "@/lib/playbooks/owner-review";
import type { ChangeSet, OwnerDecisionSummary, OwnerMatch } from "@/lib/playbooks/owner-review";
import type { SettleQuestion } from "@/lib/must-ask/settle";
import { MAX_REASON_CHARS } from "@/lib/playbooks/owner-run";
import type { OwnerRunDeps } from "@/lib/playbooks/owner-run";
import { QUALITY_MANAGER_TEMPLATE_KEY } from "@/lib/playbooks/owner-templates";
import { redactText, truncateAtSentence } from "@/lib/playbooks/text";
import type { AsyncRunResult } from "@/lib/project-user-runtime";
import type { Session, SessionReviewRecord } from "@/lib/types";

const logger = getLogger("integration.review");

const MAX_NAMED_FILES = 15;
const MAX_SUMMARY_CHARS = 4000;
/** Less room than this shows nothing useful of the owners' reviews. */
const MIN_WORDS_CHARS = 300;

/** Why the finished-work review could not have been reused: the only text the shadow check reports. */
const OBSTACLE = {
  heldBefore: "work was held before",
  noRecord: "no record of the finished-work review",
  unreadable: "unreadable",
  unread: "the app could not read all of the merge",
  parents: "the merge is not of the base and the reviewed commit",
  tree: "the reviewed commit does not have the reviewed tree",
  mergeBase: "the merge base is not the one the review was measured from",
  conflict: "a conflict was resolved in the merge",
  change: "the merged change differs from the reviewed one",
  notApproved: "the owners did not approve the finished work",
  otherOwners: "an owner of this merge did not approve the finished work",
  baseRuleFile: "the base changed a rule file",
  baseProtected: "the base changed a protected file",
  baseOwnerArea: "the base changed an owner's area",
  protectedFile: "the merge changes a protected file"
} as const;

type Obstacle = (typeof OBSTACLE)[keyof typeof OBSTACLE];

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const RAW_ENTRY = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]+) ([0-9a-f]+) ([ADMT])$/;
/** Documents and instruction or attribute files, wherever they lie. */
const RULE_FILE = /^docs\/|(^|\/)(AGENTS\.md|CLAUDE\.md|\.gitattributes)$/i;

export type MergeReview =
  | { verdict: "pass"; decisions?: OwnerDecisionSummary[] }
  /** `escalated`: what other owners left for a person; it goes back with the requests and a person is asked later. */
  | { verdict: "changes"; reasons: string[]; /** Every request, those past the number that is sent back included, for a person. */ requests: string[]; escalated: OwnerDecisionSummary[] }
  /** A person decides. `concerns` is what the agent and later reviewers are told if the work is sent back. */
  | { verdict: "hold"; summary: string; concerns: string[]; /** The owners who did not approve. */ objectedOwnerIds?: string[]; decisions?: OwnerDecisionSummary[] };

export interface MergeReviewInput {
  session: Session;
  /** The integration worktree: the only place the owners read while they review. */
  path: string;
  /** rf/integration before the merge. */
  before: string;
  /** The merge commit and its tree. */
  merged: string;
  tree: string;
  /** The files of the merge whose conflicts the app resolved by keeping both sides. */
  keptBoth: readonly string[];
  /** One hardened git command in `path`. */
  git: (args: string[]) => AsyncRunResult;
  owner?: OwnerRunDeps;
  /** Changed approval rules the owners may settle: then they are asked about this merge whatever was accepted before. */
  settle?: SettleQuestion;
  /** True only when the merge was read whole and does nothing on the must-ask list that no person answered. */
  mustAskFree?: boolean;
}

/** Room for one owner's longest request with the owner's name before it. */
const MAX_POINT_CHARS = MAX_REASON_CHARS + 200;
const clean = (text: string) => truncateAtSentence(redactText(text), MAX_POINT_CHARS);

/**
 * Whether the record is about exactly this merge result: the same tree, judged from the very commit the merge starts from.
 * Then what the merge changes is what was judged. From any other commit it may bring in content that was never looked at,
 * or drop work combined since (`git merge -s ours`), with the tree still the recorded one.
 */
function isApprovedResult(input: MergeReviewInput, record: SessionReviewRecord | undefined): record is SessionReviewRecord {
  return Boolean(record?.tree) && record!.tree === input.tree && record!.from === input.before;
}

/**
 * `summary`: what a person reads first. `points`: every request and open question, each a line of its own. `words`: the
 * owners' reviews. When it is all too long, only `words` is cut: the points are then listed whole, whatever that takes.
 */
function hold(summary: string, points: string[] = [], words = "", objectedOwnerIds?: string[]): Extract<MergeReview, { verdict: "hold" }> {
  const whole = redactText(`${summary}${words}`.trim());
  const concerns = points.length ? points.map(clean) : [clean(whole)];
  const objected = objectedOwnerIds?.length ? { objectedOwnerIds } : {};
  if (whole.length <= MAX_SUMMARY_CHARS) return { verdict: "hold", ...objected, summary: whole, concerns };
  const lines = points.filter((point) => !summary.includes(point)).map((point) => `- ${redactText(point)}`);
  const head = [redactText(summary), ...(lines.length ? [`What the owners asked for or left to you:\n${lines.join("\n")}`] : [])].filter(Boolean).join("\n\n");
  const room = MAX_SUMMARY_CHARS - head.length;
  const rest = room >= MIN_WORDS_CHARS ? truncateAtSentence(redactText(words.trim()), room) : "[The owners' other words are left out here for their length.]";
  return { verdict: "hold", ...objected, summary: `${head}\n\n${rest}`, concerns };
}

/** What each owner that did not approve said: every request on its own line, what it left for a person, and what it recommends. */
function pointsOf(decisions: readonly OwnerDecisionSummary[]): string[] {
  return decisions
    .filter((decision) => decision.decision !== "approve")
    .flatMap((decision) => [
      ...[...(decision.decision === "request_changes" && decision.reasons?.length ? [] : [decision.summary]), ...everyReason(decision)].map((point) => `${decision.ownerName}: ${point}`),
      ...(decision.recommendation ? [`${decision.ownerName} recommends: ${decision.recommendation}`] : [])
    ]);
}

/** The session was completed without an answer to a question that showed these. Asked again right before the branch moves. */
export function holdForUnanswered(session: Pick<Session, "id" | "projectId">): Extract<MergeReview, { verdict: "hold" }> | undefined {
  const entries = getSessionById(session.id)?.carriedEscalations;
  if (!entries?.length) return undefined;
  logger.info("integration holds work: what its owners said was not answered", { projectId: session.projectId, sessionId: session.id });
  return hold("The work was finished before a person answered what its owners asked.", escalationLines(entries), `\n\n${escalationNote(entries)}`);
}

export async function reviewMergedChange(input: MergeReviewInput): Promise<MergeReview> {
  const { session } = input;
  const projectId = session.projectId;
  const context = { projectId, sessionId: session.id };
  const stored = getSessionById(session.id);
  // Before anything else, and without asking the owners: nothing they answer now would let it in.
  if (stored?.integrationState?.reacceptanceRequired) {
    logger.info("integration holds work until a person accepts it again", context);
    const requests = stored.integrationState.reviewRequests ?? [];
    return hold(
      "A person kept this work out, or it could not be sent back to the agent. A retry does not combine it.",
      requests,
      requests.length ? `\n\nWhat the last review asked for:\n${requests.map((request) => `- ${request}`).join("\n")}` : ""
    );
  }
  const unanswered = holdForUnanswered(session);
  if (unanswered) return unanswered;
  // Work that was ever held gets no credit for an earlier approval: a person's "accept the work" alone never combines
  // it. The owners are asked about this exact merge, and a protected file holds it again.
  const heldBefore = Boolean(stored?.integrationState?.personMustAccept);
  const record = heldBefore ? undefined : stored?.reviewRecord;
  // Nor does an approval whose commit was being reviewed again when it was accepted: that review may say otherwise.
  let approved = isApprovedResult(input, record) && !record.recheck ? record : undefined;
  const skipForPerson = (): MergeReview => {
    logger.info("integration review skipped: a person accepted this result", context);
    return { verdict: "pass" };
  };
  // A person accepted this very result: nothing is asked again.
  // Unless the owners are to settle changed approval rules on this very merge.
  if (approved?.personAccepted && !approved.acceptedDuringRecheck && !input.settle) return skipForPerson();

  // Held work that no person accepted since: what the operator accepted must be what is merged, and nothing else will do.
  const withoutPerson = heldBefore && !stored?.reviewRecord?.personAccepted;
  if (withoutPerson) {
    const tip = input.git(["rev-parse", "--verify", `${input.merged}^2`]);
    const accepted = stored?.reviewRecord?.operatorAccepted ? stored.reviewRecord.commit : undefined;
    if (!accepted || tip.status !== 0 || tip.stdout.trim() !== accepted) return hold("This work was held before, and what would be combined now is not what was accepted since.", stored?.integrationState?.reviewRequests);
  }

  const change = await readCommitChange(async (args) => input.git(args), input.before, input.merged);
  if (!change) return hold("The app could not read what the merge changes, so nothing could be reviewed.");

  const protectedFiles = diffHardStopPaths(change.files);
  const unreadFiles = change.files.filter((file) => file.startsWith('"') || change.diffs[file] === undefined || BINARY_DIFF.test(change.diffs[file]) || change.incomplete?.includes(file));
  // Accepted while the owners looked at the same commit again: where a protected file is changed, or may be, it counts for
  // nothing here, so the owners are asked and the merge is held.
  if (approved?.acceptedDuringRecheck) {
    if (approved.personAccepted && !protectedFiles.length && !unreadFiles.length && !input.settle) return skipForPerson();
    approved = undefined;
  }
  const protectedNote = protectedFiles.length
    ? `The merge changes protected files, which always need a person: ${protectedFiles.slice(0, MAX_NAMED_FILES).join(", ")}${protectedFiles.length > MAX_NAMED_FILES ? `, and ${protectedFiles.length - MAX_NAMED_FILES} more` : ""}.${heldBefore ? " This work was held before, so no earlier acceptance counts for it." : ""}`
    : "";
  const matches = ownerMatches(projectId, change.files, { sessionId: session.id, change, log: true });
  // The operator's yes to a protected file counts only with that of every owner, given on this very merge.
  const ownersMustAgree = Boolean(approved?.operatorAccepted) && protectedFiles.length > 0;
  const ownersSkipped = !ownersMustAgree && !input.settle && Boolean(approved?.ownersApproved) && matches.every((match) => approved!.ownerIds.includes(match.playbook.id));
  const quoted = change.files.filter((file) => file.startsWith('"'));
  if (quoted.length) return hold(`The app could not read all of the merge: ${quoted.slice(0, MAX_NAMED_FILES).join(", ")}.`);
  if (withoutPerson && !matches.length) return hold("This work was held before, and no owner looks after what it changes, so a person accepts it.");
  if (ownersSkipped || !matches.length) {
    if (ownersSkipped) logger.info("integration owner review skipped: the owners approved this result", context);
    return protectedNote ? hold(protectedNote) : { verdict: "pass" };
  }

  logReuseShadow(input, { record, heldBefore, change, matches, protectedFiles });

  const decisions = await askOwners(input, input.settle ? { ...change, settle: input.settle } : change, matches);
  settleWeakeningByOwners(decisions, { projectId, sessionId: session.id, where: "Merge", commit: input.merged, mustAskFree: input.mustAskFree === true });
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
  // The Quality Manager alone is not the owner of a changed file.
  const allAgreed = ownersMustAgree && decisions.every((decision) => decision.decision === "approve") && decisions.some((decision) => !decision.reviewsEverything);
  const approving = decisions.flatMap((decision) => (decision.decision === "approve" && !decision.unseen?.length ? [decision.ownerId] : []));
  const missing = withoutPerson ? [...matches.map((match) => match.playbook.id), ...(stored?.integrationState?.objectedOwnerIds ?? [])].some((id) => !approving.includes(id)) || decisions.every((decision) => decision.reviewsEverything) : false;
  const missingNote = missing ? "This work was held before and no person accepted it since: then an owner besides the Quality Manager, and every owner who objected, has to approve this very merge." : "";
  const personNeeded = Boolean((protectedNote && !allAgreed && !approved?.personAccepted) || unreadNote || missingNote);
  const reversed = reversalNote(decisions);
  // The rule of finished work (lib/autonomy/finished-work.ts): requests go back first, with what another owner left for a
  // person, which is asked when the work returns. A question about a protected or unread file is not put off when an owner
  // asked for a person too, nor by the Quality Manager alone, which takes every change.
  const onlyQuality = decisions.every((decision) => decision.decision !== "request_changes" || decision.reviewsEverything);
  const escalated = escalationsOf(decisions);
  if (combined.status === "changes_requested" && !(personNeeded && (onlyQuality || escalated.length))) return { verdict: "changes", reasons: combined.reasons.map(clean), requests: pointsOf(decisions.filter((decision) => decision.decision === "request_changes")).map(clean), escalated };
  if (combined.status !== "approved" || personNeeded) {
    const words = describeOwnerDecisions(decisions);
    // The app's own notes first; the cut of a long summary takes only the owners' words.
    const notes = [reversed, protectedNote, unreadNote, missingNote].filter(Boolean);
    return { ...hold(notes.join("\n"), [...notes, ...pointsOf(decisions)], words, decisions.filter(({ decision }) => decision !== "approve").map(({ ownerId }) => ownerId)), decisions };
  }
  return { verdict: "pass", decisions };
}

interface ReuseCheck {
  record: SessionReviewRecord | undefined;
  heldBefore: boolean;
  change: ChangeSet;
  matches: OwnerMatch[];
  protectedFiles: string[];
}

/** One log line and nothing else. Neither git output nor a file name, object id or error message goes into it. */
function logReuseShadow(input: MergeReviewInput, check: ReuseCheck): void {
  const context = { projectId: input.session.projectId, sessionId: input.session.id };
  const message = "integration review reuse checked (log only, the owners are asked)";
  try {
    const reasons = reuseObstacles(input, check);
    logger.info(message, { ...context, wouldReuse: reasons.length === 0, reasons });
  } catch (error) {
    // Not `serializeError`: an error's message and stack can carry path names.
    const { name, code } = (error ?? {}) as { name?: unknown; code?: unknown };
    // Plain values only: an object here could carry anything.
    const plain = (value: unknown) => (typeof value === "string" || typeof value === "number" ? value : undefined);
    logger.info(message, { ...context, wouldReuse: false, reasons: ["could not be checked"], errorName: plain(name), errorCode: plain(code) });
  }
}

/**
 * What stands against reusing the finished-work review for this merge; empty when nothing does. The review judged
 * `record.from..record.commit`; it could be reused only for the very same change, on a base that moved in no way that
 * bears on it. Every failed condition is listed, up to the first thing that cannot be read.
 */
function reuseObstacles(input: MergeReviewInput, { record, heldBefore, change, matches, protectedFiles }: ReuseCheck): Obstacle[] {
  if (heldBefore) return [OBSTACLE.heldBefore];
  if (!record?.commit || !record.tree || !record.from) return [OBSTACLE.noRecord];
  const { before, merged, git } = input;
  const { commit, tree, from } = record;
  const found: Obstacle[] = [];
  const unreadable = () => [...found, OBSTACLE.unreadable];
  if (![commit, tree, from, before, merged].every((id) => OBJECT_ID.test(id))) return unreadable();

  const read = (args: string[]) => {
    const result = git(["--no-replace-objects", ...args]);
    return result.status === 0 ? result.stdout.trim() : "";
  };
  const parents = read(["rev-list", "--parents", "-n", "1", merged]).split(" ");
  if (parents[0] !== merged) return unreadable();
  if (parents.length !== 3 || parents[1] !== before || parents[2] !== commit) found.push(OBSTACLE.parents);
  const commitTree = read(["rev-parse", "--verify", `${commit}^{tree}`]);
  if (!OBJECT_ID.test(commitTree)) return unreadable();
  if (commitTree !== tree) found.push(OBSTACLE.tree);
  const bases = read(["merge-base", "--all", before, commit]).split("\n");
  if (!bases.every((base) => OBJECT_ID.test(base))) return unreadable();
  if (bases.length !== 1 || bases[0] !== from) found.push(OBSTACLE.mergeBase);
  if (input.keptBoth.length) found.push(OBSTACLE.conflict);

  const reviewed = listChange(git, from, commit);
  const merging = listChange(git, before, merged);
  if (!reviewed || !merging) return unreadable();
  const lines = (change: ChangedPath[]) => JSON.stringify(change.map((entry) => entry.line).sort());
  if (lines(reviewed) !== lines(merging)) found.push(OBSTACLE.change);
  // Today such a merge is held whatever the owners say.
  if (change.files.some((file) => change.diffs[file] === undefined || change.incomplete?.includes(file))) found.push(OBSTACLE.unread);

  if (!record.ownersApproved) found.push(OBSTACLE.notApproved);
  if (!matches.every((match) => record.ownerIds.includes(match.playbook.id))) found.push(OBSTACLE.otherOwners);

  // A base that did not move has no change of its own, which `listChange` would call unreadable.
  const base = from === before ? [] : listChange(git, from, before);
  if (!base) return unreadable();
  const baseFiles = base.map((entry) => entry.path);
  if (baseFiles.some((file) => RULE_FILE.test(file))) found.push(OBSTACLE.baseRuleFile);
  if (diffHardStopPaths(baseFiles).length) found.push(OBSTACLE.baseProtected);
  // Not the owner who reviews everything: any change at all is in its area.
  const areas = ownerMatches(input.session.projectId, baseFiles).filter((match) => (match.playbook as { templateKey?: string }).templateKey !== QUALITY_MANAGER_TEMPLATE_KEY);
  if (areas.length) found.push(OBSTACLE.baseOwnerArea);
  if (protectedFiles.length) found.push(OBSTACLE.protectedFile);
  return found;
}

interface ChangedPath {
  path: string;
  /** Old and new mode, old and new blob, status and path: all of what one entry changes. */
  line: string;
}

/**
 * The change between two commits, path by path, mode and blob. `undefined`: it could not be read, which includes an empty
 * list, a cut or malformed one, and a name that is not valid UTF-8 (two such names could read as one).
 */
function listChange(git: MergeReviewInput["git"], from: string, to: string): ChangedPath[] | undefined {
  const result = git(["--no-replace-objects", "diff-tree", "-r", "-z", "--no-renames", "--ignore-submodules=none", from, to]);
  if (result.status !== 0 || !result.stdout.endsWith("\0") || result.stdout.includes("\uFFFD")) return undefined;
  const fields = result.stdout.slice(0, -1).split("\0");
  const change: ChangedPath[] = [];
  // An odd number of fields leaves the last entry without a path.
  for (let index = 0; index < fields.length; index += 2) {
    const entry = RAW_ENTRY.exec(fields[index]);
    const path = fields[index + 1];
    if (!entry || !path || !OBJECT_ID.test(entry[3]) || !OBJECT_ID.test(entry[4])) return undefined;
    change.push({ path, line: `${fields[index]}\0${path}` });
  }
  return change;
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
