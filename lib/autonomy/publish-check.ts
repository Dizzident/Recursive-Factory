/**
 * The app's own check before a completed session's branch is pushed, for a version it has not checked yet (point 1 of
 * the review of batch 2): run on the autopilot's pass for every push that was refused for it, and before a person's
 * "Push branch". It stores what a push would publish (`recordPublishCheck`, lib/must-ask/publish.ts) and then pushes,
 * or asks a person first where something needs their yes. Nothing here pushes past `pushSessionWork`, which checks again.
 */
import { existsSync } from "node:fs";

import { defaultCheckoutRunner } from "@/lib/autonomy/finished-work";
import type { CheckoutRunner } from "@/lib/autonomy/finished-work";
import { requestDecision } from "@/lib/autonomy/decisions";
import { defaultSessionBranch } from "@/lib/git-worktrees";
import { INTEGRATION_BRANCH } from "@/lib/integration-state";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { getParentRepositoryByProjectId, getSessionById, listAllProjects, listSessionsForProject, pushSessionWork } from "@/lib/mock-db";
import { describeMustAsk, mustAskOfChange, mustAskRule } from "@/lib/must-ask/gate";
import { MUST_ASK_ITEMS } from "@/lib/must-ask/items";
import { openAtPush, publishRefusal, recordPublishCheck, WAITS_FOR_YES } from "@/lib/must-ask/publish";
import { MAX_READ_BYTES } from "@/lib/must-ask/read";
import { raiseSessionHeldFiles } from "@/lib/held-files-decision";
import { sharedCheckoutPath } from "@/lib/session-workspace";
import type { MustAskEffect } from "@/lib/must-ask/effects";
import type { Session, SessionBranchPushRecord } from "@/lib/types";

const logger = getLogger("publish-check");
const GIT_TIMEOUT_MS = 60_000;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The two options of the question before a push. Only a person may choose the first (`needsPersonToChoose`). */
export const PUBLISH_OPTIONS = [
  { id: "allow", label: "Publish it", description: "Push this work's branch to GitHub as it is." },
  { id: "keep", label: "Keep it unpublished", description: "Nothing is pushed. The work stays completed in the app; its branch stays here." }
];

/** The commit a push of the session's branch would send, and the commit it is measured from; undefined when git cannot tell. */
async function pushedVersion(session: Session, runner: CheckoutRunner): Promise<{ from: string; to: string } | undefined> {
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
  if (!to) return undefined;
  const defaultBranch = getParentRepositoryByProjectId(session.projectId)?.defaultBranch ?? "main";
  // What rf/integration or main already holds is out already; what is new is measured from there.
  for (const base of [INTEGRATION_BRANCH, `origin/${defaultBranch}`]) {
    const from = await git(["merge-base", base, to]);
    if (from) return { from, to };
  }
  return undefined;
}

/**
 * Checks the version of the session's branch a push would send and stores the check; then pushes it for `actorUserId`
 * where nothing needs a person's yes, or asks a person. Returns the push's record, or the refusal it stored.
 */
export async function checkThenPush(sessionId: string, actorUserId: string, deps: { runner?: CheckoutRunner } = {}): Promise<SessionBranchPushRecord | undefined> {
  const session = getSessionById(sessionId);
  if (!session || session.status !== "completed") return undefined;
  const runner = deps.runner ?? defaultCheckoutRunner;
  try {
    const version = await pushedVersion(session, runner);
    const git = (args: string[]) => runner({ projectId: session.projectId, cwd: session.worktreePath && existsSync(session.worktreePath) ? session.worktreePath : sharedCheckoutPath(session.projectId), command: "git", args, timeoutMs: GIT_TIMEOUT_MS, maxStdoutBytes: MAX_READ_BYTES });
    // A version git cannot name is checked as a change that cannot be read, which a person decides.
    const { effects, open } = await mustAskOfChange(session, git, version, { personOnly: true });
    if (version) recordPublishCheck(sessionId, { commit: version.to, from: version.from, effects });
    if (version && open.length === 0) {
      const outcome = pushSessionWork(sessionId, actorUserId);
      raiseSessionHeldFiles(sessionId, outcome);
      return outcome;
    }
    askBeforePush(session, version?.to, open);
    return pushSessionWork(sessionId, actorUserId);
  } catch (error) {
    logger.error("could not check work before its push", { projectId: session.projectId, sessionId, error: serializeError(error) });
    return undefined;
  }
}

/** The question before a push: what it would publish, for exactly this commit. Without a commit nothing can be allowed. */
function askBeforePush(session: Session, commit: string | undefined, open: readonly MustAskEffect[]): void {
  if (!commit || !open.length) return;
  const title = session.initialPrompt.split("\n")[0].slice(0, 80);
  requestDecision({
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

/** The answer to the question before a push: a person's yes pushes now, at exactly that commit; anything else pushes nothing. */
export function answerPublish(sessionId: string, optionId: string, userId: string): string {
  if (optionId !== "allow") return "Kept unpublished: nothing was pushed. The work stays completed in the app.";
  const outcome = pushSessionWork(sessionId, userId);
  raiseSessionHeldFiles(sessionId, outcome);
  return outcome?.message ?? "Nothing was pushed: the session is gone.";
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
        // Still no yes: asked once for exactly that commit (an answer of "Keep it unpublished" is not asked again).
        if (push.reason === "needs_yes" && "refused" in publishRefusal(session.id)) {
          askBeforePush(session, session.publishCheck?.commit, openAtPush(session));
          continue;
        }
        const outcome = push.reason === "needs_yes" ? pushSessionWork(session.id, push.actorUserId) : await checkThenPush(session.id, push.actorUserId, deps);
        if (push.reason === "needs_yes") raiseSessionHeldFiles(session.id, outcome);
        done.push(session.id);
      } catch (error) {
        logger.error("could not push work the app had held back", { projectId: project.id, sessionId: session.id, error: serializeError(error) });
      }
    }
  }
  return done;
}
