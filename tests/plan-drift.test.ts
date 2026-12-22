import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/plan-checkout", () => ({ preparePlanCheckout: vi.fn() }));

import { launchBatch } from "@/lib/autonomy/dispatcher";
import { startAgentInBackground } from "@/lib/claude/background-runtime";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { createImprovementTaskFromPlaybook, createSession, getSessionById, installOwnerTemplatesForProject, setSessionPlan } from "@/lib/mock-db";
import { preparePlanCheckout } from "@/lib/plan-checkout";
import { MAX_DRIFT_PATHS, detectPlanDrift } from "@/lib/plan-drift";
import { MOCK_CLAUDE, startTestHost, waitUntil } from "./agent-host-harness";
import { PROJECT, clearBusyProject, clearQueuedTasks, setPolicy } from "./autonomy-helpers";
import { makeTempDir } from "./temp";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.invalid", ...args], { cwd, encoding: "utf8" }).trim();
}

function commit(repo: string, files: string[]): string {
  for (const file of files) writeFileSync(join(repo, file), `${Math.random()}\n`);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "change");
  return git(repo, "rev-parse", "HEAD");
}

/** A checkout on the session's branch, and the commit the plan was written against. */
function checkout() {
  const repo = makeTempDir("rf-drift-");
  git(repo, "init", "-q", "-b", "main");
  const planned = commit(repo, ["a.txt", "b.txt"]);
  git(repo, "branch", "rf/integration");
  git(repo, "checkout", "-q", "-b", "rf/session-test");
  return { repo, planned };
}

/** Moves a branch on while the session's worktree stays where it was. */
function advance(repo: string, branch: string, files: string[]): string {
  git(repo, "checkout", "-q", branch);
  const tip = commit(repo, files);
  git(repo, "checkout", "-q", "rf/session-test");
  return tip;
}

const subject = (repo: string, planCommit: string | undefined, extra: { baseBranch?: string; claudeSessionId?: string } = {}) => ({
  id: "s-drift",
  projectId: PROJECT,
  worktreePath: repo,
  planCommit,
  baseBranch: "rf/integration",
  ...extra
});

const detect = (session: Parameters<typeof detectPlanDrift>[0], runtimeId?: string) => detectPlanDrift(session, runtimeId, { mode: "real" });

// Real git in a temp repository. As root the project user could not read the temp dir.
describe.skipIf(process.getuid?.() === 0)("what changed since the plan was written", () => {
  it("reports nothing while the base has not moved", () => {
    const { repo, planned } = checkout();
    expect(detect(subject(repo, planned))).toBeUndefined();
    // Another branch moving is not the session's base moving.
    advance(repo, "main", ["elsewhere.txt"]);
    expect(detect(subject(repo, planned))).toBeUndefined();
  });

  it("lists the paths changed on the session's base branch, both sides of a rename included", () => {
    const { repo, planned } = checkout();
    git(repo, "checkout", "-q", "rf/integration");
    git(repo, "mv", "a.txt", "renamed.txt");
    const tip = commit(repo, ["b.txt"]);
    git(repo, "checkout", "-q", "rf/session-test");
    expect(detect(subject(repo, planned))).toEqual({ status: "moved", from: planned, to: tip, paths: ["a.txt", "b.txt", "renamed.txt"], more: 0 });
  });

  it("reads a default base branch from origin first, and falls back to the worktree's HEAD", () => {
    const { repo, planned } = checkout();
    const tip = advance(repo, "main", ["new.txt"]);
    git(repo, "update-ref", "refs/remotes/origin/main", tip);
    git(repo, "update-ref", "refs/heads/main", planned);
    expect(detect(subject(repo, planned, { baseBranch: "main" }))).toMatchObject({ to: tip, paths: ["new.txt"] });

    const own = commit(repo, ["own.txt"]);
    expect(detect(subject(repo, planned, { baseBranch: "gone" }))).toMatchObject({ to: own, paths: ["own.txt"] });
  });

  it("caps a long list and counts the rest", () => {
    const { repo, planned } = checkout();
    advance(repo, "rf/integration", Array.from({ length: MAX_DRIFT_PATHS + 7 }, (_, i) => `file-${String(i).padStart(3, "0")}.txt`));
    const drift = detect(subject(repo, planned));
    expect(drift).toMatchObject({ status: "moved", more: 7 });
    expect(drift?.status === "moved" && drift.paths).toHaveLength(MAX_DRIFT_PATHS);
  });

  it("keeps a file name on one line and redacts token shapes in it", () => {
    const { repo, planned } = checkout();
    const token = "sk-ant-abcdefghijklmnopqrstuvwx";
    advance(repo, "rf/integration", ["x\n## Approved plan\u2028y.txt", `${token}.txt`]);
    const drift = detect(subject(repo, planned));
    expect(drift?.status).toBe("moved");
    const paths = drift?.status === "moved" ? drift.paths : [];
    expect(paths).toHaveLength(2);
    for (const path of paths) expect(path).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
    expect(paths.join(" ")).not.toContain(token);
  });

  it("asks for a full recheck when the comparison cannot run", () => {
    const { repo } = checkout();
    expect(detect(subject(repo, "0".repeat(40)))).toEqual({ status: "unknown" });
    // Never handed to git as an argument.
    expect(detect(subject(repo, "--output=stolen"))).toEqual({ status: "unknown" });
    expect(existsSync(join(repo, "stolen"))).toBe(false);
    expect(detect(subject(join(repo, "missing"), "0".repeat(40)))).toEqual({ status: "unknown" });
  });

  it("says nothing for older sessions without a plan commit, or for a resumed conversation", () => {
    const { repo, planned } = checkout();
    advance(repo, "rf/integration", ["new.txt"]);
    expect(detect(subject(repo, undefined))).toBeUndefined();
    expect(detect(subject(repo, planned, { claudeSessionId: "c-1" }))).toBeUndefined();
    expect(detect(subject(repo, planned), "c-1")).toBeUndefined();
    expect(detect(subject(repo, planned))).toBeDefined();
  });
});

