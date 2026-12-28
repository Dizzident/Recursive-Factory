/**
 * The app's own check before a completed session's branch is pushed, for a version it has not checked yet (point 1 of
 * the review of batch 2): run on the autopilot's pass for every push that was refused for it, and before a person's
 * "Push branch". It stores what a push would publish (`recordPublishCheck`, lib/must-ask/publish.ts) and then pushes,
 * or asks a person first where something needs their yes. Nothing here pushes past `pushSessionWork`, which checks again.
 */
import { existsSync } from "node:fs";

import { defaultCheckoutRunner } from "@/lib/autonomy/finished-work";
import type { CheckoutRunner } from "@/lib/autonomy/finished-work";
import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { requestDecision, requestDecisionAgain } from "@/lib/autonomy/decisions";
import { defaultSessionBranch } from "@/lib/git-worktrees";
import { INTEGRATION_BRANCH } from "@/lib/integration-state";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { createAttentionItem, getParentRepositoryByProjectId, getSessionById, getUserById, listAllProjects, listOpenPublishQuestionsIn, listSessionsForProject, patchSession, pushSessionWork, withdrawDecisionItem } from "@/lib/mock-db";
import { describeMustAsk, mustAskOfChange, mustAskRule, takesEffectWhenPushed } from "@/lib/must-ask/gate";
import { MUST_ASK_ITEMS } from "@/lib/must-ask/items";
import { CANNOT_CHECK, keptUnpublished, openAtPush, publishRefusal, recordPublishCheck, WAITS_FOR_YES } from "@/lib/must-ask/publish";
import { MAX_READ_BYTES } from "@/lib/must-ask/read";
import { raiseSessionHeldFiles } from "@/lib/held-files-decision";
import { sharedCheckoutPath } from "@/lib/session-workspace";
import type { MustAskEffect } from "@/lib/must-ask/effects";
import type { Session, SessionBranchPushRecord } from "@/lib/types";

const logger = getLogger("publish-check");
const GIT_TIMEOUT_MS = 60_000;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Passes in a row that could not tell which commit to check, before a person is told in a notice of its own. */
export const TRIES_BEFORE_NOTICE = 3;

/** The two options of the question before a push. Only a person may choose either (`needsPersonToChoose`). */
export const PUBLISH_OPTIONS = [
  { id: "allow", label: "Publish it", description: "Push this work's branch to GitHub as it is." },
  { id: "keep", label: "Keep it unpublished", description: "Nothing is pushed. The work stays completed in the app; its branch stays here." }
];

/** The commit a push of the session's branch would send, and the commit it is measured from; undefined when git cannot tell. */
async function pushedVersion(session: Session, runner: CheckoutRunner): Promise<{ from: string; to: string } | undefined> {
  return (await branchVersion(session, runner)).version;
}

/** As `pushedVersion`, and the commit the branch is at, also where it shares no history with the project. */
async function branchVersion(session: Session, runner: CheckoutRunner): Promise<{ version?: { from: string; to: string }; tip?: string }> {
  const live = Boolean(session.worktreePath) && existsSync(session.worktreePath!);
  // As `pushSessionWork` pushes: from the session's own checkout, or its branch by name from the shared one.
  const cwd = live ? session.worktreePath! : sharedCheckoutPath(session.projectId);
  const ref = live ? "HEAD" : `refs/heads/${session.branchName ?? defaultSessionBranch(session.id)}`;
  const git = async (args: string[]) => {
    const result = await runner({ projectId: session.projectId, cwd, command: "git", args, timeoutMs: GIT_TIMEOUT_MS, maxStdoutBytes: MAX_READ_BYTES });
    const out = result.status === 0 && !result.timedOut ? result.stdout.trim() : "";
    return OBJECT_ID.test(out) ? out : undefined;
  };
  const to = await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  if (!to) return {};
  const defaultBranch = getParentRepositoryByProjectId(session.projectId)?.defaultBranch ?? "main";
  // What rf/integration or main already holds is out already; what is new is measured from there.
  for (const base of [INTEGRATION_BRANCH, `origin/${defaultBranch}`]) {
    const from = await git(["merge-base", base, to]);
    if (from) return { version: { from, to }, tip: to };
  }
  return { tip: to };
}

/**
 * Checks the version of the session's branch a push would send and stores the check; then pushes it for `actorUserId`
 * where nothing needs a person's yes, or asks a person. Returns the push's record, or the refusal it stored.
 */
