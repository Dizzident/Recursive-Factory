/**
 * The two ways the app writes to GitHub, `pushSessionBranch` and `commitAndPushParent`, with real git against a local
 * repository in GitHub's place. As root the project's user could not reach that repository, so these run as a normal user
 * only, like the pushes in tests/git-protected-push.test.ts.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setGitRemoteUrlForTests } from "@/lib/git-network";
import { cloneOrUpdateParentRepository, commitAndPushParent, pushSessionBranch } from "@/lib/git-runtime";
import { makeTempDir, removeTempDirs } from "../temp";
import { compared } from "./outcomes";
import type { Observed } from "./outcomes";
import { PUSH_SCENARIOS } from "./push.scenarios";
import type { PushScenario } from "./push.scenarios";
import { write } from "./repository";
import type { Files } from "./repository";

const PROJECT = "p-gate-push";
const BRANCH = "rf/session-s-1";
const OTHER = "rf/session-s-2";
const connection = { githubOrg: "o", githubRepoName: "r", accessToken: "not-a-real-token", mode: "real" as const };

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.invalid", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();

function commit(cwd: string, files: Files): string {
  write(cwd, files);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", "change");
  return git(cwd, "rev-parse", "HEAD");
}

let root: string;

function tryPush(scenario: PushScenario): Observed {
  const [remote, seed, storagePath] = ["github.git", "seed", "code"].map((name) => join(root, name));
  const checkout = join(storagePath, PROJECT, "repo");
  git(root, "init", "--bare", "-q", "-b", "main", remote);
  mkdirSync(seed);
  git(seed, "init", "-q", "-b", "main");
  commit(seed, { "lib/a.ts": "export const a = 1;\n", ".github/workflows/ci.yml": "ci 1\n" });
  git(seed, "push", "-q", remote, "main");
  expect(cloneOrUpdateParentRepository({ ...connection, storagePath, projectId: PROJECT, defaultBranch: "main" })).toMatchObject({ ok: true });
  expect(existsSync(checkout)).toBe(true);
  const refs = () => git(remote, "for-each-ref", "--format=%(refname) %(objectname)");
  const onGitHub = (branch: string) => {
    git(seed, "push", "-q", remote, `HEAD:refs/heads/${branch}`);
    return refs();
  };
  const report = (branch: string, before: string, head: string, result: { ok: true } | { ok: false; errorDescription: string }): Observed => {
    if (refs() === before) return { outcome: "refused", text: result.ok ? "(nothing was said)" : result.errorDescription };
    if (!result.ok) return { outcome: "it reached GitHub although it was refused" };
    if (git(remote, "rev-parse", branch) === head) return { outcome: "sent to GitHub" };
    const differs = git(remote, "diff", "--name-only", branch, "main");
    return { outcome: differs && !differs.includes(".github") ? "sent to GitHub without the protected files" : `sent something else: ${differs}` };
  };

  if (scenario.push === "the default branch, with changed settings") {
    if (scenario.github) commit(seed, { "lib/b.ts": "export const b = 1;\n" });
    const before = onGitHub("main");
    write(checkout, scenario.files);
    const result = commitAndPushParent({ ...connection, projectId: PROJECT, parentRepositoryPath: checkout, defaultBranch: "main", message: "Settings" });
    return report("main", before, git(checkout, "rev-parse", "HEAD"), result);
  }

  git(checkout, "checkout", "-q", "-b", BRANCH);
  const head = commit(checkout, scenario.files);
  git(checkout, "branch", OTHER);
  if (scenario.github) {
    commit(seed, { "lib/b.ts": "export const b = 1;\n" });
    onGitHub(BRANCH);
  }
  if (scenario.movedAfterChecks) commit(checkout, { "lib/c.ts": "export const c = 1;\n" });
  const before = refs();
  const branch = { "the session's branch": BRANCH, "the default branch by name": "main", "another session's branch": OTHER }[scenario.push];
  const result = pushSessionBranch({ ...connection, projectId: PROJECT, parentRepositoryPath: checkout, defaultBranch: "main", fallbackBranch: BRANCH, branch, expectedCommit: head });
  return report(branch, before, head, result);
}

beforeEach(() => {
  root = makeTempDir("rf-gate-push-");
  vi.stubEnv("RF_GIT_MIRROR_ROOT", join(root, "mirrors"));
  vi.stubEnv("RF_STRICT_PROJECT_USERS", "0");
  setGitRemoteUrlForTests(() => join(root, "github.git"));
});

afterEach(() => {
  setGitRemoteUrlForTests(undefined);
  vi.unstubAllEnvs();
  removeTempDirs();
});

describe.skipIf(process.getuid?.() === 0)("what reaches GitHub", () => {
  it.each(PUSH_SCENARIOS)("$name", (scenario) => {
    const { observed, expected } = compared(tryPush(scenario), scenario.expected);
    expect(observed).toEqual(expected);
  });
});
