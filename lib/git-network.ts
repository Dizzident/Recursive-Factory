/**
 * All git traffic that carries a GitHub key (docs/decisions/0010). It runs only as the git user
 * (runAsGitNetworkUser), in a private bare mirror per project and repository, with the key in that process's
 * environment. The git user never gets a path into a checkout: code moves between a mirror and a checkout as a git
 * bundle that holds no key, written through a file the app opened, so each side reads only with its own permissions.
 * Called by lib/git-runtime.ts, which owns the checkout-side hardening.
 */
import { chmodSync, chownSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { listDerivedRecords, saveDerivedRecord } from "@/lib/git-derived-records";
import {
  defaultBranchHasHeld,
  derivedCommits,
  deriveReviewCommit,
  findProtectedChanges,
  holdsMissingDerivedCommit,
  ProtectedPathsError,
  recordDerivedCommit,
  restoreDerivedRefs
} from "@/lib/git-protected-paths";
import type { MirrorGit } from "@/lib/git-protected-paths";
import type { RuntimeFailure, RuntimeResult } from "@/lib/git-runtime";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { ensureProjectUnixIdentity, resolveGitNetworkIdentity, runAsGitNetworkUser } from "@/lib/project-user-runtime";
import { resolveGitMirrorRoot } from "@/lib/runtime-paths";
import type { HeldFiles } from "@/lib/types";

const logger = getLogger("git-network");

const SAFE_BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]{1,200}(?<![./])$/;
const SAFE_OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const SAFE_REPOSITORY = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const SAFE_SUBMODULE_PATH = /^(?![-/])(?!.*(^|\/)\.{1,2}(\/|$))(?!.*(^|\/)\.git(\/|$))(?!.*\/\/)[A-Za-z0-9._/-]{1,200}(?<!\/)$/i;
/** First-parent steps from the default branch towards the source that a move looks at, oldest first. */
const MAX_MOVE_CHAIN = 500;
const OBJECT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const MAX_HAVES = 200;
const MAX_SUBMODULE_DEPTH = 10;
/** git's own refusal of a push that is not a fast-forward; a server's refusal says "[remote rejected]". */
const NOT_FAST_FORWARD = /! \[rejected\][^\n]*\((?:fetch first|non-fast-forward)\)/;

export interface GitHubRepository {
  owner: string;
  name: string;
}

export interface GitProcessResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export interface GitNetworkContext {
  projectId: string;
  accessToken: string;
  /** `-c` settings every git process gets, on both sides. */
  hardeningArgs: readonly string[];
  /** Hardened git in a checkout, as the project user. Never given the key. */
  checkout: (cwd: string, args: string[], options?: { input?: string; stdoutFd?: number }) => GitProcessResult;
  /** `mkdir -p` in a checkout, as the project user. */
  makeDirectory: (cwd: string, path: string) => GitProcessResult;
  /** Why a checkout's config forbids using GitHub credentials for it, if it does. */
  unsafeConfig: (cwd: string) => string | undefined;
}

type Outcome<T> = RuntimeResult<T> | RuntimeFailure;

/** What a push did. `held` lists files left out of it; `pushed` is false when nothing else was left to review. */
export interface PushReport {
  pushed: boolean;
  held?: HeldFiles;
}

export function githubRemoteUrl(repository: GitHubRepository): string {
  return `https://github.com/${repository.owner}/${repository.name}.git`;
}

let remoteUrlForTests: ((repository: GitHubRepository) => string) | undefined;

/** Tests talk to local repositories instead of GitHub. Ignored outside the test runtime. */
export function setGitRemoteUrlForTests(resolver: ((repository: GitHubRepository) => string) | undefined): void {
  remoteUrlForTests = process.env.NODE_ENV === "test" || process.env.VITEST ? resolver : undefined;
}

function remoteUrl(repository: GitHubRepository): string {
  return remoteUrlForTests?.(repository) ?? githubRemoteUrl(repository);
}

/** A submodule address from a committed .gitmodules: github.com owner/repository only, relative ones included. */
export function parseSubmoduleUrl(url: string, containing: GitHubRepository): GitHubRepository | undefined {
  let absolute = url;
  if (url.startsWith("./") || url.startsWith("../")) {
    absolute = new URL(url, `${githubRemoteUrl(containing)}/`).href;
  }
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(absolute);
  if (!match || !SAFE_OWNER.test(match[1]) || !SAFE_REPOSITORY.test(match[2])) {
    return undefined;
  }
  return { owner: match[1], name: match[2] };
}

function encodedKey(accessToken: string): string {
  return Buffer.from(`x-access-token:${accessToken}`).toString("base64");
}

function sanitizeText(input: string, accessToken: string): string {
  return accessToken ? input.replaceAll(accessToken, "[REDACTED]").replaceAll(encodedKey(accessToken), "[REDACTED]") : input;
}

class GitStepError extends Error {}

/** The refusal of a push whose caller named a commit the branch is no longer at. */
export const PUSH_BRANCH_MOVED = "Nothing was pushed: the branch is not at the commit that was to be sent.";

/**
 * The mirror layout, shared by the operations and removeGitMirrors so the two cannot drift:
 * <mirror root>/mirrors/<project folder>/<owner__name.git>.
 */
function projectMirrorFolder(projectId: string): string {
  return projectId.toLowerCase().replace(/[^a-z0-9_-]/g, "-");
}

