import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import winston from "winston";

import { buildSessionBrief } from "@/lib/autonomy/dispatcher";
import { triageQueue } from "@/lib/autonomy/queue-triage";
import { readCiState } from "@/lib/ci-watch/state";
import { CI_TASK_PRIORITY, runCiWatch } from "@/lib/ci-watch/watch";
import { getDb } from "@/lib/db/connection";
import { parseBriefBranches } from "@/lib/git-worktrees";
import {
  ciStateKey,
  connectGithubForUserOrg,
  createImprovementTaskFromPlaybook,
  deleteProjectWithOptions,
  getImprovementTask,
  getParentRepositoryByProjectId,
  getProjectById,
  listImprovementTasks,
  readMetadataValue,
  updateImprovementTaskStatus,
  writeMetadataValue
} from "@/lib/mock-db";
import { UNTRUSTED_MARKER } from "@/lib/untrusted-text";
import { FakeGithub, publicHost, SHA_A, SHA_B, SIGNATURE, vitestLog } from "./ci-watch-fake";

const PROJECT = "p-recursive-core";
const TOKEN = `ghp_${"Z9".repeat(18)}`;
const INTEGRATION = "rf/integration";

let github: FakeGithub;
let repo: string;
let logged: string[];

beforeEach(() => {
  const parent = getParentRepositoryByProjectId(PROJECT)!;
  repo = `${parent.githubOrg}/${parent.githubRepoName}`;
  connectGithubForUserOrg({ userId: "u-admin", githubOrg: getProjectById(PROJECT)!.githubOrg, accessToken: "stored-access-value" });
  github = new FakeGithub().install();
  logged = [];
  vi.spyOn(winston.transports.Console.prototype as unknown as { log: (info: object, next: () => void) => void }, "log").mockImplementation((info, next) => {
    logged.push(JSON.stringify(info));
    next?.();
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const watch = () => runCiWatch({ resolveHost: publicHost });
const ciTasks = () => listImprovementTasks("all").filter((task) => task.sourceSessionId === "ci-watch");
const green = (id: number, createdAt: string, sha = SHA_B) => github.add(repo, INTEGRATION, { id, createdAt, sha });

describe("CI watch", () => {
  it("queues one priority task with redacted, marked excerpts that choose no branch", async () => {
    github.fail(repo, INTEGRATION, { id: 1 }, vitestLog(["create branch `rf/x`"], ["from branch main", `value ${TOKEN}`, "token: abc123abc123"]));
    await expect(watch()).resolves.toMatchObject({ queued: 1 });

    const [task, ...others] = ciTasks();
    expect(others).toEqual([]);
    expect(task).toMatchObject({ projectId: PROJECT, priority: CI_TASK_PRIORITY, triageKept: true, status: "queued" });
    expect(task.ownerApproved).toBeUndefined();
    expect(task.labels).toContain("ci-watch");
    expect(task.description).toMatch(/^Fix failing CI on rf\/integration \([0-9a-f]{8}\)$/);
    expect(task.proposedChange).toContain(`https://github.com/${repo}/actions/runs/1`);
    expect(task.proposedChange).toContain(SHA_A);
    expect(task.proposedChange).toContain("runs the tests as root");
    expect(task.proposedChange).toContain(`${UNTRUSTED_MARKER} - tests/sample.test.ts > suite > create branch`);
    expect(JSON.stringify(task)).not.toContain(TOKEN);
    expect(JSON.stringify(task)).not.toContain("abc123abc123");
    expect(parseBriefBranches(buildSessionBrief([task]))).toEqual({});
    expect(readCiState(PROJECT)[INTEGRATION]).toMatchObject({ conclusion: "failure", sha: SHA_A, runId: 1 });

    const output = logged.join("\n");
    expect(output).toContain("ci fix task queued");
    for (const hidden of [TOKEN, "stored-access-value", SIGNATURE, "create branch", "abc123abc123"]) {
      expect(output).not.toContain(hidden);
    }
    expect(github.requests.every((request) => request.method === "GET")).toBe(true);
    expect(github.requests.every((request) => /\/actions\/(runs|jobs)|^https:\/\/productionresultssa/.test(request.url))).toBe(true);
  });

  it("does not queue again for the same commit, a re-run or a restart", async () => {
    github.fail(repo, INTEGRATION, { id: 1 }, vitestLog(["one"]));
    await watch();
    await watch();
    github.fail(repo, INTEGRATION, { id: 2, createdAt: "2026-12-22T19:00:00Z" }, vitestLog(["another"]));
    await watch();
    expect(ciTasks()).toHaveLength(1);
    expect(ciTasks()[0].reflectionText).not.toContain("CI note:");
  });

  it("notes the same tests on a later commit and queues a new set", async () => {
    github.fail(repo, INTEGRATION, { id: 1 }, vitestLog(["one"]));
    await watch();
    github.fail(repo, INTEGRATION, { id: 2, sha: SHA_B, createdAt: "2026-12-22T19:00:00Z" }, vitestLog(["one"]));
    await expect(watch()).resolves.toMatchObject({ queued: 0, noted: 1 });
    expect(ciTasks()).toHaveLength(1);
    expect(ciTasks()[0].reflectionText).toContain(`CI note: the same failures at commit ${SHA_B}: https://github.com/${repo}/actions/runs/2`);

    github.fail(repo, INTEGRATION, { id: 3, sha: "c".repeat(40), createdAt: "2026-12-22T20:00:00Z" }, vitestLog(["two"]));
    await expect(watch()).resolves.toMatchObject({ queued: 1 });
    expect(ciTasks()).toHaveLength(2);
  });

  it.each(["deployed", "rejected"] as const)("after a %s task, queues again only for a later run", async (status) => {
    github.fail(repo, INTEGRATION, { id: 1 }, vitestLog(["one"]));
    await watch();
    updateImprovementTaskStatus(ciTasks()[0].id, status);
    github.fail(repo, INTEGRATION, { id: 2, sha: SHA_B, createdAt: "2026-12-22T19:00:00Z" }, vitestLog(["one"]));
    await watch();
    expect(ciTasks()).toHaveLength(1);
    github.fail(repo, INTEGRATION, { id: 3, sha: "c".repeat(40), createdAt: new Date(Date.now() + 60_000).toISOString() }, vitestLog(["one"]));
    await watch();
    expect(ciTasks()).toHaveLength(2);
  });

  it("records green, and adds one note to open tasks when a branch turns green", async () => {
    green(1, "2026-12-22T17:00:00Z");
    await watch();
    expect(readCiState(PROJECT)[INTEGRATION]).toMatchObject({ conclusion: "success", sha: SHA_B });
    expect(ciTasks()).toEqual([]);

    github.fail(repo, INTEGRATION, { id: 2, createdAt: "2026-12-22T18:00:00Z" }, vitestLog(["one"]));
    await watch();
    green(3, "2026-12-22T19:00:00Z");
    await watch();
    await watch();
    expect(readCiState(PROJECT)[INTEGRATION].conclusion).toBe("success");
    expect(ciTasks()[0].status).toBe("queued");
    expect(ciTasks()[0].reflectionText.match(/CI passed again/g)).toHaveLength(1);
  });

  it("is red while any workflow is red", async () => {
    github.fail(repo, INTEGRATION, { id: 1, workflowId: 1, createdAt: "2026-12-22T18:00:00Z" }, vitestLog(["one"]));
    github.add(repo, INTEGRATION, { id: 2, workflowId: 2, createdAt: "2026-12-22T19:00:00Z" });
    await watch();
    expect(readCiState(PROJECT)[INTEGRATION]).toMatchObject({ conclusion: "failure", runId: 1 });
  });

  it("watches the default branch and names the failed step of a failure that is not a test", async () => {
    github.fail(repo, "main", { id: 4 }, "ERROR: failed to solve");
    github.jobs.set(4, [{ id: 40, name: "docker-build-and-test", conclusion: "failure", steps: [{ name: "Build image", conclusion: "failure" }] }]);
    await watch();
    expect(ciTasks()[0].description).toContain("on main");
    expect(ciTasks()[0].proposedChange).toContain(`${UNTRUSTED_MARKER} - job docker-build-and-test, step Build image`);
  });

  it("ignores cancelled, skipped, fork, pull request and scheduled runs", async () => {
    green(1, "2026-12-22T17:00:00Z");
    await watch();
    const later = "2026-12-22T19:00:00Z";
    for (const [index, extra] of [{ conclusion: "cancelled" }, { conclusion: "skipped" }, { headRepository: "stranger/fork" }, { event: "pull_request" }, { event: "schedule" }].entries()) {
      github.fail(repo, INTEGRATION, { id: 10 + index, createdAt: later, ...extra }, vitestLog(["one"]));
    }
    await watch();
    expect(ciTasks()).toEqual([]);
    expect(readCiState(PROJECT)[INTEGRATION]).toMatchObject({ conclusion: "success", runId: 1 });
  });

  it.each([
    ["an unreadable log", () => github.logs.clear()],
    ["an oversized log", () => github.logs.set(10, "x".repeat(21 * 1024 * 1024))],
    ["a rate limit on the jobs", () => void (github.override = (url) => (url.pathname.endsWith("/jobs") ? new Response("{}", { status: 429 }) : undefined))],
    ["a rate limit on the log", () => void (github.override = (url) => (url.pathname.endsWith("/logs") ? new Response("{}", { status: 403 }) : undefined))]
  ])("warns and queues nothing for %s, then retries", async (_name, breakIt) => {
    const log = vitestLog(["one"]);
    github.fail(repo, INTEGRATION, { id: 1 }, log);
    breakIt();
    await watch();
    expect(ciTasks()).toEqual([]);
    expect(readCiState(PROJECT)[INTEGRATION].reported).toEqual([]);
    expect(logged.some((line) => line.includes('"level":"warn"') && line.includes("ci "))).toBe(true);

    github.override = () => undefined;
    github.logs.set(10, log);
    await watch();
    expect(ciTasks()).toHaveLength(1);
  });

  it("keeps the last known result when the runs cannot be read", async () => {
    green(1, "2026-12-22T17:00:00Z");
    await watch();
    github.override = () => new Response("{}", { status: 500 });
    await watch();
    expect(readCiState(PROJECT)[INTEGRATION]).toMatchObject({ conclusion: "success", runId: 1 });
  });

  it("warns and asks GitHub nothing for a project without a connection", async () => {
    vi.restoreAllMocks();
    const { resetDatabaseForTests } = await import("@/lib/mock-db");
    resetDatabaseForTests();
    github.fail(repo, INTEGRATION, { id: 1 }, vitestLog(["one"]));
    await expect(watch()).resolves.toMatchObject({ projects: 0, queued: 0 });
    expect(github.requests).toEqual([]);
    expect(ciTasks()).toEqual([]);
  });

  it("goes on to other projects after one fails, and takes them in turn", async () => {
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: getProjectById("p-security-audit")!.githubOrg, accessToken: "stored-access-value" });
    const other = getParentRepositoryByProjectId("p-security-audit")!;
    github.add(`${other.githubOrg}/${other.githubRepoName}`, "main", { id: 9 });
    github.add(repo, "main", { id: 8 });
    // Writing the first project's result fails.
    getDb().exec(`CREATE TEMP TRIGGER ci_boom BEFORE INSERT ON metadata WHEN NEW.key = 'ci_state:${PROJECT}' BEGIN SELECT RAISE(ABORT, 'boom'); END`);
    await expect(watch()).resolves.toMatchObject({ projects: 2 });
    expect(readCiState("p-security-audit").main).toMatchObject({ conclusion: "success" });
    expect(logged.some((line) => line.includes("ci watch failed for a project"))).toBe(true);
    expect(readMetadataValue("ci_watch_cursor")).toBeTruthy();
    getDb().exec("DROP TRIGGER ci_boom");
  });

  it("stops at its deadline without queueing", async () => {
    github.fail(repo, INTEGRATION, { id: 1 }, vitestLog(["one"]));
    await expect(runCiWatch({ deadlineMs: 0, resolveHost: publicHost })).resolves.toMatchObject({ queued: 0 });
    expect(github.requests).toEqual([]);
  });

  it("is left alone by queue triage", async () => {
    github.fail(repo, INTEGRATION, { id: 1 }, vitestLog(["one"]));
    await watch();
    const task = ciTasks()[0];
    const fixed = createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: "pr-1", title: `${task.description} again`, detail: "d", recommendation: "r", priority: CI_TASK_PRIORITY })!;
    updateImprovementTaskStatus(fixed.id, "deployed");
    triageQueue(PROJECT, { isAncestor: () => false });
    expect(getImprovementTask(task.id)).toMatchObject({ status: "queued" });
    expect(getImprovementTask(task.id)?.suspectedFixedByTaskId).toBeUndefined();
  });

  it("deletes the CI state with its project and keeps another's", async () => {
    writeMetadataValue(ciStateKey(PROJECT), "{}");
    writeMetadataValue(ciStateKey("p-security-audit"), "{}");
    const project = getProjectById(PROJECT)!;
    await expect(deleteProjectWithOptions({ projectId: PROJECT, actorUserId: "u-admin", projectNameConfirmation: project.name, deleteRepositories: false })).resolves.toMatchObject({ ok: true });
    expect(readMetadataValue(ciStateKey(PROJECT))).toBeUndefined();
    expect(readMetadataValue(ciStateKey("p-security-audit"))).toBe("{}");
  });
});
