/**
 * What a send-back names: the rf/integration commit at the moment of sending and, for a conflict, the files a trial merge
 * with that commit reports. The trial merge (`git merge-tree`) changes no ref, index or working file; it does add objects
 * to the repository. Git runs as the project user (`runGit`).
 */
import { resolveGitMode, runGit } from "@/lib/git-runtime";
import type { GitRuntimeMode } from "@/lib/git-runtime";
import { defaultSessionBranch } from "@/lib/git-worktrees";
import { INTEGRATION_BRANCH, isCommitId } from "@/lib/integration-state";
import type { HandBackInfo } from "@/lib/integration-state";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { patchSession } from "@/lib/mock-db";
import { cleanRepositoryText } from "@/lib/plan-drift";
import type { IntegrationState, Session } from "@/lib/types";

const logger = getLogger("integration.handback");

export const MAX_HANDBACK_FILES = 30;
const MAX_ROUNDS = 3;

/** Clears what an earlier hand-back stored. */
export const NO_HANDBACK_INFO = {
  integrationCommit: undefined,
  conflictFiles: undefined,
  conflictFilesOmitted: undefined
} satisfies Partial<IntegrationState>;

export type HandBackGit = (args: string[]) => ReturnType<typeof runGit>;

export function handBackBranch(session: Session): string {
  return session.branchName ?? session.branchPush?.branch ?? defaultSessionBranch(session.id);
}

/** File names are written by whoever committed them: cleaned, and at most `MAX_HANDBACK_FILES` of them. */
export function cleanFileList(files: readonly string[]): { files: string[]; omitted: number } {
  return { files: files.slice(0, MAX_HANDBACK_FILES).map((file) => cleanRepositoryText(file)), omitted: Math.max(0, files.length - MAX_HANDBACK_FILES) };
}

/** Undefined means the files could not be listed, never that there are none. */
function trialConflicts(git: HandBackGit, commit: string, branch: string): string[] | undefined {
  const merged = git(["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", commit, `refs/heads/${branch}`]);
  if (merged.ok) return [];
  if (merged.completed?.status !== 1) return undefined;
  // The first field is the id of the merged tree; the conflicting files follow.
  const files = merged.completed.stdout.split("\0").slice(1).filter(Boolean);
  return files.length ? files : undefined;
}

export function collectHandBackInfo(git: HandBackGit, branch: string, withFiles: boolean): HandBackInfo {
  const readTip = () => {
    const read = git(["rev-parse", "--verify", "--quiet", `refs/heads/${INTEGRATION_BRANCH}^{commit}`]);
    const commit = read.ok ? read.value.stdout.trim() : "";
    return isCommitId(commit) ? commit : undefined;
  };
  let commit = readTip();
  for (let round = 1; commit; round += 1) {
    const files = withFiles ? trialConflicts(git, commit, branch) : undefined;
    const now = readTip();
    const moved = Boolean(now) && now !== commit;
    if (!moved || round >= MAX_ROUNDS) {
      const named = files ? cleanFileList(files) : undefined;
      return { integrationCommit: commit, conflictFiles: named?.files, conflictFilesOmitted: named?.omitted || undefined, ...(moved ? { stillMoving: true } : {}) };
    }
    commit = now;
  }
  return {};
}

/**
 * Collects what the next hand-back message names and stores it on the session, replacing what an earlier one stored.
 * A schema collision and failing checks get the commit only.
 */
export function refreshHandBack(session: Session, input: { kind: "conflict" | "checks_failed"; cwd: string; mode?: GitRuntimeMode }): HandBackInfo {
  const { projectId, id: sessionId, integrationState } = session;
  const context = { projectId, sessionId };
  let info: HandBackInfo = {};
  try {
    const mode = resolveGitMode(input.mode);
    const withFiles = input.kind === "conflict" && !integrationState?.message?.startsWith("Data schema version collision");
    info = collectHandBackInfo((args) => runGit({ projectId, cwd: input.cwd, args, mode }), handBackBranch(session), withFiles);
  } catch (error) {
    logger.warn("could not read the integration branch for a hand-back", { ...context, error: serializeError(error) });
  }
  if (integrationState) {
    patchSession(sessionId, {
      integrationState: {
        ...integrationState,
        integrationCommit: info.integrationCommit,
        conflictFiles: info.conflictFiles,
        conflictFilesOmitted: info.conflictFilesOmitted
      }
    });
  }
  return info;
}
