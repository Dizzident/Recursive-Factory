/**
 * The review of a merge before rf/integration moves to it (lib/integration.ts): owners review the exact change the merge
 * would make; a change to a protected file asks a person in the day's one question (lib/must-ask/protected.ts, decision
 * 0066), not here. This file holds the rules for when that review is skipped;
 * a change to it needs a person (`diffHardStopPaths`).
 *
 * Shadow mode: before the owners are asked, the app logs whether the finished-work review could have been reused
 * (`reuseObstacles`). It skips nothing: the owners are still asked, and the answer has no effect on the result.
 */
import { createHash } from "node:crypto";

import { isWrittenByApp } from "@/lib/records/app-written";
import { escalationLines, escalationNote, escalationsForPerson, escalationsOf, FOR_A_PERSON, linesForReviews } from "@/lib/autonomy/carried-escalations";
import { acceptedBy, ownersOperatorAnswered, personAcceptedCommit, reviewedCommits, waitsForPerson } from "@/lib/autonomy/who-accepted";
import { handBackBranch } from "@/lib/integration-handback";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { getSessionById, integrationOwnerAnswersKey, listSessionsForProject, patchSession, readMetadataValue, writeMetadataValue } from "@/lib/mock-db";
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
import type { ChangeSet, OwnerAnswerStore, OwnerDecisionSummary, OwnerMatch } from "@/lib/playbooks/owner-review";
import type { MustAskEffect } from "@/lib/must-ask/effects";
import { detailLines, ESCALATION_FILE, holdReason } from "@/lib/must-ask/hold-reasons";
import { MAX_REASON_CHARS } from "@/lib/playbooks/owner-run";
import type { OwnerRunDeps } from "@/lib/playbooks/owner-run";
import { QUALITY_MANAGER_TEMPLATE_KEY } from "@/lib/playbooks/owner-templates";
import { REVIEW_METHOD } from "@/lib/playbooks/review-reuse";
import type { SettleQuestion } from "@/lib/must-ask/settle";
import { redactText, truncateAtSentence } from "@/lib/playbooks/text";
import type { AsyncRunResult } from "@/lib/project-user-runtime";
import type { AttentionItem, Session, SessionReviewRecord } from "@/lib/types";
import { personAnswered } from "@/lib/must-ask/answers";
import { MAIN_DOOR_LATER } from "@/lib/must-ask/when";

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
  /**
   * `broughtInBy`: nothing is combined, because rf/integration has the work already: the commit that brought it in. With
   * it, the commit the person accepted, and the one compared, which it holds: usually the same.
   */
  | { verdict: "pass"; broughtInBy?: string; acceptedCommit?: string; workCommit?: string; decisions?: OwnerDecisionSummary[] }
  /** `escalated`: what other owners left for a person; it goes back with the requests and a person is asked later. */
  | { verdict: "changes"; reasons: string[]; /** Every request, those past the number that is sent back included, for a person. */ requests: string[]; escalated: OwnerDecisionSummary[] }
  /**
   * A person decides. `concerns` is what the agent and later reviewers are told if the work is sent back. `reasons`: why,
   * one structured entry each (lib/must-ask/hold-reasons.ts), which the day's question shows and a yes answers one by one.
   */
  | { verdict: "hold"; summary: string; concerns: string[]; reasons: MustAskEffect[]; decisions?: OwnerDecisionSummary[]; /** No yes may answer it: nothing would be combined, or an owner asked for changes (a marked reversal). A question of its own, with "Send it back" and "Keep it out" only. */ noYes?: true };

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
  /**
   * Every owner approved exactly this commit and result when the merge was held (decision 0066): they are not asked again,
   * but every other reason to hold it (kept out, unanswered, waiting for a person, unread) is worked out as always.
   */
  ownersApproved?: true;
}

