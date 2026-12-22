/**
 * All git traffic that carries a GitHub key (docs/decisions/0010). It runs only as the git user
 * (runAsGitNetworkUser), in a private bare mirror per project and repository, with the key in that process's
 * environment. The git user never gets a path into a checkout: code moves between a mirror and a checkout as a git
 * bundle that holds no key, written through a file the app opened, so each side reads only with its own permissions.
 * Called by lib/git-runtime.ts, which owns the checkout-side hardening.
 */
import { chmodSync, chownSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

import type { RuntimeFailure, RuntimeResult } from "@/lib/git-runtime";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { ensureProjectUnixIdentity, resolveGitNetworkIdentity, runAsGitNetworkUser } from "@/lib/project-user-runtime";
import { resolveGitMirrorRoot } from "@/lib/runtime-paths";

const logger = getLogger("git-network");

const SAFE_BRANCH = /^(?!-)(?!.*\.\.)(?!.*\/\/)[A-Za-z0-9._/-]{1,200}(?<![./])$/;
const SAFE_OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const SAFE_REPOSITORY = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;
const SAFE_SUBMODULE_PATH = /^(?![-/])(?!.*(^|\/)\.{1,2}(\/|$))(?!.*(^|\/)\.git(\/|$))(?!.*\/\/)[A-Za-z0-9._/-]{1,200}(?<!\/)$/i;
const OBJECT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const MAX_HAVES = 200;
const MAX_SUBMODULE_DEPTH = 10;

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
    const projectDirectory = join(root, "mirrors", context.projectId.toLowerCase().replace(/[^a-z0-9_-]/g, "-"));
    ensureDirectory(join(root, "mirrors"), 0o711);
    ensureDirectory(projectDirectory, 0o711);
    const path = join(projectDirectory, `${repository.owner}__${repository.name}.git`.toLowerCase());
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

  /** Sends one branch of a checkout to the same branch on GitHub, never forced. */
  const pushBranch = (repository: GitHubRepository, checkoutPath: string, branch: string, defaultBranch: string): void => {
    assertSafeConfig(checkoutPath);
    if (!SAFE_BRANCH.test(branch) || !SAFE_BRANCH.test(defaultBranch)) {
      throw new GitStepError(`Refusing to push branch "${branch}".`);
    }
    let mirrorPath: string;
    try {
      mirrorPath = fetchBranch(repository, defaultBranch);
    } catch (error) {
      // An empty repository has no default branch yet: the parent's first push creates it.
      if (branch !== defaultBranch || !(error instanceof GitStepError) || !error.message.includes("couldn't find remote ref")) {
        throw error;
      }
      mirrorPath = openMirror(repository);
    }
    const id = revision(context.checkout(checkoutPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]));
    if (!id) {
      throw new GitStepError(`The checkout has no branch "${branch}".`);
    }
    const tips = [
      revision(mirrorRun(mirrorPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${defaultBranch}^{commit}`])),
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
    mirror(mirrorPath, ["push", "--no-verify", "--no-follow-tags", remoteUrl(repository), `${staged}:refs/heads/${branch}`], { remote: true });
    checkout(checkoutPath, ["update-ref", `refs/remotes/origin/${branch}`, sent]);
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

  return { mirror, checkout, assertSafeConfig, openMirror, fetchBranch, fetchEverything, exportToCheckout, pushBranch, initSubmoduleRepository, updateNested };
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

/** A session or integration branch, for review. This path cannot push the default branch and cannot force. */
export function pushReviewBranchToGitHub(
  context: GitNetworkContext,
  input: { repository: GitHubRepository; checkoutPath: string; branch: string; defaultBranch: string }
): Outcome<null> {
  return perform(context, "push_review_branch", (git) => {
    if (input.branch === input.defaultBranch || input.branch === "HEAD") {
      throw new GitStepError(`Refusing to push branch "${input.branch}".`);
    }
    git.pushBranch(input.repository, input.checkoutPath, input.branch, input.defaultBranch);
    return null;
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
