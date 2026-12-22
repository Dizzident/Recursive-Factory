/**
 * Which code new work starts from: a base the brief names, else the integration branch (where accepted work is
 * combined) when it is ahead of the default branch, else the default branch. Plans and session worktrees use the same
 * choice. What merges into the default branch is untouched: this only changes where new work begins.
 */
import { fetchRemoteBranch, runGit } from "@/lib/git-runtime";
import type { GitRuntimeMode } from "@/lib/git-runtime";
import { INTEGRATION_BRANCH } from "@/lib/integration-state";
import { getLogger } from "@/lib/logging/logger";

const logger = getLogger("git-base");

export interface BaseInput {
  projectId: string;
  sharedRepoPath: string;
  defaultBranch: string;
  /** A base branch the brief names (or the session already recorded): it wins. */
  requestedBase?: string;
  accessToken?: string;
  githubOrg?: string;
  githubRepoName?: string;
  mode?: GitRuntimeMode;
}

export interface SessionBase {
  baseBranch: string;
  /** Ref in the shared checkout to start from; undefined when the branch does not exist. */
  ref?: string;
  fetched: boolean;
}

export function resolveRef(projectId: string, cwd: string, ref: string, mode?: GitRuntimeMode): string | undefined {
  const parsed = runGit({ projectId, cwd, args: ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], mode });
  return parsed.ok ? parsed.value.stdout.trim() || undefined : undefined;
}

/**
 * The ref a base branch name stands for. The integration branch is built in this repository, so the local ref is the
 * truth and a copy on origin may be old; every other branch is read from origin first.
 */
export function baseRefCandidates(baseBranch: string): string[] {
  return baseBranch === INTEGRATION_BRANCH ? [`refs/heads/${baseBranch}`] : [`origin/${baseBranch}`, baseBranch];
}

export function resolveSessionBase(input: BaseInput): SessionBase {
  const { projectId, sharedRepoPath, mode } = input;
  const git = (args: string[]) => runGit({ projectId, cwd: sharedRepoPath, args, mode });
  const named = input.requestedBase ?? input.defaultBranch;

  let fetched = false;
  if (named !== INTEGRATION_BRANCH && input.accessToken && input.githubOrg && input.githubRepoName) {
    const fetch = fetchRemoteBranch({
      projectId,
      cwd: sharedRepoPath,
      githubOrg: input.githubOrg,
      githubRepoName: input.githubRepoName,
      branch: named,
      accessToken: input.accessToken,
      mode
    });
    fetched = fetch.ok;
    if (!fetch.ok) {
      logger.warn("base fetch failed; using local refs", { projectId, baseBranch: named, errorDescription: fetch.errorDescription });
    }
  }
  const find = (branch: string) => baseRefCandidates(branch).find((ref) => resolveRef(projectId, sharedRepoPath, ref, mode));
  const ref = find(named);
  if (input.requestedBase) {
    return { baseBranch: named, ref, fetched };
  }

  const integration = find(INTEGRATION_BRANCH);
  const ahead =
    Boolean(ref && integration) &&
    git(["merge-base", "--is-ancestor", ref!, integration!]).ok &&
    !git(["diff", "--quiet", ref!, integration!]).ok;
  return ahead ? { baseBranch: INTEGRATION_BRANCH, ref: integration, fetched } : { baseBranch: named, ref, fetched };
}