/** Room for one owner's longest request with the owner's name before it. */
const MAX_POINT_CHARS = MAX_REASON_CHARS + 200;
/** What says that a line is a person's to answer is never cut off with the rest. */
const clean = (text: string) => {
  const line = redactText(text);
  const mark = line.endsWith(FOR_A_PERSON) ? FOR_A_PERSON : "";
  return `${truncateAtSentence(mark ? line.slice(0, -mark.length) : line, MAX_POINT_CHARS)}${mark}`;
};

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
function hold(reasons: MustAskEffect[], summary: string, points: string[] = [], words = ""): Extract<MergeReview, { verdict: "hold" }> {
  const whole = redactText(`${summary}${words}`.trim());
  const concerns = points.length ? points.map(clean) : [clean(whole)];
  if (whole.length <= MAX_SUMMARY_CHARS) return { verdict: "hold", summary: whole, concerns, reasons };
  const lines = points.filter((point) => !summary.includes(point)).map((point) => `- ${redactText(point)}`);
  const head = [redactText(summary), ...(lines.length ? [`What the owners asked for or left to you:\n${lines.join("\n")}`] : [])].filter(Boolean).join("\n\n");
  const room = MAX_SUMMARY_CHARS - head.length;
  const rest = room >= MIN_WORDS_CHARS ? truncateAtSentence(redactText(words.trim()), room) : "[The owners' other words are left out here for their length.]";
  return { verdict: "hold", summary: `${head}\n\n${rest}`, concerns, reasons };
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
  const lines = escalationsForPerson(entries);
  const reason = holdReason("unanswered", { detail: detailLines(lines), salt: entries.map(({ id }) => id) });
  const held = hold([reason], "The work was finished before a person answered what was left for one.", lines, `\n\n${escalationNote(entries)}`);
  // "Send it back" gives the agent these, and the next review reads them: whose they are to answer stands with each.
  return { ...held, concerns: linesForReviews(entries).map(clean) };
}

/** The reasons a merge is held for a person whatever the owners say, worked out before and apart from their review. */
export interface ReasonsBeforeOwners {
  early: Array<Extract<MergeReview, { verdict: "hold" }>>;
  /** One of them could not be worked out: the merge is held with those known, plus "The app could not check everything". */
  failed: boolean;
  stored: Session | undefined;
  heldBefore: boolean;
  alreadyIn: boolean;
  commit: string | undefined;
}

/**
 * Reasons a person is needed whatever the owners say: kept out by a person, owners' points left unanswered, waiting for a
 * person's own acceptance. Worked out one by one, before and outside the owners' review, so that a failure of any of them,
 * or of the review, never makes them fewer (decision 0066): each that fails sets `failed`, and the others are kept.
 */
export function reasonsBeforeOwners(input: MergeReviewInput): ReasonsBeforeOwners {
  const { session } = input;
  const context = { projectId: session.projectId, sessionId: session.id };
  let failed = false;
  const step = <T>(what: string, run: () => T): T | undefined => {
    try {
      return run();
    } catch (error) {
      failed = true;
      logger.error("a reason to hold a merge could not be worked out", { ...context, what, error: serializeError(error) });
      return undefined;
    }
  };
  const stored = step("the session", () => getSessionById(session.id));
  if (!stored) failed = true;
  // Since decision 0066 a person's yes in the day's question can answer them, so the owners still look first: their
  // answer is part of what the person is shown, and an owner's request for changes sends the work back before any
  // person is asked.
  const early: Array<Extract<MergeReview, { verdict: "hold" }>> = [];
  step("kept out", () => {
    if (!stored?.integrationState?.reacceptanceRequired) return;
    logger.info("integration holds work until a person accepts it again", context);
    const requests = stored.integrationState.reviewRequests ?? [];
    early.push(
      hold(
        [holdReason("kept_out", requests.length ? { detail: detailLines(requests) } : {})],
        "A person kept this work out, or it could not be sent back to the agent. A retry does not combine it.",
        requests,
        requests.length ? `\n\nWhat the last review asked for:\n${requests.map((request) => `- ${request}`).join("\n")}` : ""
      )
    );
  });
  step("unanswered", () => {
    const unanswered = holdForUnanswered(session);
    if (unanswered) early.push(unanswered);
  });
  // Work that was ever held gets no credit for an earlier approval: a person's "accept the work" alone never combines
  // it. The owners are asked about this exact merge.
  const heldBefore = Boolean(stored?.integrationState?.personMustAccept);
  // Git made no merge commit: rf/integration has the branch's commit already, for example after a merge by hand.
  const alreadyIn = input.merged === input.before;
  const commit = step("the commit", () => {
    const parent = input.git(["--no-replace-objects", "rev-parse", "--verify", alreadyIn ? `refs/heads/${handBackBranch(session)}^{commit}` : `${input.merged}^2`]);
    return parent.status === 0 ? parent.stdout.trim() : undefined;
  });
  step("needs a person", () => {
    // The operator's yes does not stand in for the person's that this work waits for.
    if (!(waitsForPerson(session, heldBefore, commit) || (heldBefore && alreadyIn && !(commit && personAcceptedCommit(session, commit))))) return;
    logger.info("integration holds work: it waits for a person, and no person accepted this commit", { ...context, heldBefore });
    const why = heldBefore ? "This work was held or sent back before" : "The question about this work needs a person";
    const asked = stored?.integrationState?.reviewRequests ?? [];
    early.push(hold([holdReason("needs_person", asked.length ? { detail: detailLines(asked) } : {})], `${why}, and no person accepted the commit that would be combined, so it waits for a person.`, asked));
  });
  return { early, failed, stored, heldBefore, alreadyIn, commit };
}