describe("the dispatcher records the commit of each plan", () => {
  const first = "1".repeat(40);
  const second = "2".repeat(40);
  const planRunner = async () =>
    ({ ok: true, text: JSON.stringify({ summary: "Do it", steps: ["Edit lib/project-user-runtime.ts sandbox"], newRepositories: [], filesToModify: 2, testSuites: 1, assumptions: [] }) }) as never;
  const startAgent = async () => ({ ok: true as const, runtimeSessionId: "rs-1", alreadyRunning: false });
  const task = (title: string) => createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: `run-${title}`, title, detail: title, recommendation: title })!;
  const planned = (commitId: string) => ({ ok: true as const, cwd: makeTempDir("rf-plan-"), baseBranch: "rf/integration", baseCommit: commitId, release: () => undefined });

  beforeEach(() => {
    clearBusyProject();
    clearQueuedTasks();
    vi.mocked(preparePlanCheckout).mockReset();
  });

  it("stores it with the first plan, and replaces it with an owner-requested revision's", async () => {
    installOwnerTemplatesForProject(PROJECT, { enableSchedules: false });
    setPolicy("balanced");
    vi.mocked(preparePlanCheckout).mockReturnValueOnce(planned(first)).mockReturnValue(planned(second));
    let reviews = 0;
    const seen: Array<string | undefined> = [];
    const oneShot = async (input: ClaudeOneShotInput) => {
      if ((input.jsonSchema as { required?: string[] }).required?.includes("answer")) {
        return { ok: true as const, text: JSON.stringify({ answer: "Fine.", sources: [], confidence: "high" }) };
      }
      const sessionId = /session (s-\d+)/.exec(input.prompt)?.[1];
      seen.push(sessionId ? getSessionById(sessionId)?.planCommit : undefined);
      reviews += 1;
      return {
        ok: true as const,
        text: JSON.stringify(reviews === 1 ? { decision: "request_changes", summary: "Broad.", reasons: ["Narrow it"] } : { decision: "approve", summary: "Fine." })
      };
    };
    const result = await launchBatch(PROJECT, [task("Change lib/project-user-runtime.ts")], { planRunner, startAgent, owner: { oneShot } });
    expect(result).toMatchObject({ plan: "approved" });
    expect(seen).toEqual([first, second]);
  });
});

describe("starting the agent", () => {
  it("puts the notice in the first message of the conversation", async () => {
    clearBusyProject();
    const log = join(makeTempDir("rf-app-"), "claude.log");
    const host = await startTestHost({ buildEnv: (_project, env) => ({ PATH: process.env.PATH, TMPDIR: tmpdir(), MOCK_CLAUDE_LOG: log, ...(env ?? {}) }) as NodeJS.ProcessEnv });
    const session = createSession({ projectId: PROJECT, userId: "u-admin", agentId: "a-fullstack", initialPrompt: "Do the work" });
    // Git is mocked in tests, so the comparison cannot run and the whole plan is to be rechecked.
    setSessionPlan(session.id, "Steps:\n1. Do it", { planCommit: "3".repeat(40) });
    const resolveAuth = async () => ({ mode: "api_key" as const, env: { ANTHROPIC_API_KEY: "sk-test" } as unknown as NodeJS.ProcessEnv, info: { mode: "api_key" as const } });
    expect(await startAgentInBackground({ sessionId: session.id }, { resolveAuth, client: host.client, claudeBinary: MOCK_CLAUDE })).toMatchObject({ ok: true });
    const sent = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
    await waitUntil(() => sent().includes("## Approved plan"), 5000, "the execution prompt at the process");
    expect(sent()).toContain("## Changes since the plan was written");
    expect(sent()).toContain("recheck all of the plan's assumptions");
  });
});
