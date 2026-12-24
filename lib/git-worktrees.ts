import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";

import { baseRefCandidates, resolveRef, resolveSessionBase } from "@/lib/git-base";
import { isRescueBranch, resolveGitMode, runGit, SAFE_BRANCH_NAME } from "@/lib/git-runtime";
import type { GitRuntimeMode, RuntimeFailure } from "@/lib/git-runtime";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { makeProjectDirectory } from "@/lib/project-files";
import { ensureProjectUnixIdentity, runAsProjectUser, runAsProjectUserAsync } from "@/lib/project-user-runtime";
import { stripUntrusted } from "@/lib/untrusted-text";

const logger = getLogger("git-worktrees");

const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const INSTALL_TIMEOUT_MS = 10 * 60_000;

/** Where a project's checkouts live: the shared checkout (`repo`, the object store) and one worktree per session. */
export function projectCheckoutPaths(sourceCodeRoot: string, projectId: string): { sharedRepoPath: string; worktreesRoot: string } {
  const projectRoot = join(sourceCodeRoot, projectId);
  return { sharedRepoPath: join(projectRoot, "repo"), worktreesRoot: join(projectRoot, "worktrees") };
}

/** Worktrees are keyed by session id only. Ids are never reused, but nothing here relies on that: see `ensure`. */
export function sessionWorktreePath(sourceCodeRoot: string, projectId: string, sessionId: string): string {
  if (!SAFE_SESSION_ID.test(sessionId)) {
    throw new Error(`Unsafe session id for a worktree path: ${sessionId}`);
  }
  return join(projectCheckoutPaths(sourceCodeRoot, projectId).worktreesRoot, sessionId);
}

/** Where the project's integration branch is checked out; the directory exists once integration has run. */
export function integrationWorktreePath(sourceCodeRoot: string, projectId: string): string {
  // Not under `worktrees/`: that folder belongs to sessions and is reconciled against the session list at boot.
  return join(sourceCodeRoot, projectId, "integration");
}

/**
 * A second worktree that has rf/integration checked out while the integration worktree is detached for a trial merge, so
 * that git still refuses to check the branch out, or force it elsewhere, from another worktree. It holds no files.
 */
export function integrationHoldPath(sourceCodeRoot: string, projectId: string): string {
  return join(sourceCodeRoot, projectId, "integration-hold");
}

export function defaultSessionBranch(sessionId: string): string {
  return `rf/session-${sessionId}`;
}

export interface BriefBranches {
  branch?: string;
  base?: string;
}

/** Branch names a brief asks for ("create your branch `rf/x` from the local branch `rf/y`"). Unsafe names are ignored, as are lines marked as text from outside the app (lib/untrusted-text.ts). */
export function parseBriefBranches(brief: string): BriefBranches {
  const text = stripUntrusted(brief);
  const result: BriefBranches = {};
  const branch = /\b(?:create|use|work on)\b[^\n`]{0,40}\bbranch\b[^\n`]{0,20}`(rf\/[A-Za-z0-9._/-]+)`/i.exec(text) ?? /\bbranch\s+(rf\/[A-Za-z0-9._/-]+)\s+from\b/i.exec(text);
  if (branch && SAFE_BRANCH_NAME.test(branch[1])) {
    result.branch = branch[1];
  }
  const base = /\bfrom\s+(?:the\s+)?(?:local\s+)?branch\s+`?([A-Za-z0-9._/-]+)`?/i.exec(text);
  if (base && SAFE_BRANCH_NAME.test(base[1])) {
    result.base = base[1];
  }
  return result;
}

export interface WorktreeInput {
  projectId: string;
  sessionId: string;
  sourceCodeRoot: string;
  defaultBranch: string;
  /**
   * Branch to start from. Without one: the integration branch when it is ahead of the default branch, else the default
   * branch (lib/git-base.ts). A local-only branch works when it is not on origin.
   */
  baseBranch?: string;
  /** Session branch (default: rf/session-<id>). */
  branchName?: string;
  /** GitHub token of the session's user, for fetching. Without one nothing is fetched and the local refs are used. */
  accessToken?: string;
  githubOrg?: string;
  githubRepoName?: string;
  mode?: GitRuntimeMode;
  /** Skip `npm ci` (tests). */
  skipInstall?: boolean;
}

