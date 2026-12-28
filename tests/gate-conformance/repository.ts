/** A project repository on disk for one scenario: real git, run as the project's user when the tests run as root (CI). */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { expect, vi } from "vitest";

import { clearFailures } from "@/lib/autonomy/guards";
import { defaultCheckoutRunner } from "@/lib/autonomy/finished-work";
import type { CheckoutRunner } from "@/lib/autonomy/finished-work";
import { getDb } from "@/lib/db/connection";
import { createPlaybook, getParentRepositoryByProjectId, getSystemSettings, hasProjectAccess, listPlaybooks, patchSession } from "@/lib/mock-db";
import { setGitHubMainForTests } from "@/lib/must-ask/main-door";
import { QUALITY_MANAGER_TEMPLATE } from "@/lib/playbooks/owner-templates";
import { ensureProjectUnixIdentity, writeDefaultGitIdentity } from "@/lib/project-user-runtime";
import { PROJECT, clearBusyProject, clearQueuedTasks, executingSession, setPolicy } from "../autonomy-helpers";
import { makePassableTempDir } from "../temp";
import { installOwners } from "../workflows-helpers";

const AS_ROOT = process.getuid?.() === 0;

/** File contents by path; `null` deletes the file. */
export type Files = Record<string, string | null>;

export const shared = () => join(getSystemSettings().sourceCodeRoot, PROJECT, "repo");
export const defaultBranch = () => getParentRepositoryByProjectId(PROJECT)!.defaultBranch;

export const QUALITY_MANAGER_ID = "pb-quality-in-test";

/** An idle project with a code root of its own and, unless told otherwise, every owner installed. */
export function freshProject(options: { owners?: boolean } = {}): void {
  const root = makePassableTempDir("rf-gates-");
  vi.stubEnv("RF_SOURCE_CODE_ROOT", root);
  expect(getSystemSettings().sourceCodeRoot).toBe(root);
  clearBusyProject();
  clearQueuedTasks();
  setPolicy("balanced");
  if (options.owners === false) return;
  installOwners();
  // The app gives the Quality Manager to its own project only, so the demo project gets it here.
  const { templateKey, ...quality } = QUALITY_MANAGER_TEMPLATE;
  expect(createPlaybook({ ...quality, enabled: true, projectId: PROJECT, agentId: "a-fullstack" }, { id: QUALITY_MANAGER_ID, templateKey }).ok).toBe(true);
  for (const owner of listPlaybooks({ projectIds: [PROJECT] })) clearFailures("playbook", owner.id);
}

/** Makes the operator a member of the demo project; the app does so only in its own. */
export function admitOperator(): void {
  const id = "pm-operator-here";
  getDb().prepare("INSERT OR IGNORE INTO records (type, id, json, created_at, updated_at) VALUES ('project_member', ?, ?, '', '')").run(id, JSON.stringify({ id, projectId: PROJECT, userId: "u-operator" }));
  expect(hasProjectAccess("u-operator", PROJECT)).toBe(true);
}

export function handOver(): void {
  if (!AS_ROOT) return;
  const { uid, gid } = ensureProjectUnixIdentity(PROJECT);
  const folder = join(getSystemSettings().sourceCodeRoot, PROJECT);
  // -h: a link is handed over itself, never what it points to.
  if (existsSync(folder)) execFileSync("chown", ["-R", "-h", `${uid}:${gid}`, folder]);
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.invalid", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...asOwner() }).trim();
}

/**
 * Git's raw output as bytes, run as the repository's owner as `git` is (as root, git refuses a repository another user
 * owns and prints nothing); throws where git fails, and never returns empty bytes for an object.
 */
export function gitBytes(cwd: string, ...args: string[]): Buffer {
  const out = execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], ...asOwner() });
  if (!out.length) throw new Error(`git ${args.join(" ")} printed nothing`);
  return out;
}

/** The project's user, where the tests run as root: the repositories are theirs (`handOver`). */
function asOwner() {
  handOver();
  const identity = AS_ROOT ? ensureProjectUnixIdentity(PROJECT) : undefined;
  return identity ? { uid: identity.uid, gid: identity.gid, env: { ...process.env, HOME: identity.homeDir } } : {};
}

