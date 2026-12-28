/**
 * Merging into rf/integration with real git. This file: lint after a merge, hand-backs after a person's retry and a squash-merged rf/integration. The rest: tests/integration-branch.test.ts and tests/integration-branch-merge-settings.test.ts.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadPolicy } from "@/lib/autonomy/policy-store";
import type { CheckoutRunner } from "@/lib/autonomy/finished-work";
import { enqueueIntegration, integrationWorktreePath, MAX_INTEGRATION_RETRIES } from "@/lib/integration";
import { getProjectIntegrationState } from "@/lib/integration-state";
import { getLogger } from "@/lib/logging/logger";
import { getSessionById, getSystemSettings, listAttentionItems, listAutopilotAudit, patchSession, recordClaudeUsage } from "@/lib/mock-db";
import { PROJECT } from "./autonomy-helpers";
import { shared, defaultBranch, REAL_GIT, git, runIntegration, setupRepo, branchWith, acceptedSession, fakeRunner, startAgent, deps, startEachTestWithItsOwnCodeRoot } from "./integration-branch-helpers";

startEachTestWithItsOwnCodeRoot();

describe("lint after a merge (it-593)", REAL_GIT, () => {
  const SECRET = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
  const onlyLint = (_cwd: string, name: string) => name === "lint";

  function queued() {
    const repo = setupRepo();
    branchWith(repo, "rf/session-a", "a.txt", "from a\n");
    const id = acceptedSession("rf/session-a");
    enqueueIntegration(id);
    return id;
  }
  const worktree = () => integrationWorktreePath(getSystemSettings().sourceCodeRoot, PROJECT);

  it("merges when lint passes, and says so", async () => {
    const id = queued();
    const fake = fakeRunner();
    expect(await runIntegration(PROJECT, deps({ runner: fake.runner }))).toMatchObject([{ sessionId: id, result: "merged" }]);
    expect(fake.calls).toContain("npm run lint");
    expect(listAutopilotAudit(PROJECT).some((entry) => entry.outcome?.includes("type check, lint check and tests passed"))).toBe(true);
  });

  it("merges a project without a lint script and does not claim lint ran", async () => {
    const id = queued();
    const fake = fakeRunner({ lint: { status: 1 } });
    expect(await runIntegration(PROJECT, deps({ runner: fake.runner, hasScript: (_cwd: string, name: string) => name !== "lint" }))).toMatchObject([{ sessionId: id, result: "merged" }]);
    expect(fake.calls).not.toContain("npm run lint");
    expect(listAutopilotAudit(PROJECT).some((entry) => entry.outcome?.includes("lint check"))).toBe(false);
  });

  it.each([
    ["fails", { status: 1, output: `a.ts 1:1 error ${SECRET}` }, "a.ts 1:1 error"],
    ["times out", { status: null, timedOut: true }, "Timed out after 5 minutes."]
  ])("undoes the merge and hands it back when lint %s, redacted", async (_name, lint, shown) => {
    const id = queued();
    expect(await runIntegration(PROJECT, deps({ runner: fakeRunner({ lint }).runner, hasScript: onlyLint }))).toMatchObject([{ sessionId: id, result: "checks_failed" }]);
    expect(git(worktree(), "ls-files", "a.txt")).toBe("");
    const sent = JSON.stringify(startAgent.mock.calls);
    expect(sent).toContain("The lint check failed");
    expect(sent).toContain(shown);
    expect(sent).not.toContain(SECRET);
    expect(JSON.stringify([getSessionById(id)?.integrationState, listAttentionItems({}), listAutopilotAudit(PROJECT)])).not.toContain(SECRET);
  });

  it.each([
    ["passing", { status: 0 }, "merged"],
    ["failing", { status: 1, output: "a.ts 1:1 error no-undef" }, "checks_failed"],
    ["timed-out", { status: null, timedOut: true }, "checks_failed"]
  ] as const)("logs when a %s check started and ended, without its output", async (_name, lint, result) => {
    queued();
    const prototype = Object.getPrototypeOf(getLogger("integration")) as ReturnType<typeof getLogger>;
    const info = vi.spyOn(prototype, "info");
    const warn = vi.spyOn(prototype, "warn");
    const fake = fakeRunner({ lint });
    const niceness: unknown[] = [];
    const runner: CheckoutRunner = (input) => (niceness.push(input.niceness), fake.runner(input));
    expect(await runIntegration(PROJECT, deps({ runner, hasScript: onlyLint }))).toMatchObject([{ result }]);

    const logged = (spy: typeof info, message: string) => spy.mock.calls.filter(([name]) => name === message).map(([, fields]) => fields as Record<string, unknown>);
    const [started] = logged(info, "integration checks started");
    const [finished] = logged(info, "integration checks finished");
    expect(started).toMatchObject({ projectId: PROJECT, check: "lint check", startedAt: expect.any(String) });
    const exitStatus = lint.status;
    expect(finished).toMatchObject({ projectId: PROJECT, check: "lint check", startedAt: started!.startedAt, exitStatus, timedOut: "timedOut" in lint });
    expect(finished!.durationMs).toBe(Date.parse(finished!.endedAt as string) - Date.parse(finished!.startedAt as string));
    expect(logged(warn, "integration checks failed")).toEqual(result === "merged" ? [] : [finished]);
    expect(JSON.stringify([started, finished])).not.toContain("no-undef");
    // The integration checks run at the app's own priority.
    expect(niceness.filter((value) => value !== undefined)).toEqual([]);
    info.mockRestore();
    warn.mockRestore();
  });

  it.each([
    ["timeout", { status: null, timedOut: true }, true],
    ["failure", { status: 1, output: "a.ts 1:1 error" }, false]
  ] as const)("explains a busy host only for a %s hand-back that has one", async (_name, lint, noted) => {
    const id = queued();
    await runIntegration(PROJECT, deps({ runner: fakeRunner({ lint }).runner, hasScript: onlyLint }));
    const sent = JSON.stringify(startAgent.mock.calls);
    expect(sent.includes("This check did not pass and gave no result.")).toBe(noted);
    expect(getSessionById(id)?.integrationState?.message?.split("\n")[0]).toBe("The lint check failed after merging with the other accepted work.");
  });

  it("keeps a secret out of the attention item when the retries are used up", async () => {
    const id = queued();
    patchSession(id, { integrationState: { ...getSessionById(id)!.integrationState!, attempts: MAX_INTEGRATION_RETRIES } });
    await runIntegration(PROJECT, deps({ runner: fakeRunner({ lint: { status: 1, output: `a.ts 1:1 error ${SECRET}` } }).runner, hasScript: onlyLint }));
    const items = listAttentionItems({ status: "open" }).filter((item) => item.title.includes(id));
    expect(items[0].detail).toContain("The lint check failed");
    expect(JSON.stringify([items, getSessionById(id)?.integrationState])).not.toContain(SECRET);
  });
});

describe("hand-backs after a person's retry, with real git", REAL_GIT, () => {
  /** An accepted branch that conflicts with the default branch, so it is handed back. */
  function conflicting() {
    const repo = setupRepo();
    branchWith(repo, "rf/session-a", "shared.txt", "a\n");
    branchWith(repo, "rf/session-b", "shared.txt", "b\n");
    const a = acceptedSession("rf/session-a");
    const b = acceptedSession("rf/session-b");
    enqueueIntegration(a);
    enqueueIntegration(b);
    patchSession(b, { integrationState: { ...getSessionById(b)!.integrationState!, queuedAt: "2030-01-01T00:00:02.000Z" } });
    return b;
  }

  const overBudget = () => recordClaudeUsage({ projectId: PROJECT, source: "session", refId: "s-cost", costUsd: 100_000 });

  it("start no agent once the spend budget is used up", async () => {
    const b = conflicting();
    enqueueIntegration(b, { resetAttempts: true });
    overBudget();
    const outcomes = await runIntegration(PROJECT, deps({ runner: fakeRunner().runner }));
    expect(outcomes.at(-1)).toMatchObject({ sessionId: b, result: "escalated" });
    expect(startAgent).not.toHaveBeenCalled();
    expect(getSessionById(b)).toMatchObject({ status: "completed", integrationState: { status: "escalated", attempts: 0 } });
    expect(getSessionById(b)?.integrationState?.message).toContain("limit");
  });

  it("count the agents already working against the budget", async () => {
    const repo = setupRepo();
    for (const name of ["a", "b", "c"]) branchWith(repo, `rf/session-${name}`, "shared.txt", `${name}\n`);
    const [a, b, c] = ["a", "b", "c"].map((name) => acceptedSession(`rf/session-${name}`));
    enqueueIntegration(a);
    await runIntegration(PROJECT, deps({ runner: fakeRunner().runner }));
    [b, c].forEach((id) => enqueueIntegration(id, { resetAttempts: true }));
    // Room for one more session, not for two.
    recordClaudeUsage({ projectId: PROJECT, source: "session", refId: "s-cost", costUsd: loadPolicy(PROJECT).rules.spend.dailyUsd * 0.4 });
    const outcomes = await runIntegration(PROJECT, deps({ runner: fakeRunner().runner }));
    expect(outcomes.map((outcome) => outcome.result)).toEqual(["conflict", "escalated"]);
    expect(startAgent).toHaveBeenCalledTimes(1);
  });

  it("start the agent within the budget", async () => {
    const b = conflicting();
    enqueueIntegration(b, { resetAttempts: true });
    await runIntegration(PROJECT, deps({ runner: fakeRunner().runner }));
    expect(startAgent).toHaveBeenCalledTimes(1);
    expect(getSessionById(b)?.integrationState).toMatchObject({ status: "conflict", attempts: 1, retried: true });
  });
});