export type WorktreeResult =
  | {
      ok: true;
      path: string;
      branch: string;
      baseBranch: string;
      /** The commit the session's work starts after; only set when this call started the branch or moved it up. */
      baseCommit?: string;
      /** False when an existing worktree was reused. */
      created: boolean;
      fetched: boolean;
      dependencies: "installed" | "present" | "skipped" | "failed";
      /** How long `npm ci` took; only when this call ran it ("installed" or "failed"). */
      dependencyInstallMs?: number;
    }
  | RuntimeFailure;

function fail(description: string): RuntimeFailure {
  return { ok: false, error: "git_failure", errorDescription: description };
}

/** Symlink-free absolute path: git reports real paths, /tmp may be a link. */
function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function registeredWorktrees(projectId: string, sharedRepoPath: string, mode: GitRuntimeMode): string[] | RuntimeFailure {
  const listed = runGit({ projectId, cwd: sharedRepoPath, args: ["worktree", "list", "--porcelain"], mode });
  if (!listed.ok) {
    return listed;
  }
  return listed.value.stdout
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => canonical(line.slice("worktree ".length).trim()));
}

function refExists(projectId: string, cwd: string, ref: string, mode: GitRuntimeMode): boolean {
  return runGit({ projectId, cwd, args: ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], mode }).ok;
}

/** The newest rescue branch for a session (`rf/rescued-session-<id>-<stamp>`), if any. */
export function findRescueBranch(projectId: string, sharedRepoPath: string, sessionId: string, mode?: GitRuntimeMode): string | undefined {
  const listed = runGit({ projectId, cwd: sharedRepoPath, args: ["branch", "--list", `rf/rescued-session-${sessionId}-*`, "--format=%(refname:short)"], mode });
  if (!listed.ok) {
    return undefined;
  }
  return listed.value.stdout.split("\n").map((line) => line.trim()).filter(Boolean).sort().pop();
}

/**
 * Gives a session its own checkout: `git worktree add` on the session's branch, started from the freshly fetched base
 * branch. Idempotent: an existing worktree is reused (and fast-forwarded only if it is clean and strictly behind).
 * When the session's branch exists already (the worktree was removed after a push, or work was rescued) the worktree
 * is recreated from it. No branch is moved onto or started from a rescue branch: rescued work stays there, local, for a
 * person or the agent to look at. Never touches another session's worktree.
 */