function repositoryMirrorFolder(repository: GitHubRepository): string {
  return `${repository.owner}__${repository.name}.git`.toLowerCase();
}

function ensureDirectory(path: string, mode: number, owner?: { uid: number; gid: number }): void {
  mkdirSync(path, { recursive: true, mode });
  if (owner) {
    chownSync(path, owner.uid, owner.gid);
  }
  chmodSync(path, mode);
}

/** One operation's view of the git user: its identity, the mirror root and the commands it can run. */
function session(context: GitNetworkContext) {
  const identity = resolveGitNetworkIdentity();
  const root = resolveGitMirrorRoot();
  const owner = identity.separate ? { uid: identity.uid, gid: identity.gid } : undefined;
  const home = join(root, "home");
  ensureDirectory(root, 0o711);
  ensureDirectory(home, 0o700, owner);

  const check = (result: GitProcessResult): string => {
    if (result.error || result.status !== 0) {
      const details = result.stderr.trim() || result.stdout.trim() || result.error?.message || "git command failed.";
      throw new GitStepError(sanitizeText(details, context.accessToken));
    }
    return result.stdout;
  };

  /** git as the git user in a mirror. `remote` commands, and only those, are given the key. */
  const mirrorRun = (cwd: string, args: string[], options: { remote?: boolean; input?: string; stdoutFd?: number } = {}) =>
    runAsGitNetworkUser({
      args: [...context.hardeningArgs, ...args],
      cwd,
      home,
      authHeader: options.remote ? `AUTHORIZATION: basic ${encodedKey(context.accessToken)}` : undefined,
      input: options.input,
      stdoutFd: options.stdoutFd
    });
  const mirror = (cwd: string, args: string[], options?: Parameters<typeof mirrorRun>[2]) => check(mirrorRun(cwd, args, options));
  const checkout = (cwd: string, args: string[], options?: Parameters<GitNetworkContext["checkout"]>[2]) => check(context.checkout(cwd, args, options));

  const assertSafeConfig = (cwd: string) => {
    const reason = context.unsafeConfig(cwd);
    if (reason) {
      throw new GitStepError(reason);
    }
  };

  const openMirror = (repository: GitHubRepository): string => {
    if (!SAFE_OWNER.test(repository.owner) || !SAFE_REPOSITORY.test(repository.name)) {
      throw new GitStepError(`Refusing to use repository "${repository.owner}/${repository.name}".`);
    }
    const projectDirectory = join(root, "mirrors", projectMirrorFolder(context.projectId));
    ensureDirectory(join(root, "mirrors"), 0o711);
    ensureDirectory(projectDirectory, 0o711);
    const path = join(projectDirectory, repositoryMirrorFolder(repository));
    ensureDirectory(path, 0o700, owner);
    if (!existsSync(join(path, "HEAD"))) {
      mirror(path, ["init", "--bare", "-q"]);
    }
    return path;
  };

  /**
   * A file only `readerGid` (and the app) can read, filled through an open descriptor by the other side.
   * Removed before this returns.
   */
  const withExchangeFile = <T>(readerGid: number, transfer: (path: string, fd: number) => T): T => {
    const exchange = join(root, "exchange");
    ensureDirectory(exchange, 0o711);
    const directory = mkdtempSync(join(exchange, "op-"));
    try {
      const path = join(directory, "transfer.bundle");
      const fd = openSync(path, "wx", 0o640);
      try {
        if (identity.separate) {
          chownSync(path, 0, readerGid);
          chownSync(directory, 0, readerGid);
        }
        chmodSync(path, 0o640);
        chmodSync(directory, 0o750);
        return transfer(path, fd);
      } finally {
        closeSync(fd);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };

  /**
   * Copies refs a mirror holds into a checkout. Only called after a fetch from GitHub with the current user's key
   * succeeded in the same operation, and only for the refs that fetch wrote.
   */
  const exportToCheckout = (mirrorPath: string, checkoutPath: string, patterns: string[], checkoutRef: (mirrorRef: string) => string) => {
    const refs = mirror(mirrorPath, ["for-each-ref", "--format=%(objectname) %(refname)", ...patterns])
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" ") as [string, string]);
    if (!refs.length) {
      return;
    }
    const held = checkout(checkoutPath, ["for-each-ref", "--format=%(objectname)", "refs/heads", "refs/remotes"]).split("\n");
    const candidates = [...new Set(held.filter((id) => OBJECT_ID.test(id)))].slice(0, MAX_HAVES);
    const haves = candidates.length
      ? mirror(mirrorPath, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], { input: `${candidates.join("\n")}\n` })
          .split("\n")
          .filter((line) => line.endsWith(" commit"))
          .map((line) => line.split(" ")[0])
      : [];
    const range = [...refs.map(([, ref]) => ref), ...(haves.length ? ["--not", ...haves] : [])];
    if (Number(mirror(mirrorPath, ["rev-list", "--count", ...range]).trim()) > 0) {
      withExchangeFile(ensureProjectUnixIdentity(context.projectId).gid, (path, fd) => {
        mirror(mirrorPath, ["bundle", "create", "-", ...range], { stdoutFd: fd });
        checkout(checkoutPath, ["bundle", "unbundle", path]);
      });
    }
    for (const [id, ref] of refs) {
      checkout(checkoutPath, ["update-ref", checkoutRef(ref), id]);
    }
  };

  const fetchBranch = (repository: GitHubRepository, branch: string): string => {
    if (!SAFE_BRANCH.test(branch)) {
      throw new GitStepError(`Refusing to fetch branch "${branch}".`);
    }
    const path = openMirror(repository);
    mirror(path, ["fetch", "--no-tags", remoteUrl(repository), `+refs/heads/${branch}:refs/heads/${branch}`], { remote: true });
    return path;
  };

  const fetchEverything = (repository: GitHubRepository): string => {
    const path = openMirror(repository);
    mirror(path, ["fetch", "--prune", "--no-tags", remoteUrl(repository), "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"], { remote: true });
    return path;
  };

  const revision = (result: GitProcessResult): string | undefined => {
    const id = result.stdout.trim();
    return !result.error && result.status === 0 && OBJECT_ID.test(id) ? id : undefined;
  };

  /** git in a mirror for the protected-files checks: no key, no remote, no replacement refs. */
  const offline = (mirrorPath: string): MirrorGit => (args, options) =>
    mirrorRun(mirrorPath, ["-c", "core.useReplaceRefs=false", ...args], { input: options?.input });

  /** The commit GitHub's branch is at, fetched into the mirror; undefined when GitHub has no such branch. */
  const remoteTipOf = (repository: GitHubRepository, mirrorPath: string, branch: string): string | undefined => {
    const ref = `refs/heads/${branch}`;
    const id = mirror(mirrorPath, ["ls-remote", remoteUrl(repository), ref], { remote: true })
      .split("\n")
      .map((line) => line.split("\t"))
      .find(([, name]) => name === ref)?.[0];
    if (id && mirrorRun(mirrorPath, ["cat-file", "-e", `${id}^{commit}`]).status !== 0) {
      mirror(mirrorPath, ["fetch", "--no-tags", remoteUrl(repository), ref], { remote: true });
    }
    return id;
  };

  /**
   * Sends one branch of a checkout to the same branch on GitHub, never forced. With `reviewBranches` this is a review
   * push: the target must be one of them, and changes to protected files are left out (lib/git-protected-paths.ts).
   * Without, it is the parent's default-branch push, which is refused whole when it would change one.
   */
  const pushBranch = (
    repository: GitHubRepository,
    checkoutPath: string,
    branch: string,
    defaultBranch: string,
    reviewBranches?: readonly string[],
    expectedCommit?: string
  ): PushReport => {
    assertSafeConfig(checkoutPath);
    if (!SAFE_BRANCH.test(branch) || !SAFE_BRANCH.test(defaultBranch)) {
      throw new GitStepError(`Refusing to push branch "${branch}".`);
    }
    // The only place a pushed refspec is made.
    const refspec = (source: string): string => {
      if (reviewBranches) {
        assertReviewTarget(branch, defaultBranch, reviewBranches);
      } else if (branch !== defaultBranch) {
        throw new GitStepError(`Refusing to push branch "${branch}".`);
      }
      return `${source}:refs/heads/${branch}`;
    };
    if (reviewBranches) {
      assertReviewTarget(branch, defaultBranch, reviewBranches);
    }
    let mirrorPath: string;
    let hasDefault = true;
    try {
      mirrorPath = fetchBranch(repository, defaultBranch);
    } catch (error) {
      // An empty repository has no default branch yet: the parent's first push creates it.
      if (branch !== defaultBranch || !(error instanceof GitStepError) || !error.message.includes("couldn't find remote ref")) {
        throw error;
      }
      mirrorPath = openMirror(repository);
      hasDefault = false;
    }
    if (mirrorRun(mirrorPath, ["check-ref-format", `refs/heads/${branch}`]).status !== 0) {
      throw new GitStepError(`Refusing to push branch "${branch}".`);
    }
    const id = revision(context.checkout(checkoutPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]));
    if (!id) {
      throw new GitStepError(expectedCommit === undefined ? `The checkout has no branch "${branch}".` : PUSH_BRANCH_MOVED);
    }
    const defaultTip = hasDefault ? revision(mirrorRun(mirrorPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${defaultBranch}^{commit}`])) : undefined;
    const tips = [
      defaultTip,
      revision(context.checkout(checkoutPath, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${defaultBranch}^{commit}`]))
    ];
    const shared = [...new Set(tips.filter((tip): tip is string => Boolean(tip)))].filter(
      (tip) =>
        context.checkout(checkoutPath, ["cat-file", "-e", `${tip}^{commit}`]).status === 0 &&
        mirrorRun(mirrorPath, ["cat-file", "-e", `${tip}^{commit}`]).status === 0
    );
    const range = [`refs/heads/${branch}`, ...(shared.length ? ["--not", ...shared] : [])];
    // Kept apart from refs/heads: what a checkout sent is never served back as GitHub's code.
    const staged = `refs/rf-push/${branch}`;
    if (Number(checkout(checkoutPath, ["rev-list", "--count", ...range]).trim()) === 0) {
      mirror(mirrorPath, ["update-ref", staged, id]);
    } else {
      withExchangeFile(identity.gid, (path, fd) => {
        checkout(checkoutPath, ["bundle", "create", "-", ...range], { stdoutFd: fd });
        // The bundle is untrusted input to the user that holds the key.
        mirror(mirrorPath, ["bundle", "verify", "-q", path]);
        mirror(mirrorPath, ["-c", "transfer.fsckObjects=1", "fetch", "--no-tags", path, `+refs/heads/${branch}:${staged}`]);
      });
    }
    const sent = mirror(mirrorPath, ["rev-parse", "--verify", `${staged}^{commit}`]).trim();
    // Compared in the mirror, which the project's user cannot write: nothing is sent unless the staged commit is the
    // expected one. A filtered push then sends a commit derived from it (below).
    if (expectedCommit !== undefined && sent !== expectedCommit) {
      throw new GitStepError(PUSH_BRANCH_MOVED);
    }
    const send = (source: string) => mirror(mirrorPath, ["push", "--no-verify", "--no-follow-tags", remoteUrl(repository), refspec(source)], { remote: true });

    const git = offline(mirrorPath);
    const changed = findProtectedChanges(git, sent, defaultTip);
    let remoteTip: string | undefined;
    let filtered = changed.length > 0;
    if (!reviewBranches) {
      if (filtered) {
        throw new GitStepError("Refusing to push the default branch: it would change files under .github or CODEOWNERS, which a person must apply.");
      }
    } else {
      // Loaded here, not passed in, so no caller can leave them out.
      const records = listDerivedRecords(context.projectId, repository);
      if (filtered || records.length || derivedCommits(git).length) {
        remoteTip = remoteTipOf(repository, mirrorPath, branch);
      }
      // After the fetch: a mirror made since the last push may only now hold the recorded commit.
      restoreDerivedRefs(git, records);
      // A rewritten branch that dropped a filtered push's commit would otherwise be rejected as not fast-forward.
      filtered = filtered || (remoteTip !== undefined && holdsMissingDerivedCommit(git, remoteTip, sent));
    }
    if (!filtered) {
      try {
        send(staged);
      } catch (error) {
        if (reviewBranches && error instanceof GitStepError && NOT_FAST_FORWARD.test(error.message)) {
          throw new GitStepError("Nothing was pushed: GitHub's review branch holds commits this branch does not contain.");
        }
        throw error;
      }
      checkout(checkoutPath, ["update-ref", `refs/remotes/origin/${branch}`, sent]);
      return { pushed: true };
    }

    let derived: ReturnType<typeof deriveReviewCommit>;
    try {
      // A review push always fetched the default branch: only the parent's push can find none.
      derived = deriveReviewCommit(git, { tip: sent, defaultTip: defaultTip!, defaultBranch, remoteTip, changed });
    } catch (error) {
      if (error instanceof ProtectedPathsError && error.reason === "diverged") {
        // So that the session can merge it: the refusal tells it to.
        exportToCheckout(mirrorPath, checkoutPath, [`refs/heads/${defaultBranch}`], () => `refs/remotes/origin/${defaultBranch}`);
      }
      throw error;
    }
    const held = derived.held && { ...derived.held, branch };
    if (!derived.commit) {
      return { pushed: false, held };
    }
    assertReviewTarget(branch, defaultBranch, reviewBranches!);
    const ref = `refs/rf-filtered/${branch}`;
    mirror(mirrorPath, ["update-ref", ref, derived.commit]);
    send(ref);
    saveDerivedRecord(context.projectId, repository, { derived: derived.commit, source: sent, branch });
    recordDerivedCommit(git, derived.commit, sent);
    // The checkout does not have the derived commit, so its origin/<branch> is left as it was.
    return { pushed: true, held };
  };

  /** A repository at `path` inside `parent`, with its git directory under the parent's `modules/`. */
  const initSubmoduleRepository = (parent: string, path: string, repository: GitHubRepository): { directory: string; created: boolean } => {
    const directory = join(parent, path);
    const created = !existsSync(join(directory, ".git"));
    if (created) {
      // Its working tree is checked out with force below, so nothing may already be there.
      if (existsSync(directory) && readdirSync(directory).length > 0) {
        throw new GitStepError(`"${path}" already exists and is not a git repository.`);
      }
      const gitDirectory = checkout(parent, ["rev-parse", "--git-path", `modules/${path}`]).trim();
      check(context.makeDirectory(parent, dirname(gitDirectory)));
      checkout(parent, ["init", "-q", "--separate-git-dir", gitDirectory, path]);
      assertSafeConfig(directory);
      const exists = context.checkout(directory, ["remote", "get-url", "origin"]).status === 0;
      checkout(directory, ["remote", exists ? "set-url" : "add", "origin", githubRemoteUrl(repository)]);
    } else {
      assertSafeConfig(directory);
    }
    return { directory, created };
  };

  const has = (cwd: string, id: string) => context.checkout(cwd, ["cat-file", "-e", `${id}^{commit}`]).status === 0;

  /** What `submodule update --init --recursive` did, without giving a checkout the key. */
  const updateNested = (directory: string, repository: GitHubRepository, depth: number): void => {
    if (context.checkout(directory, ["cat-file", "-e", "HEAD:.gitmodules"]).status !== 0) {
      return;
    }
    if (depth >= MAX_SUBMODULE_DEPTH) {
      throw new GitStepError("Submodules are nested too deeply.");
    }
    const entries = new Map<string, { path?: string; url?: string }>();
    for (const item of checkout(directory, ["config", "--blob", "HEAD:.gitmodules", "--list", "-z"]).split("\0")) {
      const [key, ...rest] = item.split("\n");
      const match = /^submodule\.(.+)\.(path|url)$/s.exec(key);
      if (match) {
        entries.set(match[1], { ...entries.get(match[1]), [match[2]]: rest.join("\n") });
      }
    }
    for (const entry of entries.values()) {
      if (!entry.path || !SAFE_SUBMODULE_PATH.test(entry.path)) {
        throw new GitStepError(`Refusing submodule path "${entry.path ?? ""}".`);
      }
      const nested = entry.url ? parseSubmoduleUrl(entry.url, repository) : undefined;
      if (!nested) {
        throw new GitStepError(`Refusing the address of submodule "${entry.path}": only https://github.com/owner/repository is accepted.`);
      }
      const gitlink = /^160000 commit ([0-9a-f]+)\t/.exec(checkout(directory, ["ls-tree", "HEAD", "--", entry.path]));
      if (!gitlink) {
        continue;
      }
      const id = gitlink[1];
      const { directory: target, created } = initSubmoduleRepository(directory, entry.path, nested);
      if (!has(target, id)) {
        const mirrorPath = fetchEverything(nested);
        // A recorded commit that is on no branch is asked for by name.
        const want = `refs/rf-want/${id}`;
        mirror(mirrorPath, ["fetch", "--no-tags", remoteUrl(nested), `+${id}:${want}`], { remote: true });
        exportToCheckout(mirrorPath, target, ["refs/heads", want], (ref) =>
          ref === want ? want : ref.replace("refs/heads/", "refs/remotes/origin/")
        );
      }
      // A reused git directory may already be at the commit while the new working tree is still empty.
      if (created || context.checkout(target, ["rev-parse", "--verify", "--quiet", "HEAD"]).stdout.trim() !== id) {
        checkout(target, ["checkout", "-q", ...(created ? ["-f"] : []), "--detach", id]);
      }
      checkout(directory, ["submodule", "init", "--", entry.path]);
      updateNested(target, nested, depth + 1);
    }
  };

  /**
   * The mirror's last-fetched default branch, without the key or the network: undefined when there is no mirror or
   * branch to read.
   */
  const defaultBranchHas = (repository: GitHubRepository, defaultBranch: string, held: HeldFiles): boolean | undefined => {
    if (!SAFE_OWNER.test(repository.owner) || !SAFE_REPOSITORY.test(repository.name) || !SAFE_BRANCH.test(defaultBranch)) {
      return undefined;
    }
    const path = join(root, "mirrors", projectMirrorFolder(context.projectId), repositoryMirrorFolder(repository));
    if (!existsSync(join(path, "HEAD"))) {
      return undefined;
    }
    const tip = revision(mirrorRun(path, ["rev-parse", "--verify", "--quiet", `refs/heads/${defaultBranch}^{commit}`]));
    return tip ? defaultBranchHasHeld(offline(path), tip, held) : undefined;
  };

  /**
   * GitHub's default branch and `source` branch, fetched into the mirror, and the first-parent commits that lead from
   * the default branch's tip to the source's tip, oldest first. Refuses when the default branch is not on that line:
   * the source would then not be a fast-forward that keeps its first-parent history.
   */
  const defaultBranchMove = (repository: GitHubRepository, defaultBranch: string, source: string): DefaultBranchMove => {
    const path = fetchBranch(repository, defaultBranch);
    fetchBranch(repository, source);
    const tipOf = (branch: string) => revision(mirrorRun(path, ["-c", "core.useReplaceRefs=false", "rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]));
    const defaultTip = tipOf(defaultBranch);
    const sourceTip = tipOf(source);
    if (!defaultTip || !sourceTip) {
      throw new GitStepError(`GitHub has no ${defaultTip ? source : defaultBranch} branch to compare.`);
    }
    // The oldest steps first, at most MAX_MOVE_CHAIN of them: git applies --max-count before --reverse, which would give
    // the newest ones, whose first parent is not the default branch once more than that many wait.
    const chain = mirror(path, ["-c", "core.useReplaceRefs=false", "rev-list", "--first-parent", "--reverse", `${defaultTip}..${sourceTip}`])
      .split("\n")
      .filter(Boolean)
      .slice(0, MAX_MOVE_CHAIN);
    if (!chain.every((id) => OBJECT_ID.test(id))) {
      throw new GitStepError("The commits between the branches could not be read.");
    }
    if (chain.length) {
      const parent = mirror(path, ["-c", "core.useReplaceRefs=false", "rev-parse", "--verify", `${chain[0]}^1`]).trim();
      if (parent !== defaultTip) {
        throw new GitStepError(`${defaultBranch} is not on the first-parent history of ${source}.`);
      }
    }
    return { defaultTip, sourceTip, chain };
  };

  /**
   * Moves GitHub's default branch to `target`, a commit of `source`, never forced: only from `expectedTip` (as just
   * fetched again), only to a commit that contains it, and never with a change to protected files (.github, CODEOWNERS)
   * since that tip.
   */
  const fastForwardDefault = (repository: GitHubRepository, defaultBranch: string, source: string, target: string, expectedTip: string): void => {
    if (!OBJECT_ID.test(target) || !OBJECT_ID.test(expectedTip)) {
      throw new GitStepError("Refusing to move the default branch: the commits are not commit ids.");
    }
    fetchBranch(repository, source);
    const path = fetchBranch(repository, defaultBranch);
    const tip = revision(mirrorRun(path, ["-c", "core.useReplaceRefs=false", "rev-parse", "--verify", "--quiet", `refs/heads/${defaultBranch}^{commit}`]));
    if (tip !== expectedTip) {
      throw new GitStepError(`Refusing to move ${defaultBranch}: it moved on GitHub since it was checked.`);
    }
    if (mirrorRun(path, ["cat-file", "-e", `${target}^{commit}`]).status !== 0) {
      throw new GitStepError(`Refusing to move ${defaultBranch}: the mirror does not hold ${target.slice(0, 12)}.`);
    }
    if (mirrorRun(path, ["-c", "core.useReplaceRefs=false", "merge-base", "--is-ancestor", expectedTip, target]).status !== 0) {
      throw new GitStepError(`Refusing to move ${defaultBranch}: ${target.slice(0, 12)} does not contain its tip.`);
    }
    if (findProtectedChanges(offline(path), target, expectedTip).length) {
      throw new GitStepError(`Refusing to move ${defaultBranch}: it would change files under .github or CODEOWNERS, which a person must apply.`);
    }
    const staged = `refs/rf-push/${defaultBranch}`;
    mirror(path, ["update-ref", staged, target]);
    // No "+" and no --force: GitHub refuses anything that is not a fast-forward of what it holds.
    mirror(path, ["push", "--no-verify", "--no-follow-tags", remoteUrl(repository), `${staged}:refs/heads/${defaultBranch}`], { remote: true });
  };

  /**
   * Whether a branch on GitHub, fetched now, holds a commit: in its history, or in that of the commit the app had made a
   * filtered push from. That copy leaves protected files out, so it stands for the commit only when the commit has none of
   * them; whose work a left-out file is, is not told apart. Read in the mirror, which agents cannot write.
   */
  const branchHolds = (repository: GitHubRepository, branch: string, commit: string): GitHubHolds => {
    if (!OBJECT_ID.test(commit)) {
      throw new GitStepError("Not a commit id.");
    }
    const path = fetchBranch(repository, branch);
    const git = offline(path);
    const isIn = (id: string, tip: string): boolean => {
      if (git(["cat-file", "-e", `${id}^{commit}`]).status !== 0) {
        return false;
      }
      const result = git(["merge-base", "--is-ancestor", id, tip]);
      if (result.status !== 0 && result.status !== 1) {
        throw new GitStepError("The history of the branch could not be read.");
      }
      return result.status === 0;
    };
    const differing = (from: string, to: string): string[] => {
      const result = git(["diff-tree", "-r", "-z", "--no-renames", "--name-only", from, to]);
      if (result.status !== 0) {
        throw new GitStepError("The files of the branch could not be compared.");
      }
      return result.stdout.split("\0").filter(Boolean);
    };
    const missingFrom = (record: { derived: string; source: string }): string[] => {
      const own = new Set(differing(record.derived, commit));
      return differing(record.derived, record.source).filter((path) => own.has(path));
    };
    const tip = `refs/heads/${branch}`;
    if (isIn(commit, tip)) return true;
    const copies = listDerivedRecords(context.projectId, repository).filter((record) => record.branch === branch && isIn(record.derived, tip) && isIn(commit, record.source));
    // Each push makes another copy; the one that lacks the least counts.
    const missing = copies.map(missingFrom).sort((a, b) => a.length - b.length)[0];
    return missing?.length ? { leftOut: missing } : missing !== undefined;
  };

  return {
    branchHolds,
    mirror,
    checkout,
    assertSafeConfig,
    openMirror,
    fetchBranch,
    fetchEverything,
    exportToCheckout,
    pushBranch,
    initSubmoduleRepository,
    updateNested,
    defaultBranchHas,
    defaultBranchMove,
    fastForwardDefault
  };
}

/** What lies between GitHub's default branch and another branch, as `defaultBranchMove` read it. */
export interface DefaultBranchMove {
  defaultTip: string;
  sourceTip: string;
  /** First-parent commits after `defaultTip` up to `sourceTip`, oldest first (at most 500). */
  chain: string[];
}

function perform<T>(context: GitNetworkContext, operation: string, run: (git: ReturnType<typeof session>) => T): Outcome<T> {
  try {
    const value = run(session(context));
    logger.info("git network operation done", { projectId: context.projectId, operation });
    return { ok: true, value };
  } catch (error) {
    const errorDescription = sanitizeText(error instanceof Error ? error.message : "git command failed.", context.accessToken);
    const serialized = serializeError(error);
    logger.warn("git network operation failed", {
      projectId: context.projectId,
      operation,
      errorDescription,
      errorName: serialized.name
    });
    return { ok: false, error: "git_failure", errorDescription };
  }
}

export type MirrorRemoval = "removed" | "absent" | "refused" | "failed";

/**
 * Deletes a project's mirrors, or one repository's, after the records are gone. Runs no git, starts no process and
 * takes no key. An absent folder is a no-op. It never throws: a refusal or failure is logged and returned.
 *
 * Trust assumption: project users (agents) cannot write to the mirror root, `mirrors/` or a project folder. When the
 * app runs as root all three belong to it with mode 0711, and only the repository folders belong to `rf-git` (0700).
 * Only under that assumption are links not followed: each folder is checked with lstat, and checked again just before
 * the removal, but the two are not atomic, so a short window remains. Folders above the mirror root are not checked.
 * Without root (development) there is no user separation and this guarantee does not apply.
 */
export function removeGitMirrors(input: {
  projectId: string;
  repository?: GitHubRepository;
  /** Every other stored project id: a folder that one of them also maps to is kept. */
  otherProjectIds: readonly string[];
}): MirrorRemoval {
  const { projectId, repository } = input;
  const refuse = (reason: string): MirrorRemoval => {
    logger.warn("git mirror removal refused", { projectId, reason });
    return "refused";
  };
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(projectId)) {
      return refuse("unsafe project id");
    }
    if (repository && (!SAFE_OWNER.test(repository.owner) || !SAFE_REPOSITORY.test(repository.name))) {
      return refuse("unsafe repository name");
    }
    const folder = projectMirrorFolder(projectId);
    if (input.otherProjectIds.some((other) => other !== projectId && projectMirrorFolder(other) === folder)) {
      return refuse("another project uses the same mirror folder");
    }

    const root = resolve(resolveGitMirrorRoot());
    const appFolders = [root, join(root, "mirrors"), join(root, "mirrors", folder)];
    const paths = repository ? [...appFolders, join(appFolders[2], repositoryMirrorFolder(repository))] : appFolders;
    const appUid = process.getuid?.();

    /** What the folders are now: their device and inode numbers, or why nothing may be removed. */
    const inspect = (): { identity: string } | { absent: true } | { refused: string } => {
      const identity: string[] = [];
      for (const [index, path] of paths.entries()) {
        const stat = lstatSync(path, { throwIfNoEntry: false });
        if (!stat) {
          return { absent: true };
        }
        if (!stat.isDirectory()) {
          return { refused: "a mirror folder is a link or not a directory" };
        }
        if (index < appFolders.length && (stat.uid !== appUid || (stat.mode & 0o022) !== 0)) {
          return { refused: "a mirror folder is not owned by the app or is writable by others" };
        }
        identity.push(`${stat.dev}:${stat.ino}`);
      }
      return { identity: identity.join(" ") };
    };

    const first = inspect();
    if ("absent" in first) {
      return "absent";
    }
    if ("refused" in first) {
      return refuse(first.refused);
    }
    const second = inspect();
    if (!("identity" in second) || second.identity !== first.identity) {
      return refuse("a mirror folder changed during the removal");
    }
    rmSync(paths[paths.length - 1], { recursive: true, force: true });
    logger.info("git mirrors removed", { projectId, scope: repository ? "repository" : "project" });
    return "removed";
  } catch (error) {
    logger.warn("git mirror removal failed", { projectId, error: serializeError(error) });
    return "failed";
  }
}

