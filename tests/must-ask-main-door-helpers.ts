/**
 * What the tests of the door to main share (tests/must-ask-main-door*.test.ts): the repository, the app's merges on rf/integration and the looks at the door and the day's question.
 */
import { afterEach, beforeEach, vi } from "vitest";

import { createSession, getSessionById, listAttentionItems, patchSession, setSessionPlan, transitionSessionStatus } from "@/lib/mock-db";
import { mayGoToMain, raiseMainDoorQuestions, setGitHubMainForTests } from "@/lib/must-ask/main-door";
import type { AttentionItem, MergeOwners } from "@/lib/types";
import { PROJECT } from "./autonomy-helpers";
import { commit, defaultBranch, freshProject, git, githubMainIsMainTip, integrationTip, moveIntegration, repository, shared } from "./gate-conformance/repository";
import type { Files } from "./gate-conformance/repository";

export const CAPS = "lib/autonomy/guards.ts";
export const cap = (usd: number) => ({ [CAPS]: `export const DAILY_CAP_USD = ${usd};\n` });
export const PERSON = { id: "u-admin" };
export const DAY = new Date("2026-12-27T09:00:00.000Z");
export const NEXT_DAY = new Date("2026-12-28T09:00:00.000Z");

export const main = () => git(shared(), "rev-parse", `refs/remotes/origin/${defaultBranch()}`);
/** Work the app combined into rf/integration: a commit there, recorded as a session's merge. */
export function appMerge(files: Files, options: { asMerge?: boolean } = {}): { id: string; commit: string; work: string } {
  const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Do the task" });
  let at: string;
  let work: string;
  if (options.asMerge) {
    // The session's own commit, and the merge of it the app made, as in lib/integration.ts.
    const repo = shared();
    const from = integrationTip() ?? git(repo, "rev-parse", defaultBranch());
    git(repo, "checkout", "-q", "--detach", from);
    work = commit(repo, files, "the session's work");
    git(repo, "checkout", "-q", "--detach", from);
    git(repo, "merge", "-q", "--no-ff", "--no-edit", work);
    at = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", defaultBranch());
    git(repo, "update-ref", "refs/heads/rf/integration", at);
  } else work = at = moveIntegration(files);
  patchSession(session.id, { integrationState: { status: "merged", attempts: 0, queuedAt: "", updatedAt: "", mergedCommit: at, mergeMadeByApp: true } });
  return { id: session.id, commit: at, work };
}
/** A completed session whose owners' review recorded `commit`. */
export function finished(id: string, commit: string): void {
  if (getSessionById(id)!.status !== "completed") {
    setSessionPlan(id, "Steps:\n1. Do it");
    transitionSessionStatus(id, "completed");
  }
  patchSession(id, { reviewRecord: { commit, from: "0".repeat(40), tree: "t", ownersApproved: true, ownerIds: ["pb-security"], personAccepted: false } });
}
/** What the owners said about exactly the merge of `commit` with the result `tree`: Security approved. */
export const approvedOwners = (commit: string, tree: string): MergeOwners => ({ commit, tree, verdict: "approved", views: [{ ownerName: "Security", decision: "approve", security: true, summary: "Fine." }] });
export const treeOf = (rev: string) => git(shared(), "rev-parse", `${rev}^{tree}`);
/** The session's merge is being made again. */
export const merging = (id: string) => patchSession(id, { integrationState: { ...getSessionById(id)!.integrationState!, status: "merging" } });
export const door = (commit: string, at = main()) => mayGoToMain({ projectId: PROJECT, commit, main: at }, { mode: "real" });
export const mainDoorQuestions = (status: AttentionItem["status"] = "open") => listAttentionItems({ projectIds: [PROJECT] }).filter((item) => item.status === status && item.decision?.action.type === "record_only" && item.decision.action.topic === "main_door");
export const ask = (now = DAY) => raiseMainDoorQuestions(now, { mode: "real" });
export const fileAt = (rev: string, path: string) => {
  try {
    return git(shared(), "show", `${rev}:${path}`);
  } catch {
    return undefined;
  }
};

/** Every test of the door starts from a fresh project whose repository has a spending limit of 20, and GitHub's main as the checkout's. */
export function startEachTestWithTheDoorRepository(): void {
  beforeEach(() => {
    githubMainIsMainTip();
    freshProject();
    repository(cap(20));
  });
  afterEach(() => {
    setGitHubMainForTests(undefined);
    vi.unstubAllEnvs();
  });

}