describe("a squash-merged rf/integration, with real git", REAL_GIT, () => {
  const PLAN = "IMPLEMENTATION_PLAN.md";
  const integration = () => integrationWorktreePath(getSystemSettings().sourceCodeRoot, PROJECT);
  const run = () => runIntegration(PROJECT, deps({ runner: fakeRunner().runner }));

  /** Commits the files on the default branch and publishes it as origin's. */
  function onDefault(repo: string, files: Record<string, string>, message = "on default") {
    for (const [file, content] of Object.entries(files)) writeFileSync(join(repo, file), content);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", message);
    git(repo, "update-ref", `refs/remotes/origin/${defaultBranch()}`, "HEAD");
  }

  function squash(repo: string) {
    git(repo, "merge", "--squash", "-q", "rf/integration");
    onDefault(repo, {}, "squashed");
  }

  /** Session a, which writes `files`, is merged into rf/integration. */
  async function integrated(files: Record<string, string>, base: Record<string, string> = {}) {
    const repo = setupRepo();
    if (Object.keys(base).length) onDefault(repo, base, "more base");
    git(repo, "checkout", "-q", "-b", "rf/session-a", defaultBranch());
    for (const [file, content] of Object.entries(files)) writeFileSync(join(repo, file), content);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "work a");
    git(repo, "checkout", "-q", defaultBranch());
    const a = acceptedSession("rf/session-a");
    enqueueIntegration(a);
    expect(await run()).toEqual([{ sessionId: a, result: "merged" }]);
    return { repo, a };
  }

  /** The next accepted session makes the app prepare rf/integration again; says whether it started over. */
  async function startsOver(repo: string): Promise<boolean> {
    // From the first commit, so that it merges cleanly whether or not the branch starts over.
    git(repo, "checkout", "-q", "-b", "rf/session-next", git(repo, "rev-list", "--max-parents=0", "HEAD"));
    writeFileSync(join(repo, "next.txt"), "next\n");
    git(repo, "add", "next.txt");
    git(repo, "commit", "-q", "-m", "next");
    git(repo, "checkout", "-q", defaultBranch());
    const next = acceptedSession("rf/session-next");
    enqueueIntegration(next);
    expect(await run()).toEqual([{ sessionId: next, result: "merged" }]);
    const reset = !git(integration(), "log", "--format=%s").includes("work a");
    if (reset) {
      expect(git(integration(), "rev-parse", "HEAD^1")).toBe(git(repo, "rev-parse", `origin/${defaultBranch()}`));
      expect(getProjectIntegrationState(PROJECT).mergedSessionIds).toEqual([next]);
    }
    return reset;
  }

  it("starts over after a squash merge", async () => {
    const { repo } = await integrated({ "a.txt": "from a\n" });
    squash(repo);
    expect(await startsOver(repo)).toBe(true);
  });

  it("starts over after a squash merge followed by unrelated commits", async () => {
    const { repo } = await integrated({ "a.txt": "from a\n" });
    squash(repo);
    onDefault(repo, { "other.txt": "later\n" });
    expect(await startsOver(repo)).toBe(true);
  });

  it("starts over when both added lines to the plan, by the union rule of the default branch", async () => {
    const { repo } = await integrated({ [PLAN]: "intro\nfrom a\n" }, { [PLAN]: "intro\n" });
    squash(repo);
    // The rule reaches the default branch only now: rf/integration does not have it.
    onDefault(repo, { ".gitattributes": `${PLAN} merge=union\n`, [PLAN]: "intro\nfrom a\nfrom main\n" });
    expect(await startsOver(repo)).toBe(true);
  });

  const union = { ".gitattributes": `${PLAN} merge=union\n` };

  it("keeps a branch whose deletion a union merge would swallow", async () => {
    const { repo } = await integrated({ [PLAN]: "keep\n" }, { ...union, [PLAN]: "keep\nobsolete\n" });
    onDefault(repo, { [PLAN]: "keep\nobsolete\nfrom main\n" });
    expect(await startsOver(repo)).toBe(false);
  });

  it.each([
    ["under both names", "*.log merge=union\n"],
    ["only under the new name", "new.log merge=union\n"]
  ])("keeps a branch whose removal a union merge would swallow after a rename, union %s", async (_label, attributes) => {
    const filler = Array.from({ length: 20 }, (_, index) => `entry ${index}\n`).join("");
    const { repo } = await integrated({ "old.log": filler }, { ".gitattributes": attributes, "old.log": `${filler}obsolete\n` });
    git(repo, "mv", "old.log", "new.log");
    onDefault(repo, { "new.log": `${filler}obsolete\nfrom main\n` });
    expect(await startsOver(repo)).toBe(false);
  });

  it("keeps a branch whose plan lines the default branch does not have", async () => {
    const { repo } = await integrated({ [PLAN]: "intro\nfrom a\n" }, { ...union, [PLAN]: "intro\n" });
    onDefault(repo, { [PLAN]: "intro\nfrom main\n" });
    expect(await startsOver(repo)).toBe(false);
  });

  it("keeps a partly squashed branch", async () => {
    const { repo } = await integrated({ "a.txt": "from a\n", "b.txt": "from a too\n" });
    onDefault(repo, { "a.txt": "from a\n" });
    expect(await startsOver(repo)).toBe(false);
  });

  it("keeps a branch whose squash merge was reverted", async () => {
    const { repo } = await integrated({ "a.txt": "from a\n" });
    squash(repo);
    git(repo, "revert", "--no-edit", "HEAD");
    git(repo, "update-ref", `refs/remotes/origin/${defaultBranch()}`, "HEAD");
    expect(await startsOver(repo)).toBe(false);
  });

  it("keeps a branch whose squashed work was edited afterwards", async () => {
    const { repo } = await integrated({ "a.txt": "from a\n" });
    squash(repo);
    onDefault(repo, { "a.txt": "edited on default\n" });
    expect(await startsOver(repo)).toBe(false);
  });

  it.each([
    ["merge driver", (repo: string) => git(repo, "config", "merge.forge.driver", "true")],
    ["graft", (repo: string) => {
      mkdirSync(join(repo, ".git", "info"), { recursive: true });
      writeFileSync(join(repo, ".git", "info", "grafts"), `${git(repo, "rev-parse", "HEAD")}\n`);
    }]
  ])("does not start over, nor merge, while a %s is set", async (_label, forge) => {
    const { repo } = await integrated({ "a.txt": "from a\n" });
    squash(repo);
    onDefault(repo, { "other.txt": "later\n" });
    forge(repo);
    const head = git(integration(), "rev-parse", "HEAD");
    branchWith(repo, "rf/session-next", "next.txt", "next\n");
    const next = acceptedSession("rf/session-next");
    enqueueIntegration(next);
    expect(await run()).toMatchObject([{ sessionId: next, result: "refused" }]);
    expect(git(integration(), "rev-parse", "HEAD")).toBe(head);
  });
});