export async function createSessionWorktree(input: WorktreeInput): Promise<WorktreeResult> {
  const mode = resolveGitMode(input.mode);
  let path: string;
  try {
    path = sessionWorktreePath(input.sourceCodeRoot, input.projectId, input.sessionId);
  } catch (error) {
    return fail(error instanceof Error ? error.message : "Unsafe session id.");
  }
  const branch = input.branchName ?? defaultSessionBranch(input.sessionId);
  const requestedBase = input.baseBranch;
  if (isRescueBranch(branch) || (requestedBase !== undefined && isRescueBranch(requestedBase)) || !SAFE_BRANCH_NAME.test(branch) || branch === input.defaultBranch || (requestedBase !== undefined && !SAFE_BRANCH_NAME.test(requestedBase))) {
    return fail(`Refusing to use branch "${branch}" (base "${requestedBase ?? input.defaultBranch}") for a session worktree.`);
  }
  const { sharedRepoPath, worktreesRoot } = projectCheckoutPaths(input.sourceCodeRoot, input.projectId);

  if (mode === "mock") {
    try {
      makeProjectDirectory(ensureProjectUnixIdentity(input.projectId), path);
    } catch (error) {
      return fail(error instanceof Error ? error.message : `Could not create ${path}.`);
    }
    return { ok: true, path, branch, baseBranch: requestedBase ?? input.defaultBranch, created: true, fetched: false, dependencies: "skipped" };
  }
  if (!existsSync(join(sharedRepoPath, ".git"))) {
    return fail("The project has no shared checkout yet, so a session worktree cannot be created.");
  }

  const git = (cwd: string, args: string[]) => runGit({ projectId: input.projectId, cwd, args, mode });
  const registered = registeredWorktrees(input.projectId, sharedRepoPath, mode);
  if (!Array.isArray(registered)) {
    return registered;
  }

  if (existsSync(path) && registered.includes(canonical(path))) {
    const checkedOut = git(path, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (checkedOut.ok && checkedOut.value.stdout.trim() !== branch) {
      // Same session id but another branch: ids are never reused, yet never hand an agent somebody else's work.
      return fail(`The worktree ${path} is on ${checkedOut.value.stdout.trim()}, not ${branch}.`);
    }
    // A worktree whose base was never recorded keeps the default branch, as it was created.
    const baseBranch = requestedBase ?? input.defaultBranch;
    const baseRef = baseRefCandidates(baseBranch).find((ref) => resolveRef(input.projectId, path, ref, mode));
    const moved = Boolean(baseRef) && fastForwardIfBehind(input.projectId, path, baseRef!, mode);
    return {
      ok: true,
      path,
      branch,
      baseBranch,
      baseCommit: moved ? resolveRef(input.projectId, path, "HEAD", mode) : undefined,
      created: false,
      fetched: false,
      ...(await installDependencies(input, path))
    };
  }
  if (existsSync(path) && readdirSync(path).length > 0) {
    return fail(`${path} exists but is not a registered worktree of this project; it was left untouched.`);
  }

  // Created by the project user, so it owns everything below it (no recursive chown over other sessions' node_modules).
  const made = runAsProjectUser({ projectId: input.projectId, command: "mkdir", args: ["-p", worktreesRoot], cwd: sharedRepoPath });
  if (made.status !== 0) {
    return fail(made.stderr.trim() || `Could not create ${worktreesRoot}.`);
  }
  git(sharedRepoPath, ["worktree", "prune"]);

  const chosen = resolveSessionBase({
    projectId: input.projectId,
    sharedRepoPath,
    defaultBranch: input.defaultBranch,
    requestedBase,
    accessToken: input.accessToken,
    githubOrg: input.githubOrg,
    githubRepoName: input.githubRepoName,
    mode
  });
  const { baseBranch, fetched, ref: base } = chosen;
  let add: ReturnType<typeof git>;
  let baseCommit: string | undefined;
  const rescued = findRescueBranch(input.projectId, sharedRepoPath, input.sessionId, mode);
  if (refExists(input.projectId, sharedRepoPath, `refs/heads/${branch}`, mode)) {
    add = git(sharedRepoPath, ["worktree", "add", path, branch]);
  } else {
    const remoteBranch = refExists(input.projectId, sharedRepoPath, `refs/remotes/origin/${branch}`, mode) ? `origin/${branch}` : undefined;
    const start = remoteBranch ?? base;
    if (!start) {
      return fail(`Neither origin/${baseBranch} nor ${baseBranch} exists in the shared checkout.`);
    }
    // A branch recreated from a pushed copy already has its own commits: its base stays what was recorded.
    if (start === base) {
      baseCommit = resolveRef(input.projectId, sharedRepoPath, start, mode);
    }
    add = git(sharedRepoPath, ["worktree", "add", "-b", branch, path, start]);
  }
  if (!add.ok) {
    return add;
  }
  if (rescued) {
    logger.warn("rescued work was not restored into the session worktree", { projectId: input.projectId, sessionId: input.sessionId, rescueBranch: rescued });
  }
  const install = await installDependencies(input, path);
  logger.info("session worktree created", { projectId: input.projectId, sessionId: input.sessionId, branch, baseBranch, path, fetched, ...install });
  return { ok: true, path, branch, baseBranch, baseCommit, created: true, fetched, ...install };
}

/** Fast-forwards a clean worktree that is strictly behind `ref`. Anything else (dirty, ahead, diverged) is left alone. */
function fastForwardIfBehind(projectId: string, worktreePath: string, ref: string, mode: GitRuntimeMode): boolean {
  const status = runGit({ projectId, cwd: worktreePath, args: ["status", "--porcelain"], mode });
  if (!status.ok || status.value.stdout.trim()) {
    return false;
  }
  const ahead = runGit({ projectId, cwd: worktreePath, args: ["rev-list", "--count", `${ref}..HEAD`], mode });
  if (!ahead.ok || Number(ahead.value.stdout.trim()) !== 0) {
    return false;
  }
  return runGit({ projectId, cwd: worktreePath, args: ["merge", "--ff-only", ref], mode }).ok;
}

/** `npm ci --prefer-offline` as the project user: the npm cache in its home is shared by every worktree. */
async function installDependencies(input: WorktreeInput, path: string): Promise<{ dependencies: "installed" | "present" | "skipped" | "failed"; dependencyInstallMs?: number }> {
  if (input.skipInstall || !existsSync(join(path, "package-lock.json"))) {
    return { dependencies: "skipped" };
  }
  if (existsSync(join(path, "node_modules"))) {
    return { dependencies: "present" };
  }
  const context = { projectId: input.projectId, sessionId: input.sessionId };
  const started = Date.now();
  const failed = (details: Record<string, unknown>) => {
    const dependencyInstallMs = Date.now() - started;
    logger.warn("npm ci failed in a session worktree", { ...context, dependencyInstallMs, ...details });
    return { dependencies: "failed" as const, dependencyInstallMs };
  };
  try {
    const result = await runAsProjectUserAsync({
      projectId: input.projectId,
      command: "npm",
      args: ["ci", "--prefer-offline", "--no-audit", "--no-fund"],
      cwd: path,
      timeoutMs: INSTALL_TIMEOUT_MS
    });
    if (result.status !== 0) {
      return failed({ status: result.status, timedOut: result.timedOut });
    }
    const dependencyInstallMs = Date.now() - started;
    logger.info("npm ci finished in a session worktree", { ...context, dependencyInstallMs });
    return { dependencies: "installed", dependencyInstallMs };
  } catch (error) {
    return failed({ error: serializeError(error) });
  }
}

export type RemoveWorktreeResult =
  | { ok: true; removed: boolean; rescueBranch?: string }
  | RuntimeFailure;

/**
 * Removes a session's worktree and keeps its branch. Uncommitted changes (including untracked files) are committed to
 * `rf/rescued-session-<id>-<stamp>` first; if that fails the worktree is left in place.
 */
export function removeSessionWorktree(input: {
  projectId: string;
  sessionId: string;
  sourceCodeRoot: string;
  mode?: GitRuntimeMode;
}): RemoveWorktreeResult {
  const mode = resolveGitMode(input.mode);
  let path: string;
  try {
    path = sessionWorktreePath(input.sourceCodeRoot, input.projectId, input.sessionId);
  } catch (error) {
    return fail(error instanceof Error ? error.message : "Unsafe session id.");
  }
  if (mode === "mock") {
    return { ok: true, removed: false };
  }
  const { sharedRepoPath } = projectCheckoutPaths(input.sourceCodeRoot, input.projectId);
  const git = (cwd: string, args: string[]) => runGit({ projectId: input.projectId, cwd, args, mode });
  if (!existsSync(join(sharedRepoPath, ".git"))) {
    return { ok: true, removed: false };
  }
  const registered = registeredWorktrees(input.projectId, sharedRepoPath, mode);
  if (!Array.isArray(registered)) {
    return registered;
  }
  if (!existsSync(path) || !registered.includes(canonical(path))) {
    git(sharedRepoPath, ["worktree", "prune"]);
    return { ok: true, removed: false };
  }

  let rescueBranch: string | undefined;
  // Named on the command line: config in the checkout can hide untracked files or submodule changes, which would then be lost.
  const changes = ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"];
  const status = git(path, changes);
  if (!status.ok) {
    return status;
  }
  if (status.value.stdout.trim()) {
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*/, "");
    rescueBranch = `rf/rescued-session-${input.sessionId}-${stamp}`;
    for (const args of [
      ["checkout", "-q", "-b", rescueBranch],
      ["add", "-A"],
      ["commit", "-q", "--no-verify", "-m", `rf: uncommitted changes of ${input.sessionId} saved before its worktree was removed`]
    ]) {
      const step = git(path, args);
      if (!step.ok) {
        logger.error("could not rescue uncommitted changes; the worktree was kept", { projectId: input.projectId, sessionId: input.sessionId, errorDescription: step.errorDescription });
        return step;
      }
    }
    const after = git(path, changes);
    if (!after.ok || after.value.stdout.trim()) {
      return fail(`Uncommitted changes remain in ${path} after the rescue commit; the worktree was kept.`);
    }
  }

  const removed = git(sharedRepoPath, ["worktree", "remove", "--force", path]);
  if (!removed.ok) {
    return removed;
  }
  git(sharedRepoPath, ["worktree", "prune"]);
  logger.info("session worktree removed", { projectId: input.projectId, sessionId: input.sessionId, rescueBranch });
  return { ok: true, removed: true, rescueBranch };
}

