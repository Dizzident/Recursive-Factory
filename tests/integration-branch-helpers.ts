/**
 * What the tests of merging into rf/integration with real git share (tests/integration-branch*.test.ts): the repository, accepted sessions, the stand-in for the checks and the integration run.
 */
import { afterEach, beforeEach, expect, vi } from "vitest";

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CheckoutRunner } from "@/lib/autonomy/finished-work";
import { runIntegration as appRunIntegration } from "@/lib/integration";
import { ensureProjectUnixIdentity, writeDefaultGitIdentity } from "@/lib/project-user-runtime";
import { createSession, getParentRepositoryByProjectId, getSystemSettings, patchSession, setProjectMaxParallelSessions, setSessionPlan, transitionSessionStatus } from "@/lib/mock-db";
import { PROJECT, clearBusyProject } from "./autonomy-helpers";
import { makePassableTempDir } from "./temp";

export const shared = () => join(getSystemSettings().sourceCodeRoot, PROJECT, "repo");
export const defaultBranch = () => getParentRepositoryByProjectId(PROJECT)!.defaultBranch;

// As root (CI) the app runs git as the project's user, so the fixtures belong to that user and the test's own git runs
// as that user too. For any other user nothing here switches or changes owners.
export const AS_ROOT = process.getuid?.() === 0;
// As root every git command also switches user. On 2026-12-24, when each also started several `getent` lookups, the
// slowest test took 10.9 s on the project's server and 27.3 s on GitHub's runner (1.2 s as an ordinary user). Hence a
// longer limit than vitest.config.ts gives, as root only.
export const REAL_GIT = AS_ROOT ? { timeout: 120_000 } : {};
/** The folders `reachableTempDir` made in the current test. */
export const reachable: string[] = [];

/** Gives the project's folder under this test's code root, and the reachable temp folders, to the project's user. */
export function handOver() {
  if (!AS_ROOT) return;
  const { uid, gid } = ensureProjectUnixIdentity(PROJECT);
  const folders = [join(getSystemSettings().sourceCodeRoot, PROJECT), ...reachable].filter((folder) => existsSync(folder));
  // -h: a link a test made is handed over itself, never what it points to.
  if (folders.length) execFileSync("chown", ["-R", "-h", `${uid}:${gid}`, ...folders]);
}

/** A temp folder the project's user can reach and write, so that the app is not stopped only by its permissions. */
export function reachableTempDir(prefix: string) {
  const dir = makePassableTempDir(prefix);
  reachable.push(dir);
  handOver();
  return dir;
}

export function asProjectUser() {
  if (!AS_ROOT) return {};
  const { uid, gid, homeDir } = ensureProjectUnixIdentity(PROJECT);
  return { uid, gid, env: { ...process.env, HOME: homeDir } };
}

export function git(cwd: string, ...args: string[]) {
  handOver();
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.invalid", ...args], { cwd, encoding: "utf8", ...asProjectUser() }).trim();
}

/**
 * The control for "this program did not run": run as the project's user, it can leave its marker. Without that, a
 * marker that is missing after the merge would prove nothing.
 */
export function expectCanLeaveMarker(marker: string, command: string, args: string[] = []) {
  handOver();
  try {
    execFileSync(command, args, { stdio: "ignore", ...asProjectUser() });
  } catch {
    // The fake gpg exits 1 after leaving its marker.
  }
  expect(existsSync(marker)).toBe(true);
  rmSync(marker);
}

/** Every call of the app: first hand over what the test wrote since its last git command. */
export function runIntegration(...args: Parameters<typeof appRunIntegration>) {
  handOver();
  return appRunIntegration(...args);
}

/** A shared checkout with `origin/<default>` and a package.json with typecheck and test scripts. */
export function setupRepo() {
  const repo = shared();
  rmSync(join(repo, ".."), { recursive: true, force: true });
  mkdirSync(repo, { recursive: true });
  writeDefaultGitIdentity(ensureProjectUnixIdentity(PROJECT));
  git(repo, "init", "-q", "-b", defaultBranch(), repo);
  writeFileSync(join(repo, "shared.txt"), "line 1\nline 2\nline 3\n");
  writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { typecheck: "x", test: "y" } }));
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "update-ref", `refs/remotes/origin/${defaultBranch()}`, "HEAD");
  return repo;
}

/** Creates a branch with one commit that writes `content` to `file`, then returns to the default branch. */
export function branchWith(repo: string, branch: string, file: string, content: string) {
  git(repo, "checkout", "-q", "-b", branch, defaultBranch());
  writeFileSync(join(repo, file), content);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", `work on ${branch}`);
  git(repo, "checkout", "-q", defaultBranch());
}

export function acceptedSession(branch: string) {
  const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: `Work on ${branch}` });
  setSessionPlan(session.id, "Steps:\n1. Do it");
  patchSession(session.id, { branchName: branch });
  transitionSessionStatus(session.id, "completed");
  return session.id;
}

export interface RunnerState {
  failTests?: (cwd: string) => boolean;
  failTypecheck?: boolean;
  lint?: { status: number | null; output?: string; timedOut?: boolean };
}

export function fakeRunner(state: RunnerState = {}) {
  const calls: string[] = [];
  const runner: CheckoutRunner = async ({ cwd, command, args }) => {
    const line = `${command} ${args.join(" ")}`;
    calls.push(line);
    if (line === "npm run typecheck" && state.failTypecheck) {
      return { status: 1, stdout: "src/a.ts(1,1): error TS2322", stderr: "", timedOut: false };
    }
    if (line === "npm test" && state.failTests?.(cwd)) {
      return { status: 1, stdout: " FAIL  tests/a.test.ts > breaks\nTests  1 failed", stderr: "", timedOut: false };
    }
    if (line === "npm run lint" && state.lint) {
      return { status: state.lint.status, stdout: state.lint.output ?? "", stderr: "", timedOut: state.lint.timedOut ?? false };
    }
    return { status: 0, stdout: "", stderr: "", timedOut: false };
  };
  return { runner, calls };
}


export const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "rs", alreadyRunning: false }));
export const deps = (extra: Record<string, unknown> = {}) => ({ mode: "real" as const, hasScript: () => true, startAgent: startAgent as never, ...extra });

/** Every test starts with a code root of its own, no busy project and room for two sessions at once. */
export function startEachTestWithItsOwnCodeRoot(): void {
  beforeEach(() => {
    // A code root of this test's own: `setupRepo` deletes the project's folder, never under a configured one.
    const codeRoot = makePassableTempDir("rf-merge-code-");
    vi.stubEnv("RF_SOURCE_CODE_ROOT", codeRoot);
    expect(getSystemSettings().sourceCodeRoot).toBe(codeRoot);
    reachable.length = 0;
    clearBusyProject();
    startAgent.mockClear();
    setProjectMaxParallelSessions(PROJECT, 2);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });
}
