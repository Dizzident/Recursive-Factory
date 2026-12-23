/**
 * Asks a person to apply the files a review push held back (lib/git-protected-paths.ts).
 *
 * The decision is record-only: no answer, on the merge topic or otherwise, merges the review branch, starts an
 * integration, changes the default branch or releases the session's worktree.
 */
import { createHash } from "node:crypto";

import { requestDecision } from "@/lib/autonomy/decisions";
import { getParentRepositoryByProjectId, getSessionById } from "@/lib/mock-db";
import type { HeldFiles, SessionBranchPushRecord } from "@/lib/types";

export function raiseHeldFilesDecision(input: {
  projectId: string;
  held: HeldFiles;
  /** The local branch that holds the full copy. */
  branch: string;
  /** Whether a review branch without these files is on GitHub. */
  pushed: boolean;
  defaultBranch: string;
  sessionId?: string;
  link?: string;
}): void {
  const { held, branch, defaultBranch } = input;
  // By content: files another session inherited from this one are not asked about twice.
  const content = createHash("sha256")
    .update(held.entries.map((entry) => `${entry.path} ${entry.value}`).sort().join("\n"))
    .digest("hex");
  const files = `${held.names.map((name) => `- ${name}`).join("\n")}${held.omitted ? `\n(and ${held.omitted} more)` : ""}`;
  requestDecision({
    projectId: input.projectId,
    dedupeKey: `held-files:${content}`,
    title: `Apply held-back files to ${defaultBranch} by hand`,
    question: `The app does not push changes under .github or to CODEOWNERS. Will you apply these to ${defaultBranch} yourself?`,
    context:
      `${files}\n\nThe full copy is in the local branch ${branch}. ` +
      (input.pushed
        ? "A review branch without these files was pushed; its code may expect them."
        : "No review branch was pushed: nothing else was left to review."),
    options: [
      { id: "apply_by_hand", label: "I will apply them", description: "Records your answer. Nothing is merged or changed by the app." },
      { id: "leave_out", label: "Leave them out", description: "Records your answer. Nothing is merged or changed, and the session's checkout stays." }
    ],
    ruleId: "merge_to_default_branch",
    link: input.link,
    action: { type: "record_only", topic: "merge", ...(input.sessionId ? { sessionId: input.sessionId } : {}) }
  });
}

/** After a session's push: asks when this push itself held files back. */
export function raiseSessionHeldFiles(sessionId: string, record: SessionBranchPushRecord | undefined): void {
  const session = getSessionById(sessionId);
  const parent = session ? getParentRepositoryByProjectId(session.projectId) : undefined;
  if (!session || !parent || !record?.held || !(record.status === "pushed" || record.reason === "held_only")) {
    return;
  }
  // A push that only kept an earlier push's held files on record is for another branch.
  if (record.held.branch !== record.branch) {
    return;
  }
  raiseHeldFilesDecision({
    projectId: session.projectId,
    held: record.held,
    branch: record.held.branch!,
    pushed: record.status === "pushed",
    defaultBranch: parent.defaultBranch,
    sessionId,
    link: `/projects/${session.projectId}/sessions/${sessionId}`
  });
}