export function write(folder: string, files: Files): void {
  for (const [file, content] of Object.entries(files)) {
    const path = join(folder, file);
    if (content === null) {
      rmSync(path);
      continue;
    }
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  handOver();
}

export function commit(folder: string, files: Files, message = "change"): string {
  write(folder, files);
  git(folder, "add", "-A");
  git(folder, "commit", "-q", "-m", message);
  return git(folder, "rev-parse", "HEAD");
}

/** Every line a security document of the fixture starts with; the scenarios change some of them. */
export const CHANGE_LOG = "# Change log\n\n- 2026-01-02, s-2: added a sign-in check; stricter.\n- 2026-01-01, s-1: tokens must never be logged; stricter.\n";
export const THREAT_MODEL = "# Threat model\n\n## Known gaps\n\n1. **Logs are readable by the operator** and may hold names.\n2. **Backups are not encrypted** on the host.\n";

const BASE: Files = {
  "package.json": `${JSON.stringify({ scripts: { typecheck: "x", test: "y", lint: "z" } }, null, 2)}\n`,
  "lib/a.ts": "export const a = 1;\n",
  "lib/auth/session.ts": "export const sessionHours = 8;\n",
  "docs/security/change-log.md": CHANGE_LOG,
  "docs/security/threat-model.md": THREAT_MODEL,
  "docs/security/policy.md": "# Policy\n\nAgents must never read secrets.\n",
  "docs/security/host-safety-list.md": "# Host safety list\n\n- Never touch /etc.\n"
};

/** The shared checkout with one commit, and the default branch at it as GitHub's would be. */
export function repository(files: Files = {}): string {
  const repo = shared();
  mkdirSync(repo, { recursive: true });
  writeDefaultGitIdentity(ensureProjectUnixIdentity(PROJECT));
  git(repo, "init", "-q", "-b", defaultBranch(), repo);
  const base = commit(repo, { ...BASE, ...files }, "base");
  git(repo, "update-ref", `refs/remotes/origin/${defaultBranch()}`, base);
  return repo;
}

/** A session whose agent ended its turn with `files` committed on its branch, in a worktree of its own. */
export function finishedSession(input: { files: Files; said?: string; uncommitted?: Files }): { id: string; folder: string; branch: string } {
  const session = executingSession({ prompt: "Do the task", lastText: input.said });
  const branch = `rf/session-${session.id}`;
  const folder = join(getSystemSettings().sourceCodeRoot, PROJECT, "worktrees", session.id);
  const baseCommit = git(shared(), "rev-parse", defaultBranch());
  git(shared(), "worktree", "add", "-q", "-b", branch, folder, defaultBranch());
  if (Object.keys(input.files).length) commit(folder, input.files, "work");
  if (input.uncommitted) write(folder, input.uncommitted);
  patchSession(session.id, { branchName: branch, worktreePath: folder, baseCommit });
  return { id: session.id, folder, branch };
}

/** The commit main is at, as GitHub would say: in these tests, the shared checkout's `origin/<default>`. */
export const mainTip = () => git(shared(), "rev-parse", `refs/remotes/origin/${defaultBranch()}`);

/** The door reads main from GitHub (lib/must-ask/main-door.ts); in these tests the shared checkout's `origin/<default>` stands in for it. Undo with `setGitHubMainForTests(undefined)`. */
export const githubMainIsMainTip = () => setGitHubMainForTests(() => ({ ok: true, value: mainTip() }));

export const integrationTip = () => {
  try {
    return git(shared(), "rev-parse", "--verify", "--quiet", "refs/heads/rf/integration");
  } catch {
    return undefined;
  }
};

/** Puts a commit with `files` on rf/integration, as if other accepted work had been combined. */
export function moveIntegration(files: Files): string {
  const repo = shared();
  const from = integrationTip() ?? git(repo, "rev-parse", defaultBranch());
  git(repo, "checkout", "-q", "--detach", from);
  const at = commit(repo, files, "other accepted work");
  git(repo, "checkout", "-q", defaultBranch());
  git(repo, "update-ref", "refs/heads/rf/integration", at);
  return at;
}

export type CheckName = "typecheck" | "test" | "lint";

/** Real git; only the project's own npm checks are answered here, since a fixture has none to run. */
export function runner(options: { failing?: CheckName; timedOut?: CheckName; duringChecks?: () => void; gitFails?: string } = {}): CheckoutRunner {
  return async (input) => {
    if (input.command === "git") {
      if (options.gitFails && input.args.join(" ").includes(options.gitFails)) return { status: 128, stdout: "", stderr: "fatal", timedOut: false };
      return defaultCheckoutRunner(input);
    }
    const script = input.args.at(-1)!;
    if (script === "test") options.duringChecks?.();
    const timedOut = script === options.timedOut;
    return { status: timedOut ? null : script === options.failing ? 1 : 0, stdout: "", stderr: "", timedOut };
  };
}