/** Worktree directories of a project that have a matching name on disk (for the boot reconcile). */
export function listWorktreeSessionIds(sourceCodeRoot: string, projectId: string): string[] {
  const { worktreesRoot } = projectCheckoutPaths(sourceCodeRoot, projectId);
  if (!existsSync(worktreesRoot)) {
    return [];
  }
  // A link that points nowhere is not a worktree, and must not stop the others from being looked at.
  return readdirSync(worktreesRoot).filter((name) => SAFE_SESSION_ID.test(name) && Boolean(statSync(join(worktreesRoot, name), { throwIfNoEntry: false })?.isDirectory()));
}

export function isInsideWorktreesRoot(sourceCodeRoot: string, projectId: string, candidate: string): boolean {
  const root = resolve(projectCheckoutPaths(sourceCodeRoot, projectId).worktreesRoot) + sep;
  return resolve(candidate).startsWith(root);
}

/**
 * At boot: removes worktrees whose session no longer exists (rescuing uncommitted work first). Sessions are matched by
 * id only; a worktree of an existing session is never touched, whatever its state.
 */
export function reconcileProjectWorktrees(input: {
  projectId: string;
  sourceCodeRoot: string;
  existingSessionIds: ReadonlySet<string>;
  mode?: GitRuntimeMode;
  /** Asked right before each removal; a folder it refuses is kept. */
  mayRemove?: (path: string) => boolean;
}): { removed: string[]; kept: string[]; failed: string[] } {
  const outcome = { removed: [] as string[], kept: [] as string[], failed: [] as string[] };
  for (const sessionId of listWorktreeSessionIds(input.sourceCodeRoot, input.projectId)) {
    if (input.existingSessionIds.has(sessionId)) {
      outcome.kept.push(sessionId);
      continue;
    }
    if (input.mayRemove && !input.mayRemove(sessionWorktreePath(input.sourceCodeRoot, input.projectId, sessionId))) {
      outcome.kept.push(sessionId);
      continue;
    }
    const result = removeSessionWorktree({ projectId: input.projectId, sessionId, sourceCodeRoot: input.sourceCodeRoot, mode: input.mode });
    (!result.ok ? outcome.failed : result.removed ? outcome.removed : outcome.kept).push(sessionId);
  }
  const { sharedRepoPath } = projectCheckoutPaths(input.sourceCodeRoot, input.projectId);
  if (existsSync(join(sharedRepoPath, ".git"))) {
    runGit({ projectId: input.projectId, cwd: sharedRepoPath, args: ["worktree", "prune"], mode: input.mode });
  }
  return outcome;
}