export async function checkThenPush(sessionId: string, actorUserId: string, deps: { runner?: CheckoutRunner; again?: boolean } = {}): Promise<SessionBranchPushRecord | undefined> {
  const session = getSessionById(sessionId);
  if (!session || session.status !== "completed") return undefined;
  const runner = deps.runner ?? defaultCheckoutRunner;
  try {
    const version = await pushedVersion(session, runner);
    const git = (args: string[]) => runner({ projectId: session.projectId, cwd: session.worktreePath && existsSync(session.worktreePath) ? session.worktreePath : sharedCheckoutPath(session.projectId), command: "git", args, timeoutMs: GIT_TIMEOUT_MS, maxStdoutBytes: MAX_READ_BYTES });
    // A version git cannot name is checked as a change that cannot be read, which a person decides.
    const { effects, open: unanswered } = await mustAskOfChange(session, git, version, { personOnly: true });
    // Only what a push publishes waits for it (a secret, or what could not be read); the rest of the must-ask list takes
    // effect at the merge or the deploy, and is asked about there (lib/must-ask/when.ts).
    const open = unanswered.filter((effect) => takesEffectWhenPushed(effect));
    if (version) {
      // Questions about an older commit of the branch go, also when "Push branch" is pressed before the app's next pass.
      withdrawOlderQuestions(session, version.to);
      recordPublishCheck(sessionId, { commit: version.to, from: version.from, effects });
    }
    if (version && open.length === 0) {
      const outcome = pushSessionWork(sessionId, actorUserId);
      raiseSessionHeldFiles(sessionId, outcome);
      return outcome;
    }
    // "Push branch" pressed again after a person kept the work unpublished asks anew; the app's own pass does not.
    askBeforePush(session, version?.to, open, deps.again);
    return pushSessionWork(sessionId, actorUserId);
  } catch (error) {
    logger.error("could not check work before its push", { projectId: session.projectId, sessionId, error: serializeError(error) });
    return undefined;
  }
}

/** The question before a push: what it would publish, for exactly this commit. Without a commit nothing can be allowed. */
function askBeforePush(session: Session, commit: string | undefined, open: readonly MustAskEffect[], again = false): void {
  // Both callers pass only what a push publishes (`takesEffectWhenPushed`): the filter in `checkThenPush`, and the stored
  // check, which holds nothing else (`recordPublishCheck`).
  if (!commit || !open.length) return;
  const title = session.initialPrompt.split("\n")[0].slice(0, 80);
  (again ? requestDecisionAgain : requestDecision)({
    projectId: session.projectId,
    dedupeKey: `publish:${session.id}:${commit}`,
    title: `Needs your yes (${MUST_ASK_ITEMS[open[0].item]}): publish ${title}`,
    question: "This completed work is not on GitHub yet. Pushing its branch publishes it, and it holds something you asked to decide yourself. Should it be published?",
    mustAsk: [...open],
    context: `${describeMustAsk(open).replace("If you accept this", "If you publish it")}\n\nThe work is completed in the app either way; only its branch on GitHub waits for your answer.`,
    options: PUBLISH_OPTIONS,
    ruleId: mustAskRule(open),
    link: `/projects/${session.projectId}/sessions/${session.id}`,
    action: { type: "record_only", topic: "publish", sessionId: session.id, commit },
    basis: { reason: WAITS_FOR_YES }
  });
}

/**
 * The answer to the question before a push: a person's yes pushes now, at exactly that commit; "Keep it unpublished"
 * pushes nothing and says so on the session, with how to publish it later; where the push of exactly that commit got
 * through before the answer, it says that instead and leaves the record of the push as it is. Only a person may give either.
 */
export function answerPublish(sessionId: string, optionId: string, userId: string, commit?: string): string {
  const session = getSessionById(sessionId);
  if (!session) return "Nothing was pushed: the session is gone.";
  if (optionId !== "allow") {
    const name = getUserById(userId)?.username ?? "a person";
    const at = new Date().toISOString();
    const pushed = alreadyPushed(session, commit);
    if (pushed) {
      // The push of exactly this commit got through before the answer (by another yes, for example): the record of that
      // push stays on the session as it is, and the answer says that it cannot take it back.
      recordAutopilotEvent({ projectId: session.projectId, ruleId: "publish_kept_after_push", kind: "recorded", summary: `${name} chose to keep commit ${pushed.slice(0, 12)} unpublished after it had already been pushed to GitHub; nothing was taken back.`, outcome: "recorded the answer", refs: { sessionId, commit: pushed } });
      return `Already on GitHub: this commit was pushed before your answer (${session.branchPush!.message}). Keeping it unpublished cannot take it back; nothing more was pushed.`;
    }
    patchSession(sessionId, { branchPush: { status: "skipped", reason: "kept", message: keptUnpublished(name, at), at } });
    return "Kept unpublished: nothing was pushed. The work stays completed in the app.";
  }
  const asked = session.branchPush?.actorUserId;
  let outcome = pushSessionWork(sessionId, userId);
  // Without a GitHub connection of their own, the connection of the account that asked for the push first.
  if (outcome?.reason === "no_github_connection" && asked && asked !== userId) outcome = pushSessionWork(sessionId, asked);
  raiseSessionHeldFiles(sessionId, outcome);
  if (outcome?.reason === "no_github_connection") tellPerson(session, "This work is not on GitHub: no GitHub connection to push it", `${outcome.message} The yes to publish it stands; press "Push branch" on the session once an account with a GitHub connection can push it.`);
  return outcome?.message ?? "Nothing was pushed: the session is gone.";
}