/**
 * The review of a merge: the reasons worked out before the owners (`known`, from `reasonsBeforeOwners`), and the owners'
 * own. `known` must not have failed: the integration worker holds such a merge without asking the owners.
 */
export async function reviewMergedChange(input: MergeReviewInput, known: ReasonsBeforeOwners = reasonsBeforeOwners(input)): Promise<MergeReview> {
  if (known.failed) throw new Error("a reason to hold the merge could not be worked out");
  const { early, stored, heldBefore, alreadyIn, commit } = known;
  // Nothing would be combined: no yes could let anything in, so it stays a question of its own (holdForPerson).
  if (alreadyIn && early.length) return { ...early[0], reasons: [], noYes: true };
  const owners = await reviewByOwners(input, { stored, heldBefore, alreadyIn, commit });
  if (!early.length || owners.verdict === "changes") return owners;
  const all = [...early, ...(owners.verdict === "hold" ? [owners] : [])];
  return { verdict: "hold", summary: all.map(({ summary }) => summary).join("\n\n"), concerns: [...new Set(all.flatMap(({ concerns }) => concerns))], reasons: all.flatMap(({ reasons }) => reasons), ...(owners.decisions ? { decisions: owners.decisions } : {}), ...(owners.verdict === "hold" && owners.noYes ? { noYes: true as const } : {}) };
}