/** By lstat, so a link is never taken for the folder it names. */
function isRealDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * For a deleted project: removes its session worktrees (uncommitted work is rescued to a local branch first) and its
 * integration worktree. The shared checkout stays, so the branches do. Only `git worktree remove`, run as the project's
 * user, deletes anything. A folder that is not a real directory, or not git's own worktree of the shared checkout at
 * that path, is kept and logged, as is a session worktree holding work a rescue commit would not save (`unsaved`). A
 * worktree is removed even while its agent still runs.
 *
 * Not closed: the project's user can swap a folder for a link, or change its `.git`, between these checks and git's
 * run. Git then acts with that user's rights only (threat model, known gaps).
 */
export function removeProjectWorktrees(input: { projectId: string; sourceCodeRoot: string; mode?: GitRuntimeMode }): void {
  const { projectId, sourceCodeRoot } = input;
  const mode = resolveGitMode(input.mode);
  const projectRoot = join(sourceCodeRoot, projectId);
  const { sharedRepoPath, worktreesRoot } = projectCheckoutPaths(sourceCodeRoot, projectId);
  const integration = integrationWorktreePath(sourceCodeRoot, projectId);
  const hold = integrationHoldPath(sourceCodeRoot, projectId);
  const present = (path: string) => Boolean(lstatSync(path, { throwIfNoEntry: false }));
  if (mode === "mock" || ![worktreesRoot, integration, hold].some(present)) {
    return;
  }
  const keep = (path: string, reason: string) => {
    logger.warn("a deleted project's folder was kept", { projectId, path, reason });
    return false;
  };
  if (![projectRoot, sharedRepoPath, join(sharedRepoPath, ".git")].every(isRealDirectory)) {
    keep(projectRoot, "the project folder or its shared checkout is not a real directory");
    return;
  }
  const git = (cwd: string, args: string[]) => runGit({ projectId, cwd, args, mode });
  /**
   * The git directory of `path`, when git run there works on the files there, with the directory the shared checkout
   * keeps for that very path. A rewritten `.git` or `commondir` could otherwise put the rescue commit on the shared
   * checkout's or another worktree's branch, or in another repository.
   */
  const ownGitDir = (path: string): string | undefined => {
    const found = git(path, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"]);
    if (!found.ok) {
      return undefined;
    }
    const [top, gitDir, common] = found.value.stdout.split("\n");
    try {
      const shared = realpathSync(join(sharedRepoPath, ".git"));
      if (
        canonical(top) !== canonical(path) ||
        realpathSync(common) !== shared ||
        dirname(realpathSync(gitDir)) !== join(shared, "worktrees") ||
        !lstatSync(join(path, ".git")).isFile() ||
        !lstatSync(join(gitDir, "gitdir")).isFile() ||
        readdirSync(gitDir, { withFileTypes: true }).some((entry) => entry.isSymbolicLink())
      ) {
        return undefined;
      }
      // The path that directory was made for, read by git as the project user.
      const stored = git(sharedRepoPath, ["hash-object", "-w", "--no-filters", "--", join(gitDir, "gitdir")]);
      const pointer = stored.ok ? git(sharedRepoPath, ["cat-file", "blob", stored.value.stdout.trim()]) : stored;
      return pointer.ok && canonical(resolve(gitDir, pointer.value.stdout.trim())) === canonical(join(path, ".git")) ? gitDir : undefined;
    } catch {
      return undefined;
    }
  };
  /** What a session's worktree holds that neither a branch nor a rescue commit would keep. Unreadable counts as held. */
  const unsaved = (path: string, gitDir: string): string | undefined => {
    // Lower-case tags are `assume-unchanged`, `S` is `skip-worktree`: git does not report edits of those files.
    const tracked = git(path, ["ls-files", "-v", "-s", "-z"]);
    const untracked = git(path, ["ls-files", "--others", "--exclude-standard", "-z"]);
    const onBranch = git(path, ["for-each-ref", "--contains", "HEAD", "--count=1", "refs/heads"]);
    if (!tracked.ok || !untracked.ok || !onBranch.ok) {
      return "its content could not be read";
    }
    const entries = tracked.value.stdout.split("\0").filter(Boolean);
    if (entries.some((entry) => /^[a-zS] /.test(entry))) {
      return "it has files whose edits git is told not to report";
    }
    // Git lists a repository inside the worktree as one directory, and a commit records only a link to it.
    const nested =
      present(join(gitDir, "modules")) ||
      untracked.value.stdout.split("\0").some((entry) => entry.endsWith("/")) ||
      entries.some((entry) => /^\S 160000 /.test(entry) && present(join(path, entry.slice(entry.indexOf("\t") + 1), ".git")));
    if (nested) {
      return "it has a submodule or another repository inside, whose commits would be lost";
    }
    return onBranch.value.stdout.trim() ? undefined : "its HEAD is on no branch";
  };
  const mayRemove = (parents: string[], isSession: boolean) => (path: string) => {
    if (![projectRoot, ...parents, path].every(isRealDirectory)) {
      return keep(path, "it or a folder above it is not a real directory");
    }
    const registered = registeredWorktrees(projectId, sharedRepoPath, mode);
    const gitDir = Array.isArray(registered) && registered.includes(canonical(path)) ? ownGitDir(path) : undefined;
    if (!gitDir) {
      return keep(path, "git does not know it as a worktree of the shared checkout at that path");
    }
    const reason = isSession ? unsaved(path, gitDir) : undefined;
    return reason ? keep(path, reason) : true;
  };

  const sessions = reconcileProjectWorktrees({ projectId, sourceCodeRoot, existingSessionIds: new Set(), mode, mayRemove: mayRemove([worktreesRoot], true) });
  if (sessions.failed.length) {
    logger.warn("some session worktrees of a deleted project could not be removed", { projectId, sessionIds: sessions.failed });
  }
  for (const path of [integration, hold]) {
    if (present(path) && mayRemove([], false)(path)) {
      const removed = git(sharedRepoPath, ["worktree", "remove", "--force", path]);
      if (!removed.ok) {
        keep(path, removed.errorDescription);
      }
    }
  }
  logger.info("worktrees of a deleted project cleaned up", { projectId, removed: sessions.removed, kept: sessions.kept });
}