/**
 * The commit of the question when the session's latest push sent exactly it: a push sends only the commit the app
 * checked, so a push recorded after the check of that commit is a push of that commit.
 */
function alreadyPushed(session: Session, commit: string | undefined): string | undefined {
  const push = session.branchPush;
  const check = session.publishCheck;
  if (!commit || push?.status !== "pushed" || check?.commit !== commit || push.at < check.at) return undefined;
  return commit;
}

/** A plain notice for the project's members, once while it is open, so that unpushed work never waits in silence. */
function tellPerson(session: Session, title: string, detail: string): void {
  createAttentionItem({
    projectId: session.projectId,
    severity: "warning",
    title: `${title}: ${session.initialPrompt.split("\n")[0].slice(0, 60)}`,
    detail,
    link: `/projects/${session.projectId}/sessions/${session.id}`,
    membersOnly: true,
    key: `publish/${session.id.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "session"}`
  });
}

/**
 * The autopilot's pass: every completed session whose push was refused because the app had not checked that version, or
 * waits for a yes that has come since, is checked and pushed, or asked about. A push that waits for a person's open
 * question is left alone.
 */
export async function retryRefusedPushes(deps: { runner?: CheckoutRunner } = {}): Promise<string[]> {
  const done: string[] = [];
  for (const project of listAllProjects()) {
    for (const session of listSessionsForProject(project.id)) {
      const push = session.branchPush;
      if (session.status !== "completed" || push?.status !== "skipped" || !push.actorUserId || (push.reason !== "unchecked" && push.reason !== "needs_yes")) continue;
      try {
        const runner = deps.runner ?? defaultCheckoutRunner;
        const { tip } = await branchVersion(session, runner);
        const checked = session.publishCheck?.commit;
        if (push.reason === "needs_yes" && tip && checked && tip !== checked) {
          // The branch moved on since the check: the newer commit is checked, and the question about the older one goes.
          withdrawOlderQuestions(session, tip);
        } else if (push.reason === "needs_yes" && "refused" in publishRefusal(session.id)) {
          // Still no yes: asked once for exactly that commit. Where a person kept exactly that commit unpublished, their
          // answer is recorded on the session again (as a record from before it was kept would not say), and nothing asks.
          const refusal = publishRefusal(session.id);
          if ("refused" in refusal && refusal.refused.reason === "kept") pushSessionWork(session.id, push.actorUserId);
          else askBeforePush(session, checked, openAtPush(session));
          continue;
        }
        const recheck = push.reason === "unchecked" || (tip !== undefined && checked !== undefined && tip !== checked);
        const outcome = recheck ? await checkThenPush(session.id, push.actorUserId, deps) : pushSessionWork(session.id, push.actorUserId);
        if (!recheck) raiseSessionHeldFiles(session.id, outcome);
        noticeWhenStuck(session.id, push);
        done.push(session.id);
      } catch (error) {
        logger.error("could not push work the app had held back", { projectId: project.id, sessionId: session.id, error: serializeError(error) });
      }
    }
  }
  return done;
}

/**
 * Withdraws every open question before a push of this session about another commit than `tip`, the one its branch is at
 * now, and records each in the audit log with both commits.
 */
function withdrawOlderQuestions(session: Session, tip: string): void {
  for (const item of listOpenPublishQuestionsIn([session.projectId])) {
    const action = item.decision?.action;
    if (action?.type !== "record_only" || action.topic !== "publish" || action.sessionId !== session.id || action.commit === tip) continue;
    withdrawDecisionItem(item.id);
    recordAutopilotEvent({ projectId: session.projectId, ruleId: "publish_question_withdrawn", kind: "recorded", summary: `The question about publishing commit ${action.commit.slice(0, 12)} was withdrawn: the work's branch has moved on to commit ${tip.slice(0, 12)}, which the app checks again.`, outcome: "withdrew a question", refs: { sessionId: session.id, commit: action.commit, tip } });
  }
}

/** Counts passes in a row that could not tell which commit to check; at the third, a person is told in a notice. */
function noticeWhenStuck(sessionId: string, before: SessionBranchPushRecord): void {
  const session = getSessionById(sessionId);
  const push = session?.branchPush;
  if (!session || push?.status !== "skipped" || push.reason !== "unchecked") return;
  const tries = (before.reason === "unchecked" ? before.tries ?? 0 : 0) + 1;
  if (tries >= TRIES_BEFORE_NOTICE) {
    patchSession(sessionId, { branchPush: { ...push, tries, message: CANNOT_CHECK } });
    if (tries === TRIES_BEFORE_NOTICE) tellPerson(session, "This work is not on GitHub: the app cannot check it", CANNOT_CHECK);
  } else patchSession(sessionId, { branchPush: { ...push, tries } });
}
