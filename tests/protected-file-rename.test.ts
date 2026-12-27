// A renamed or moved protected file still meets the hard stop. With rename detection, `git diff --name-only` lists only
// the new path, so both changed-file readers must pass --no-renames. Real git, in a temporary repository.
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { evaluateFinishedSession, type CheckoutRunner } from "@/lib/autonomy/finished-work";
import { listAttentionItems, listPlaybooks, patchSession } from "@/lib/mock-db";
import { diffHardStopPaths, readSessionChange, type GitRunner } from "@/lib/playbooks/owner-review";
import { isOwnerPlaybook } from "@/lib/playbooks/ownership";
import { protectedEffects } from "@/lib/must-ask/protected";
import { readChangedFiles } from "@/lib/must-ask/read";
import { PROJECT, executingSession } from "./autonomy-helpers";
import { makePassableTempDir } from "./temp";

/** Each protected file, with the unprotected path it is moved to. */
const PROTECTED: Array<[string, string]> = [
  [".gitattributes", "notes/attributes.txt"],
  ["lib/autonomy/policy.ts", "lib/autonomy/moved-rules.ts"]
];
const UNPROTECTED: [string, string] = ["lib/plain.ts", "lib/moved-plain.ts"];

// No inherited repository or config: only the repository's own settings shape the diff.
const env: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  NODE_ENV: process.env.NODE_ENV,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ATTR_NOSYSTEM: "1"
};

let repo = "";
let base = "";

function git(...args: string[]) {
  const result = spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd: repo, env, encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout.trim();
}

/** Commits every file on main, then moves one of them on a session branch. */
function renameOnSessionBranch(from: string, to: string) {
  git("init", "-q", "--template=", "-b", "main");
  // Rename detection on, so only the flag keeps the old path in the list.
  git("config", "diff.renames", "true");
  for (const [file] of [...PROTECTED, UNPROTECTED]) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), Array.from({ length: 20 }, (_, line) => `# ${file} line ${line}\n`).join(""));
  }
  git("add", "-A");
  git("commit", "-qm", "base");
  base = git("rev-parse", "HEAD");
  git("branch", "rf/integration");
  git("checkout", "-qb", "work");
  mkdirSync(dirname(join(repo, to)), { recursive: true });
  git("mv", from, to);
  git("commit", "-qm", "move");
  // The fixture really is a rename to git.
  expect(git("diff", "--name-only", "rf/integration...HEAD")).toBe(to);
}

const realGit = (args: string[], extra?: NodeJS.ProcessEnv) => {
  const result = spawnSync("git", args, { cwd: repo, env: { ...env, ...extra }, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, timedOut: false };
};

beforeEach(() => {
  repo = makePassableTempDir("rf-protected-rename-");
});

describe("the owner review's reader", () => {
  it.each(PROTECTED)("lists both paths when %s is renamed", async (from, to) => {
    renameOnSessionBranch(from, to);
    const runner: GitRunner = async (input) => realGit(input.args);
    const change = (await readSessionChange(executingSession().id, runner))!;
    expect([...change.files].sort()).toEqual([from, to].sort());
    expect(change.statuses).toEqual({ [from]: "deleted", [to]: "added" });
    expect(change.diffs[from]).toContain("deleted file mode");
    expect(diffHardStopPaths(change.files)).toEqual([from]);
  });
});

describe("finished work", () => {
  async function finish(from: string, to: string) {
    // Without an owner the reviewers' file list is empty: only the session's own changed files can raise the stop.
    expect(listPlaybooks({ projectIds: [PROJECT] }).filter(isOwnerPlaybook)).toEqual([]);
    renameOnSessionBranch(from, to);
    const session = executingSession();
    patchSession(session.id, { baseCommit: base });
    const runner: CheckoutRunner = async (input) =>
      input.command === "git" ? realGit(input.args, input.env) : { status: 0, stdout: "", stderr: "", timedOut: false };
    return evaluateFinishedSession(session.id, { runner, hasScript: () => true });
  }

  // Finished work asks nobody about a protected file any more: the merge and the door read the change and ask the person
  // in the day's one question (decision 0066). Their reader still sees the old path of a renamed file.
  it.each(PROTECTED)("finds %s renamed for the day's question, also with rename detection on", async (from, to) => {
    const result = await finish(from, to);
    expect(result.action).toBe("accepted");
    expect(listAttentionItems({ status: "open" }).filter((item) => item.kind === "decision")).toEqual([]);
    const files = await readChangedFiles(async (args) => realGit(args), base, git("rev-parse", "HEAD"));
    expect(protectedEffects(files!, diffHardStopPaths).map(({ key }) => key)).toEqual([`protected:${from}`]);
  });

  it("accepts a rename of an unprotected file", async () => {
    const result = await finish(...UNPROTECTED);
    expect(result.action).toBe("accepted");
  });
});