/** The owners' part of `reviewMergedChange`, after the reasons a person is needed anyway. */
async function reviewByOwners(input: MergeReviewInput, known: { stored: Session | undefined; heldBefore: boolean; alreadyIn: boolean; commit: string | undefined }): Promise<MergeReview> {
  const { session } = input;
  const projectId = session.projectId;
  const context = { projectId, sessionId: session.id };
  const { stored, heldBefore, alreadyIn, commit } = known;
  if (heldBefore && alreadyIn) {
    const found = whatBroughtIn(input, commit!);
    logger.info("held work a person accepted has nothing to combine", { ...context, commit, countsAsMerged: "broughtInBy" in found });
    if ("broughtInBy" in found) return { verdict: "pass", ...found };
    // No reason a yes could answer: nothing would be combined. It stays a question of its own (holdForPerson, lib/integration.ts).
    return { ...hold([], `A person accepted this work and its branch adds no commit to rf/integration, but the app cannot tell that the work is in it: ${found.why}. It is not counted as merged.`), noYes: true };
  }
  const record = heldBefore ? undefined : stored?.reviewRecord;
  // Nor does an approval whose commit was being reviewed again when it was accepted: that review may say otherwise.
  let approved = isApprovedResult(input, record) && !record.recheck ? record : undefined;
  const by = approved && acceptedBy(session, approved);
  const skipForPerson = (): MergeReview => {
    logger.info("integration review skipped: a person accepted this result", context);
    return { verdict: "pass" };
  };
  // A person accepted this very result: nothing is asked again.
  // Unless the owners are to settle changed approval rules on this very merge.
  if (by === "person" && !approved?.acceptedDuringRecheck && !input.settle) return skipForPerson();

  const change = await readCommitChange(async (args) => input.git(args), input.before, input.merged);
  if (!change) return hold([holdReason("unread", { salt: ["whole merge"] })], "The app could not read what the merge changes, so nothing could be reviewed.");

  const protectedFiles = diffHardStopPaths(change.files);
  const unreadFiles = change.files.filter((file) => file.startsWith('"') || change.diffs[file] === undefined || BINARY_DIFF.test(change.diffs[file]) || change.incomplete?.includes(file));
  // Accepted while the owners looked at the same commit again: only a person's yes counts, and not where a protected file
  // is changed, or may be. Otherwise the owners are asked, whatever they approved before.
  if (approved?.acceptedDuringRecheck) {
    if (by === "person" && !protectedFiles.length && !unreadFiles.length && !input.settle) return skipForPerson();
    approved = undefined;
  }
  const matches = ownerMatches(projectId, change.files, { sessionId: session.id, change, log: true });
  // The operator's yes overrides an owner's own ordinary question about this result; every other owner must have approved
  // it. A file the app could not read goes to the owners, whose review holds it. A protected file is not held here: it
  // waits for the person's own yes in the day's one question (lib/must-ask/protected.ts, decision 0066).
  const answered = unreadFiles.length ? undefined : ownersOperatorAnswered(session, approved);
  const operatorSpares = Boolean(answered) && matches.every(({ playbook }) => answered!.includes(playbook.id) || approved!.approvedBy?.includes(playbook.id));
  const ownersApproved = Boolean(approved?.ownersApproved) && matches.every((match) => approved!.ownerIds.includes(match.playbook.id));
  // An approval given in another way than this version reviews spares nobody: that owner is asked about the merge, once.
  // What a person or the operator answered themselves stands, so nobody is asked that again.
  const outdated = approved?.method !== REVIEW_METHOD;
  // The owners settle changed approval rules only on this very merge: every one of them is asked.
  const toAsk = input.settle ? matches : operatorSpares ? matches.filter(({ playbook }) => outdated && !answered!.includes(playbook.id)) : ownersApproved && !outdated ? [] : matches;
  const ownersSkipped = matches.length > 0 && !toAsk.length;
  const quoted = change.files.filter((file) => file.startsWith('"'));
  if (quoted.length) return hold([holdReason("unread", { detail: quoted.slice(0, MAX_NAMED_FILES).join(", "), salt: quoted })], `The app could not read all of the merge: ${quoted.slice(0, MAX_NAMED_FILES).join(", ")}.`);
  if (input.ownersApproved) {
    logger.info("integration owner review skipped: the owners approved exactly this commit and result when it was held", context);
    return { verdict: "pass" };
  }
  if (ownersSkipped || !matches.length) {
    if (ownersSkipped) logger.info("integration owner review skipped: the owners approved this result, or the operator answered their questions about it", { ...context, operatorAccepted: operatorSpares });
    return { verdict: "pass" };
  }

  logReuseShadow(input, { record, heldBefore, change, matches, protectedFiles });

  const decisions = await askOwners(input, input.settle ? { ...change, settle: input.settle } : change, toAsk, known.commit);
  settleWeakeningByOwners(decisions, { projectId, sessionId: session.id, where: "Merge", commit: input.merged, mustAskFree: input.mustAskFree === true });
  const combined = combineOwnerDecisions(decisions);
  logger.info("integration review finished", { ...context, owners: decisions.map((decision) => `${decision.ownerName}:${decision.decision}`) });
  // An owner told of unread content must escalate; an approval that did not is not relied on. What the app could not read
  // or show whole is said apart from what it had whole but an owner was not shown for lack of room (`unseenForRoom`):
  // each in a true sentence.
  const unread = [
    ...new Set([
      ...change.files.filter((file) => change.diffs[file] === undefined || change.incomplete?.includes(file)),
      ...decisions.flatMap((decision) => (decision.unseen ?? []).filter((file) => !decision.unseenForRoom?.includes(file) && !decision.shownInPasses?.includes(file)))
    ])
  ];
  const unshown = unshownFiles(decisions, unread);
  const named = (files: readonly string[]) => `${files.slice(0, MAX_NAMED_FILES).join(", ")}${files.length > MAX_NAMED_FILES ? `, and ${files.length - MAX_NAMED_FILES} more` : ""}`;
  const unreadNotes = [
    ...(unread.length ? [`The app could not read all of the merge: ${named(unread)}.`] : []),
    ...(unshown.length ? [`Part of the merge did not fit in what one of its owners was shown, so that owner did not check it: ${named(unshown)}.`] : [])
  ];
  const personNeeded = unreadNotes.length > 0;
  const reversed = reversalNote(decisions);
  // The rule of finished work (lib/autonomy/finished-work.ts): requests go back first, with what another owner left for a
  // person, which is asked when the work returns. An owner who asked for changes is answered by the agent, never by a
  // person's yes (decision 0066), also where something could not be read: the next review of the merge finds that again.
  const escalated = escalationsOf(decisions);
  if (combined.status === "changes_requested") return { verdict: "changes", reasons: combined.reasons.map(clean), requests: pointsOf(decisions.filter((decision) => decision.decision === "request_changes")).map(clean), escalated };
  if (combined.status !== "approved" || personNeeded) {
    const words = describeOwnerDecisions(decisions);
    // The app's own notes first; the cut of a long summary takes only the owners' words.
    const notes = [reversed, ...unreadNotes].filter(Boolean);
    // One reason per owner who left it to a person. When every owner who did not approve could not look, the integration
    // worker waits for the owners before the person is asked (OWNERS_WAIT_DAYS, lib/must-ask/main-door.ts).
    // An owner who could not look beside others who did is a reason of its own: a yes to the others' points does not
    // stand in for that owner's look (decision 0066).
    const reasons = [
      ...decisions.filter(({ decision }) => decision === "escalate").map((decision) => holdReason("escalated", { about: decision.ownerName, ...(decision.recommendation ? { detail: decision.recommendation } : {}), salt: escalationKinds(decision) })),
      ...decisions.filter(({ decision }) => decision === "unavailable").map(({ ownerName }) => holdReason("not_reviewed", { about: ownerName })),
      ...(unread.length ? [holdReason("unread", { detail: unread.slice(0, MAX_NAMED_FILES).join(", "), salt: unread })] : []),
      ...(unshown.length ? [holdReason("unshown", { detail: unshown.slice(0, MAX_NAMED_FILES).join(", "), salt: unshown })] : [])
    ];
    // A marked reversal is never sent back by itself (combineOwnerDecisions), and a yes never answers a request for
    // changes (decision 0066): a person decides in a question of its own whether it goes back, as before.
    const changesAsked = decisions.some(({ decision }) => decision === "request_changes");
    return { ...hold(reasons, notes.join("\n"), [...notes, ...pointsOf(decisions)], words), decisions, ...(changesAsked ? { noYes: true as const } : {}) };
  }
  return { verdict: "pass", decisions };
}

