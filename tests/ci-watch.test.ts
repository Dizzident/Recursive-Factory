import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import winston from "winston";

import { buildSessionBrief } from "@/lib/autonomy/dispatcher";
import { triageQueue } from "@/lib/autonomy/queue-triage";
import { readCiState, writeCiBranch } from "@/lib/ci-watch/state";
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
import { buildParallelSummary } from "@/lib/parallel/summary";
import { collectAppLogs } from "@/lib/playbooks/collectors/app-logs";
import type { CollectorContext } from "@/lib/playbooks/collectors/types";
import { UNTRUSTED_MARKER } from "@/lib/untrusted-text";
import { FakeGithub, publicHost, SHA_A, SHA_B, NOT_STARTED, SIGNATURE, vitestLog, vitestReport } from "./ci-watch-fake";
import { makeTempDir } from "./temp";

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
  it("is the only maker of tasks that says they come from it", () => {
    const files = ["lib", "app", "scripts"].flatMap((folder) => readdirSync(folder, { recursive: true, encoding: "utf8" }).map((file) => join(folder, file)));
    const makers = files.filter((file) => /\.(tsx?|mjs)$/.test(file) && /sourceSessionId: *(CI_WATCH_SOURCE|.ci-watch)/.test(readFileSync(file, "utf8")));
    expect(makers).toEqual(["lib/ci-watch/watch.ts"]);
  });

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
    expect(task.proposedChange).toContain(`${UNTRUSTED_MARKER} - [1] tests/sample.test.ts > suite > create branch`);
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

  it("carries the summaries in the task, and only notes it when a later run differs in timings and messages", async () => {
    const run = (ms: number, message: string) => vitestReport([{ file: "tests/sample.test.ts", ms: ms * 2, tests: [{ name: "one", ms, error: [message] }] }]);
    github.fail(repo, INTEGRATION, { id: 1 }, run(4100, "Error: first message"));
    await watch();
    const brief = ciTasks()[0].proposedChange;
    for (const line of ["Log 1: 1 failing test counted, runner's failed total 1, which matches.", "- 1 failure: see test [1]", "Slowest listed tests: [1] 4100 ms", "File of test [1], total: 8200 ms"]) {
      expect(brief).toContain(`${UNTRUSTED_MARKER} ${line}`);
    }
    expect(brief).not.toContain("Only the end of");

    github.fail(repo, INTEGRATION, { id: 2, sha: SHA_B, createdAt: "2026-12-22T19:00:00Z" }, run(5200, "Error: another message"));
    await expect(watch()).resolves.toMatchObject({ queued: 0, noted: 1 });
    expect(ciTasks()).toHaveLength(1);
    expect(ciTasks()[0].proposedChange).toBe(brief);
  });

  it("says in the task that only the end of a long log was read", async () => {
    github.fail(repo, INTEGRATION, { id: 1 }, `${"filler line\n".repeat(50_000)}${vitestLog(["one"])}`);
    await watch();
    expect(ciTasks()[0].proposedChange).toContain("Only the end of 1 log was read");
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
    expect(ciTasks()[0].proposedChange).toContain(`${UNTRUSTED_MARKER} - [1] job docker-build-and-test, step Build image`);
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

  const warnings = () => logged.map((line) => JSON.parse(line) as Record<string, unknown>).filter((entry) => entry.message === "ci job log unreadable");
  const THROWN = `thrown-text-marker ${TOKEN}`;

  /** The log request throws an error whose message must reach no log line. */
  function throwOnLog(): void {
    github.override = (url) => {
      if (url.pathname.endsWith("/logs")) throw Object.assign(new TypeError(THROWN), { code: "ECONNRESET" });
      return undefined;
    };
  }

  it("warns with the job id and error label, and none of the thrown text", async () => {
    github.fail(repo, INTEGRATION, { id: 1 }, vitestLog(["one"]));
    throwOnLog();
    await watch();

    const [warning, ...others] = warnings();
    expect(others).toEqual([]);
    expect(warning).toMatchObject({
      level: "warn",
      projectId: PROJECT,
      runId: 1,
      jobId: 10,
      result: "unknown",
      errorName: "TypeError",
      errorCode: "ECONNRESET",
      reason: "The log download failed.",
      rateLimited: false
    });
    for (const field of ["error", "error.message", "errorMessage", "stack"]) expect(warning).not.toHaveProperty([field]);
    expect(logged.join("\n")).not.toContain("thrown-text-marker");
    expect(logged.join("\n")).not.toContain(TOKEN);
  });

  it.each([
    ["an unreadable log", throwOnLog],
    ["a rate-limited log read", () => void (github.override = (url) => (url.pathname.endsWith("/logs") ? new Response("{}", { status: 429 }) : undefined))]
  ])("still reports the branch red for %s, counts it as unknown and retries", async (_name, breakIt) => {
    github.fail(repo, INTEGRATION, { id: 1 }, vitestLog(["one"]));
    breakIt();
    await expect(watch()).resolves.toMatchObject({ queued: 0, unknown: 1 });
    expect(readCiState(PROJECT)[INTEGRATION]).toMatchObject({ conclusion: "failure", runId: 1, reported: [] });
    expect(buildParallelSummary(PROJECT).ci.find((entry) => entry.branch === INTEGRATION)).toMatchObject({ passed: false });
    expect(logged.some((line) => line.includes('"ci watch pass"') && line.includes('"unknown":1'))).toBe(true);

    github.override = () => undefined;
    await expect(watch()).resolves.toMatchObject({ queued: 1, unknown: 0 });
  });

  it("gives the app-log summary neither the error label nor the thrown text", async () => {
    github.fail(repo, INTEGRATION, { id: 1 }, vitestLog(["one"]));
    throwOnLog();
    await watch();
    const [warning] = warnings();
    const now = new Date();
    const dir = makeTempDir("rf-ci-logs-");
    writeFileSync(join(dir, `app-${now.toISOString().slice(0, 10)}.log`), `${JSON.stringify({ ...warning, timestamp: now.toISOString() })}\n`);

    const output = await collectAppLogs({ project: { id: PROJECT }, playbook: { windowHours: 24 }, now } as unknown as CollectorContext, dir);
    expect(output).toContain("ci job log unreadable");
    for (const hidden of ["TypeError", "ECONNRESET", "thrown-text-marker", TOKEN]) expect(output).not.toContain(hidden);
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

describe("CI watch and runs whose jobs never started", () => {
  const state = () => readCiState(PROJECT)[INTEGRATION];
  const reads = (part: string) => github.requests.filter((request) => request.url.includes(part)).length;
  const at = (hour: number) => `2026-12-23T${hour}:00:00Z`;

  it("stays red, queues its task as before, and records that CI did not run, with the reason", async () => {
    github.notStarted(repo, INTEGRATION, { id: 1 });
    await expect(watch()).resolves.toMatchObject({ queued: 1 });
    expect(state()).toMatchObject({ conclusion: "failure", runId: 1, notRun: { runId: 1, sha: SHA_A, reason: NOT_STARTED } });
    expect(reads("/logs")).toBe(0);
    expect(logged.join("\n")).not.toContain("spending limit");
    expect(github.requests.every((request) => request.method === "GET")).toBe(true);
    expect(github.requests.find((request) => request.url.includes("/annotations"))).toMatchObject({
      url: `https://api.github.com/repos/${repo}/check-runs/10/annotations`,
      redirect: "error"
    });
  });

  it("reads the job list and each note once in a pass", async () => {
    github.notStarted(repo, INTEGRATION, { id: 1 });
    await watch();
    expect(reads("/runs/1/jobs")).toBe(1);
    expect(reads("/annotations")).toBe(1);
  });

  it("does not keep an earlier green result during a not-run run, and adds no passed-again note", async () => {
    green(1, at(10));
    await watch();
    github.notStarted(repo, INTEGRATION, { id: 2, createdAt: at(11) });
    await watch();
    expect(state()).toMatchObject({ conclusion: "failure", runId: 2, notRun: { runId: 2 } });
    expect(ciTasks()[0].reflectionText).not.toContain("CI passed again");
  });

  it("drops the label once a later run has run", async () => {
    github.notStarted(repo, INTEGRATION, { id: 1, createdAt: at(10) });
    await watch();
    green(2, at(11));
    await watch();
    expect(state()).toMatchObject({ conclusion: "success", runId: 2 });
    expect(state().notRun).toBeUndefined();
  });

  it("labels a run already reported before the label existed, without another task or note", async () => {
    writeCiBranch(PROJECT, INTEGRATION, { conclusion: "failure", sha: SHA_A, runId: 1, at: at(10), reported: [`1:${SHA_A}`] });
    github.notStarted(repo, INTEGRATION, { id: 1, createdAt: at(10) });
    await expect(watch()).resolves.toMatchObject({ queued: 0, noted: 0 });
    expect(state()).toMatchObject({ conclusion: "failure", notRun: { runId: 1 } });
    expect(ciTasks()).toEqual([]);
  });

  it("still queues the older real failure when a newer run did not start", async () => {
    github.fail(repo, INTEGRATION, { id: 1, createdAt: at(10) }, vitestLog(["one"]));
    github.notStarted(repo, INTEGRATION, { id: 2, sha: SHA_B, createdAt: at(11) });
    await expect(watch()).resolves.toMatchObject({ queued: 2 });
    expect(ciTasks().some((task) => task.proposedChange.includes("actions/runs/1\n") && task.proposedChange.includes("suite > one"))).toBe(true);
    await expect(watch()).resolves.toMatchObject({ queued: 0, noted: 0 });
  });

  it("queues the older real failure even on the same commit and after the newer run was recorded", async () => {
    github.notStarted(repo, INTEGRATION, { id: 2, createdAt: at(11) });
    await watch();
    github.fail(repo, INTEGRATION, { id: 1, createdAt: at(10) }, vitestLog(["one"]));
    await expect(watch()).resolves.toMatchObject({ queued: 1 });
  });

  it("reports a later real failure on the commit of a run that did not start", async () => {
    github.notStarted(repo, INTEGRATION, { id: 1, createdAt: at(10) });
    await watch();
    github.fail(repo, INTEGRATION, { id: 2, createdAt: at(11) }, vitestLog(["one"]));
    await expect(watch()).resolves.toMatchObject({ queued: 1 });
    expect(state().notRun).toBeUndefined();
  });

  it.each([
    ["is missing", () => github.annotations.delete(20)],
    ["says something else", () => github.annotations.set(20, ["Process completed with exit code 1."])],
    ["is refused", () => void (github.override = (url) => (url.pathname.endsWith("/annotations") ? new Response("{}", { status: 403 }) : undefined))]
  ])("claims nothing when the note %s, and still reads the older failure and the other branch", async (_name, breakIt) => {
    github.fail(repo, INTEGRATION, { id: 1, createdAt: at(10) }, vitestLog(["one"]));
    github.notStarted(repo, INTEGRATION, { id: 2, sha: SHA_B, createdAt: at(11) });
    github.add(repo, "main", { id: 3 });
    breakIt();
    await expect(watch()).resolves.toMatchObject({ queued: 2 });
    expect(state()).toMatchObject({ conclusion: "failure", runId: 2 });
    expect(state().notRun).toBeUndefined();
    expect(readCiState(PROJECT).main).toMatchObject({ conclusion: "success" });
  });

  const failedStep = [{ name: "Run tests", conclusion: "failure" }];
  const job = (id: number, steps?: Array<{ name: string; conclusion: string }>) => ({ id, name: `job-${id}`, conclusion: "failure", ...(steps ? { steps } : {}) });

  it.each([
    ["a job has steps, whatever its note says", [job(10, []), job(11, failedStep)]],
    ["GitHub sends no steps field", [job(10)]],
    ["there are no jobs", []],
    ["more than 10 jobs failed", Array.from({ length: 11 }, (_, index) => job(10 + index, []))],
    ["the job list is cut off", Array.from({ length: 50 }, (_, index) => ({ ...job(10 + index, []), conclusion: index ? "success" : "failure" }))]
  ])("does not say CI did not run when %s", async (_name, jobs) => {
    github.add(repo, INTEGRATION, { id: 1, conclusion: "failure" });
    github.jobs.set(1, jobs);
    for (const entry of jobs) {
      github.annotations.set(entry.id, [NOT_STARTED]);
      github.logs.set(entry.id, "boom");
    }
    await watch();
    expect(state()).toMatchObject({ conclusion: "failure" });
    expect(state().notRun).toBeUndefined();
    expect(ciTasks()).toHaveLength(1);
  });

  it("downloads no log for a job without steps in a mixed run", async () => {
    github.fail(repo, INTEGRATION, { id: 1 }, vitestLog(["one"]));
    github.jobs.set(1, [job(10, failedStep), job(11, [])]);
    await expect(watch()).resolves.toMatchObject({ queued: 1 });
    expect(reads("/jobs/10/logs")).toBe(1);
    expect(reads("/jobs/11/logs")).toBe(0);
  });

  it("needs the note on every failed job", async () => {
    github.notStarted(repo, INTEGRATION, { id: 1 });
    github.jobs.set(1, [job(10, []), job(11, [])]);
    await watch();
    expect(state().notRun).toBeUndefined();
    github.annotations.set(11, [NOT_STARTED]);
    await watch();
    expect(state().notRun).toMatchObject({ runId: 1 });
  });

  it("redacts and caps the reason, and uses a fixed one when a secret is named", async () => {
    github.notStarted(repo, INTEGRATION, { id: 1, createdAt: at(10) }, `${NOT_STARTED} \u001b[31m${TOKEN}\u0000 ${"x".repeat(500)}`);
    await watch();
    expect(state().notRun!.reason).toContain("[REDACTED]");
    expect(state().notRun!.reason).not.toContain(TOKEN);
    expect(state().notRun!.reason).not.toMatch(/\p{Cc}/u);
    expect(state().notRun!.reason.length).toBeLessThanOrEqual(200);

    github.notStarted(repo, INTEGRATION, { id: 2, createdAt: at(11) }, `${NOT_STARTED}: password: hunter2-hunter2`);
    await watch();
    expect(state().notRun).toMatchObject({ runId: 2, reason: "GitHub started no steps in the failed jobs." });
    expect(JSON.stringify(readCiState(PROJECT))).not.toContain("hunter2");
  });

  it("does not let one workflow that did not run hide another's real failure", async () => {
    github.fail(repo, INTEGRATION, { id: 1, workflowId: 1, createdAt: at(10) }, vitestLog(["one"]));
    github.notStarted(repo, INTEGRATION, { id: 2, workflowId: 2, sha: SHA_B, createdAt: at(11) });
    github.add(repo, INTEGRATION, { id: 3, workflowId: 3, createdAt: at(12) });
    await expect(watch()).resolves.toMatchObject({ queued: 2 });
    expect(state()).toMatchObject({ conclusion: "failure", notRun: { runId: 2 } });
  });

  it.each([
    [5, 2],
    [6, 1]
  ])("looks back past at most 5 runs that did not start (%i of them)", async (count, queued) => {
    github.fail(repo, INTEGRATION, { id: 1, createdAt: at(10) }, vitestLog(["one"]));
    for (let index = 0; index < count; index += 1) github.notStarted(repo, INTEGRATION, { id: 2 + index, sha: SHA_B, createdAt: at(11 + index) });
    await expect(watch()).resolves.toMatchObject({ queued });
  });

  it("stops looking back at a run that passed", async () => {
    github.fail(repo, INTEGRATION, { id: 1, createdAt: at(10) }, vitestLog(["one"]));
    green(2, at(11));
    github.notStarted(repo, INTEGRATION, { id: 3, createdAt: at(12) });
    await expect(watch()).resolves.toMatchObject({ queued: 1 });
    expect(reads("/runs/1/jobs")).toBe(0);
  });

  it("stays red and tries again when the jobs cannot be read", async () => {
    github.notStarted(repo, INTEGRATION, { id: 1 });
    github.override = (url) => (url.pathname.endsWith("/jobs") ? new Response("{}", { status: 500 }) : undefined);
    await watch();
    expect(state()).toMatchObject({ conclusion: "failure", reported: [] });
    expect(state().notRun).toBeUndefined();
    github.override = () => undefined;
    await expect(watch()).resolves.toMatchObject({ queued: 1 });
    expect(state().notRun).toMatchObject({ runId: 1 });
  });

  it("reports an older run without steps that carries no note, and goes on to the failure behind it", async () => {
    github.fail(repo, INTEGRATION, { id: 1, createdAt: at(10) }, vitestLog(["one"]));
    github.notStarted(repo, INTEGRATION, { id: 2, sha: "c".repeat(40), createdAt: at(11) }, null);
    github.jobs.set(2, [job(20, [])]);
    github.jobs.get(2)![0].name = "release";
    github.notStarted(repo, INTEGRATION, { id: 3, sha: SHA_B, createdAt: at(12) });
    await watch();
    const briefs = ciTasks().map((task) => `${task.proposedChange}\n${task.reflectionText}`).join("\n");
    expect(briefs).toContain("job release, step");
    expect(briefs).toContain("suite > one");
    await expect(watch()).resolves.toMatchObject({ queued: 0, noted: 0 });
  });

  it("asks for no more logs in a mixed run than the first three failed jobs", async () => {
    github.fail(repo, INTEGRATION, { id: 1 }, vitestLog(["one"]));
    github.jobs.set(1, [job(10, []), job(11, failedStep), job(12, failedStep), job(13, failedStep)]);
    github.logs.set(11, "boom");
    github.logs.set(12, "boom");
    await expect(watch()).resolves.toMatchObject({ queued: 1 });
    expect([10, 11, 12, 13].map((id) => reads(`/jobs/${id}/logs`))).toEqual([0, 1, 1, 0]);
  });

  it("spends the log budget on every branch's newest failure before an older one", async () => {
    github.fail(repo, INTEGRATION, { id: 1, createdAt: at(10) }, "x".repeat(19 * 1024 * 1024));
    github.jobs.set(1, [job(10, failedStep), job(11, failedStep), job(12, failedStep)]);
    github.logs.set(11, "x".repeat(19 * 1024 * 1024));
    github.logs.set(12, "x".repeat(5 * 1024 * 1024));
    github.notStarted(repo, INTEGRATION, { id: 2, sha: SHA_B, createdAt: at(11) });
    github.fail(repo, "main", { id: 4 }, "x".repeat(3 * 1024 * 1024));
    await watch();
    expect(ciTasks().some((task) => task.description.includes("on main"))).toBe(true);
  });

  it("reports a re-run of a run that did not start, and does not keep its old label", async () => {
    github.notStarted(repo, INTEGRATION, { id: 1 });
    await watch();
    github.runs.clear();
    github.fail(repo, INTEGRATION, { id: 1, attempt: 2 }, vitestLog(["one"]));
    github.override = (url) => (url.pathname.endsWith("/logs") ? new Response("{}", { status: 429 }) : undefined);
    await watch();
    expect(state().notRun).toBeUndefined();
    github.override = () => undefined;
    await expect(watch()).resolves.toMatchObject({ queued: 1 });
  });

  it("ignores a stored label that is not valid", () => {
    const valid = { conclusion: "failure", sha: SHA_A, runId: 1, at: at(10), reported: [] };
    writeMetadataValue(ciStateKey(PROJECT), JSON.stringify({ main: { ...valid, notRun: { sha: "x", runId: 1, attempt: 1, at: at(10), reason: "r" } } }));
    expect(readCiState(PROJECT).main.notRun).toBeUndefined();
    writeMetadataValue(ciStateKey(PROJECT), JSON.stringify({ main: { ...valid, notRun: { sha: SHA_A, runId: 1, attempt: 1, at: at(10), reason: `\u0000${"y".repeat(400)}` } } }));
    expect(readCiState(PROJECT).main.notRun!.reason).toBe("y".repeat(200));
  });
});