/** `git clone` of a project repository into `parentDirectory/name`. */
export function cloneFromGitHub(
  context: GitNetworkContext,
  input: { repository: GitHubRepository; parentDirectory: string; name: string; defaultBranch: string }
): Outcome<null> {
  return perform(context, "clone", (git) => {
    const mirrorPath = git.fetchEverything(input.repository);
    const path = join(input.parentDirectory, input.name);
    git.checkout(input.parentDirectory, ["init", "-q", "-b", input.defaultBranch, input.name]);
    git.checkout(path, ["remote", "add", "origin", githubRemoteUrl(input.repository)]);
    git.exportToCheckout(mirrorPath, path, ["refs/heads", "refs/tags"], (ref) => ref.replace(/^refs\/heads\//, "refs/remotes/origin/"));
    if (context.checkout(path, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${input.defaultBranch}`]).status === 0) {
      git.checkout(path, ["checkout", "-q", "-B", input.defaultBranch, `origin/${input.defaultBranch}`]);
      git.checkout(path, ["remote", "set-head", "origin", input.defaultBranch]);
    }
    return null;
  });
}

/** Brings `origin/<branch>` in a checkout up to date with GitHub. */
export function fetchBranchFromGitHub(
  context: GitNetworkContext,
  input: { repository: GitHubRepository; checkoutPath: string; branch: string }
): Outcome<null> {
  return perform(context, "fetch", (git) => {
    git.assertSafeConfig(input.checkoutPath);
    const mirrorPath = git.fetchBranch(input.repository, input.branch);
    git.exportToCheckout(mirrorPath, input.checkoutPath, [`refs/heads/${input.branch}`], () => `refs/remotes/origin/${input.branch}`);
    return null;
  });
}

/**
 * The commit GitHub's branch is at now, read through the mirror and brought into the checkout as `origin/<branch>`, so
 * that the caller can read its history. The id comes from this read, never from a ref the checkout had before. Fails when
 * GitHub or the commit cannot be read.
 */
export function readBranchFromGitHub(
  context: GitNetworkContext,
  input: { repository: GitHubRepository; checkoutPath: string; branch: string }
): Outcome<string> {
  return perform(context, "read_tip", (git) => {
    git.assertSafeConfig(input.checkoutPath);
    const mirrorPath = git.fetchBranch(input.repository, input.branch);
    const id = git.mirror(mirrorPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${input.branch}^{commit}`]).trim();
    if (!OBJECT_ID.test(id)) throw new GitStepError(`GitHub's ${input.branch} could not be read.`);
    git.exportToCheckout(mirrorPath, input.checkoutPath, [`refs/heads/${input.branch}`], () => `refs/remotes/origin/${input.branch}`);
    return id;
  });
}

/** Whether GitHub has a commit; `leftOut`: only a copy of it, without these protected files. */
export type GitHubHolds = boolean | { leftOut: string[] };

/** Whether a branch on GitHub holds a commit, asked of GitHub now. A failure is not a no: the caller must not take it for one. */
export function gitHubBranchHolds(context: GitNetworkContext, input: { repository: GitHubRepository; branch: string; commit: string }): Outcome<GitHubHolds> {
  return perform(context, "read_branch", (git) => git.branchHolds(input.repository, input.branch, input.commit));
}

/** A target a review push may write: a valid name, not the default branch in any case, and one the caller lists. */
function assertReviewTarget(branch: string, defaultBranch: string, reviewBranches: readonly string[]): void {
  if (
    !SAFE_BRANCH.test(branch) ||
    branch.toLowerCase() === defaultBranch.toLowerCase() ||
    branch.toUpperCase() === "HEAD" ||
    !reviewBranches.includes(branch)
  ) {
    throw new GitStepError(`Refusing to push branch "${branch}".`);
  }
}

/**
 * Whether the default branch, as last fetched, has the files a filtered push held back. Undefined when that cannot be
 * read.
 */
export function mirrorDefaultHasHeld(
  context: GitNetworkContext,
  input: { repository: GitHubRepository; defaultBranch: string; held: HeldFiles }
): boolean | undefined {
  const result = perform(context, "read_held", (git) => git.defaultBranchHas(input.repository, input.defaultBranch, input.held));
  return result.ok ? result.value : undefined;
}

/** A session or integration branch, for review. This path cannot push the default branch and cannot force. */
export function pushReviewBranchToGitHub(
  context: GitNetworkContext,
  input: { repository: GitHubRepository; checkoutPath: string; branch: string; defaultBranch: string; reviewBranches: readonly string[]; expectedCommit?: string }
): Outcome<PushReport> {
  return perform(context, "push_review_branch", (git) => {
    assertReviewTarget(input.branch, input.defaultBranch, input.reviewBranches);
    return git.pushBranch(input.repository, input.checkoutPath, input.branch, input.defaultBranch, input.reviewBranches, input.expectedCommit);
  });
}

/**
 * Parent-repository bookkeeping only (submodule add, remove, path migration): the one push of a default branch,
 * an existing exception (docs/security/policy.md §3). Never forced.
 */
export function pushParentDefaultBranchToGitHub(
  context: GitNetworkContext,
  input: { repository: GitHubRepository; checkoutPath: string; defaultBranch: string }
): Outcome<null> {
  return perform(context, "push_parent_default_branch", (git) => {
    git.pushBranch(input.repository, input.checkoutPath, input.defaultBranch, input.defaultBranch);
    return null;
  });
}

/** Reads, never writes: GitHub's default branch, `source`, and the first-parent commits between them. */
export function inspectDefaultBranchMove(
  context: GitNetworkContext,
  input: { repository: GitHubRepository; defaultBranch: string; source: string }
): Outcome<DefaultBranchMove> {
  return perform(context, "inspect_default_branch_move", (git) => git.defaultBranchMove(input.repository, input.defaultBranch, input.source));
}

/**
 * The app's move of the default branch (docs/decisions/0061-unattended-updates.md): a fast-forward from the tip it
 * checked to a commit that contains it, never forced and never with a protected-file change.
 */
export function fastForwardDefaultBranchOnGitHub(
  context: GitNetworkContext,
  input: { repository: GitHubRepository; defaultBranch: string; source: string; target: string; expectedTip: string }
): Outcome<null> {
  return perform(context, "fast_forward_default_branch", (git) => {
    git.fastForwardDefault(input.repository, input.defaultBranch, input.source, input.target, input.expectedTip);
    return null;
  });
}

/** `git submodule add --force`, then `sync` and `update --init --recursive`. */
export function addSubmoduleFromGitHub(
  context: GitNetworkContext,
  input: { repository: GitHubRepository; parentPath: string; submodulePath: string }
): Outcome<null> {
  return perform(context, "submodule_add", (git) => {
    if (!SAFE_SUBMODULE_PATH.test(input.submodulePath)) {
      throw new GitStepError(`Refusing submodule path "${input.submodulePath}".`);
    }
    git.assertSafeConfig(input.parentPath);
    const directory = join(input.parentPath, input.submodulePath);
    const url = githubRemoteUrl(input.repository);
    if (!existsSync(join(directory, ".git"))) {
      const mirrorPath = git.fetchEverything(input.repository);
      const head = git.mirror(mirrorPath, ["ls-remote", "--symref", remoteUrl(input.repository), "HEAD"], { remote: true });
      const branch = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(head)?.[1];
      if (!branch || !SAFE_BRANCH.test(branch)) {
        throw new GitStepError(`${input.repository.owner}/${input.repository.name} has no default branch to check out.`);
      }
      git.initSubmoduleRepository(input.parentPath, input.submodulePath, input.repository);
      git.exportToCheckout(mirrorPath, directory, ["refs/heads", "refs/tags"], (ref) => ref.replace(/^refs\/heads\//, "refs/remotes/origin/"));
      const local = context.checkout(directory, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).status === 0;
      git.checkout(directory, local ? ["checkout", "-q", "-f", branch] : ["checkout", "-q", "-f", "-B", branch, `origin/${branch}`]);
    } else {
      git.assertSafeConfig(directory);
    }
    git.checkout(input.parentPath, ["submodule", "add", "--force", url, input.submodulePath]);
    git.checkout(input.parentPath, ["submodule", "sync", "--", input.submodulePath]);
    git.updateNested(directory, input.repository, 0);
    return null;
  });
}