/**
 * What kind of escalation an owner's is, and the files it names: a new escalation by the same owner of the same commit
 * and result that names another kind or another file is a reason of its own, which a yes to the first does not answer.
 * Its free words are not part of it: they differ from run to run.
 */
function escalationKinds(decision: OwnerDecisionSummary): string[] {
  const question = decision.question ? [`question:${decision.question.ordinary ? "ordinary" : "person"}:${decision.question.loosening}${decision.question.namesStop ? ":stop" : ""}`] : [];
  const weakens = (decision.weakens ?? []).map((file) => `weakens:${file}`);
  const verdicts = (decision.weakeningVerdicts ?? []).filter(({ verdict }) => verdict !== "does_not_weaken").map(({ file, verdict }) => `${verdict}:${file}`);
  const flags = [decision.unnamedLoosenings?.length ? "unnamed-loosening" : "", decision.sinceAcceptance?.verdict === "new_weakening" || decision.sinceAcceptance?.verdict === "cannot_judge" ? `since:${decision.sinceAcceptance.verdict}` : "", decision.convertedApproval ? "converted" : "", decision.cutPlan ? "cut" : "", decision.reversal ? "reversal" : ""].filter(Boolean);
  // The files the owner looked at: an escalation that names other files is a new one (decision 0066, "A yes for one commit").
  const files = [...new Set([...(decision.files ?? []), ...(decision.weakens ?? []), ...(decision.weakeningVerdicts ?? []).filter(({ verdict }) => verdict !== "does_not_weaken").map(({ file }) => file)])].map((file) => `${ESCALATION_FILE}${file}`);
  return [...new Set([...question, ...weakens, ...verdicts, ...flags, ...files])];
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

  if (!record.ownersApproved || record.method !== REVIEW_METHOD) found.push(OBSTACLE.notApproved);
  if (!matches.every((match) => record.ownerIds.includes(match.playbook.id))) found.push(OBSTACLE.otherOwners);

  // A base that did not move has no change of its own, which `listChange` would call unreadable.
  const base = from === before ? [] : listChange(git, from, before);
  if (!base) return unreadable();
  // The app's own records change on the base at every merge (lib/records/write.ts), and no agent's change can reach them.
  const baseFiles = base.map((entry) => entry.path).filter((file) => !isWrittenByApp(file));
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

/**
 * The commit on rf/integration's own line that brought in the held work whose branch is at `head`. Having the commit is not
 * enough to call the work merged: a merge can drop what it merges (`git merge -s ours`), a later commit can take it out
 * again, and a branch can be reset to a commit that was there anyway. So it must be a merge that no other session is
 * recorded with, and every file the work changed must differ from what was there before that merge, or have been the same,
 * and in both cases differ now from what the work started from.
 * Merging rf/integration into a branch that is in it already only moves the branch there; then the work is the last commit
 * the app asked about that is not on that line itself, and the accepted commit must hold it. The caller has refused grafts and shallow history already (`findMergeOverrides`).
 */
function whatBroughtIn(input: MergeReviewInput, head: string): { broughtInBy: string; acceptedCommit: string; workCommit: string } | { why: string } {
  const { session, before, git } = input;
  const lines = linesOf(git);
  const found = mergeOf(input, head);
  if (!found) return { why: "no merge brought it in" };
  const { line, commit, after, merge } = found;
  // The person accepted `head`: a yes to a commit without the work says nothing about it.
  if (head !== commit && !after.has(head)) return { why: `the commit a person accepted, ${head.slice(0, 12)}, does not hold the work the app last asked about, ${commit.slice(0, 12)}` };
  const other = listSessionsForProject(session.projectId).find((entry) => entry.id !== session.id && entry.integrationState?.mergedCommit === merge);
  if (other) return { why: `the merge ${merge.slice(0, 12)} is the one of ${other.id}` };
  const from = lines(["rev-parse", "--verify", `${merge}^1`])[0] ?? "";
  const bases = lines(["merge-base", "--all", from, commit]);
  const paths = (a: string, b: string) => listChange(git, a, b)?.map((entry) => entry.path);
  // Work of which a part was in already is not compared from its start, so it is not called merged.
  if (bases.length === 1 && !line.includes(bases[0])) return { why: `a part of the work was in it before the merge ${merge.slice(0, 12)}` };
  const work = bases.length === 1 ? paths(bases[0], commit) : undefined;
  const missing = paths(from, commit);
  const [brought, kept, still] = [paths(from, merge), paths(from, before), paths(bases[0], before)];
  if (!work || !missing || !brought || !kept || !still) return { why: `what the merge ${merge.slice(0, 12)} brought in could not be read, or it was nothing` };
  const left = work.filter((path) => !still.includes(path) || (missing.includes(path) && !(brought.includes(path) && kept.includes(path))));
  if (left.length) return { why: `these files are as they were before the merge ${merge.slice(0, 12)}: ${left.slice(0, MAX_NAMED_FILES).join(", ")}${left.length > MAX_NAMED_FILES ? `, and ${left.length - MAX_NAMED_FILES} more` : ""}` };
  return { broughtInBy: merge, acceptedCommit: head, workCommit: commit };
}

const linesOf = (git: MergeReviewInput["git"]) => (args: string[]): string[] => {
  const result = git(["--no-replace-objects", ...args]);
  return result.status === 0 ? result.stdout.trim().split(/\s+/).filter(Boolean) : [];
};

/** The commit on rf/integration's own line that brought in the work of `head`, if one did. */
function mergeOf({ session, before, git }: Pick<MergeReviewInput, "session" | "before" | "git">, head: string): { line: string[]; commit: string; after: Set<string>; merge: string } | undefined {
  const lines = linesOf(git);
  const line = lines(["rev-list", "--first-parent", before]);
  const commit = line.includes(head) ? reviewedCommits(session).filter((entry) => !line.includes(entry)).at(-1) : head;
  if (!line.length || !commit) return undefined;
  const after = new Set(lines(["rev-list", "--ancestry-path", `${commit}..${before}`]));
  const merge = line.filter((entry) => after.has(entry)).at(-1);
  return merge ? { line, commit, after, merge } : undefined;
}

/**
 * Files the app read whole that an owner had no room for, even in further passes, and that no other owner of them saw
 * whole and approved (review of e50a1872); not those the app could not read (`unread`).
 */
export function unshownFiles(decisions: readonly OwnerDecisionSummary[], unread: readonly string[]): string[] {
  const sawWhole = (file: string) => decisions.some((decision) => decision.decision === "approve" && decision.files?.includes(file) && !decision.unseen?.includes(file));
  return [...new Set(decisions.flatMap((decision) => decision.unseenForRoom ?? []))].filter((file) => !unread.includes(file) && !sawWhole(file));
}

async function askOwners(input: MergeReviewInput, change: ChangeSet, matches: OwnerMatch[], commit: string | undefined): Promise<OwnerDecisionSummary[]> {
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
  // Each owner's answer is stored as soon as it is there, before any step that can fail, and reused by a later try of the
  // same change (decision 0066): a failure after it never pays for that owner's review again.
  const asked = ownerAnswersFor(session.id, input, change, commit);
  const answers: OwnerAnswerStore = {
    about: asked.change,
    // The trial merge is made anew on every try, so its id differs while the commit, the commit before and the result,
    // which the key holds, are the same.
    volatile: [merged],
    // An entry of older code (a processed decision, not the owner's text) is not used: that owner is asked again.
    find: (key) => (typeof asked.answers[key] === "string" ? asked.answers[key] : undefined),
    keep: (key, text) => {
      asked.answers[key] = text;
      writeMetadataValue(integrationOwnerAnswersKey(session.id), JSON.stringify(asked));
    }
  };
  try {
    for (const match of matches) {
      try {
        // Files that lacked room follow in further passes, as at finished work (MAX_REVIEW_PASSES); only what does not fit
        // even then holds the merge for a person (`unshown`).
        decisions.push(await reviewChangeAsOwner(session.id, match, change, { ...input.owner, repoRoot: path }, notes, previous, { answers, coverUnseen: true }));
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

/**
 * Owners' answers about one change of a session's merge: the session's commit, from `before` to the result `tree`, with
 * the same question; each the owner's own answer text, keyed by a fingerprint of the whole call as it would be sent
 * (`ownerCallKey`, lib/playbooks/owner-run.ts).
 */
interface OwnerAnswers {
  change: string;
  answers: Record<string, unknown>;
}

/** What the answers are about: the session's commit, the change (the commit before and the result) and what the owners were asked to settle. */
function ownerAnswersFor(sessionId: string, input: MergeReviewInput, change: ChangeSet, commit: string | undefined): OwnerAnswers {
  const about = createHash("sha256").update(JSON.stringify([commit ?? null, input.before, input.tree, change.settle ?? null])).digest("hex");
  try {
    const stored = JSON.parse(readMetadataValue(integrationOwnerAnswersKey(sessionId)) || "null") as OwnerAnswers | null;
    if (stored?.change === about && stored.answers && typeof stored.answers === "object") return stored;
  } catch {
    // Unreadable: asked again.
  }
  return { change: about, answers: {} };
}

/**
 * Drops the owners' stored answers of a session once a review of its merge finished, and after any answer of a person
 * about the session (`answerDecision`, lib/autonomy/decisions.ts): the next review asks them again.
 */
export function forgetOwnerAnswers(sessionId: string): void {
  writeMetadataValue(integrationOwnerAnswersKey(sessionId), "");
}

/**
 * After a person's answer to a question about sessions (its action's session, or each held merge of the day's question):
 * their owners' stored answers are dropped, so what the person said is told to the owners at the next review.
 */
export function forgetOwnerAnswersAfter(item: AttentionItem): void {
  const decision = item.decision;
  if (!decision?.answer || !personAnswered(decision.answer)) return;
  // "Not now" tells an owner nothing new.
  if (decision.answer.optionId === MAIN_DOOR_LATER) return;
  const action = decision.action as { sessionId?: unknown; type?: string; topic?: string; groups?: Array<{ held?: { sessionId?: unknown } }> } | undefined;
  const ids = new Set<string>();
  if (typeof action?.sessionId === "string") ids.add(action.sessionId);
  for (const group of action?.type === "record_only" && action.topic === "main_door" ? (action.groups ?? []) : []) if (typeof group.held?.sessionId === "string") ids.add(group.held.sessionId);
  for (const id of ids) {
    if (readMetadataValue(integrationOwnerAnswersKey(id))) forgetOwnerAnswers(id);
  }
}

function unavailable(match: OwnerMatch, summary: string): OwnerDecisionSummary {
  const playbook = match.playbook as { name: string; templateKey?: string };
  const reviewsEverything = playbook.templateKey === QUALITY_MANAGER_TEMPLATE_KEY ? { reviewsEverything: true } : {};
  return { ownerId: match.playbook.id, ownerName: playbook.name, decision: "unavailable", summary, ...reviewsEverything };
}
