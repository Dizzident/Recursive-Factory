/**
 * Reads GitHub Actions on rf/integration and the default branch of every project with a stored connection, without
 * Claude, and queues one fix task per failing test set (docs/architecture/flows.md, "CI watch"). Read-only: every
 * request is a GET. Excerpts, log download addresses and headers are never logged.
 */
import { randomUUID } from "node:crypto";

import { buildCiExcerpt, failureKey, notRunReason } from "@/lib/ci-watch/excerpts";
import type { FailedJobInput } from "@/lib/ci-watch/excerpts";
import { CI_CONCLUSIONS, ciRunUrl, readCiState, SHA, writeCiBranch } from "@/lib/ci-watch/state";
import type { CiBranchState, CiConclusion, CiNotRun } from "@/lib/ci-watch/state";
import { downloadGithubJobLog, fetchGithubJobNotes, fetchGithubRunJobs, fetchGithubWorkflowRuns } from "@/lib/github";
import type { GithubWorkflowJob, GithubWorkflowRunSummary, ResolveHost } from "@/lib/github";
import { SAFE_BRANCH_NAME } from "@/lib/git-runtime";
import { INTEGRATION_BRANCH } from "@/lib/integration-state";
import { getLogger, serializeError } from "@/lib/logging/logger";
import {
  CI_WATCH_SOURCE,
  createImprovementTaskFromPlaybook,
  findGithubAuthorizationForProject,
  getImprovementTask,
  getParentRepositoryByProjectId,
  getProjectById,
  listAllProjects,
  listImprovementTasks,
  patchImprovementTask,
  readMetadataValue,
  writeMetadataValue
} from "@/lib/mock-db";
import type { ImprovementTask } from "@/lib/types";

const logger = getLogger("ci-watch");

const CURSOR_KEY = "ci_watch_cursor";
export const CI_TASK_PRIORITY = 95;
const PASS_DEADLINE_MS = 60_000;
const MAX_PROJECTS_PER_PASS = 20;
const MAX_LOGS_PER_PASS = 6;
const MAX_LOGS_PER_RUN = 3;
const MAX_LOG_BYTES = 20 * 1024 * 1024;
const MAX_LOG_BYTES_PER_PASS = 2 * MAX_LOG_BYTES;
const LOG_TAIL_BYTES = 512 * 1024;
const RUNS_PER_BRANCH = 50;
const MAX_NOTES = 10;
/** A run with more failed jobs than this is never said not to have run: each needs its own note read. */
const MAX_ANNOTATED_JOBS = 10;
/** How many runs without steps of one workflow are passed over to find the last one that ran. */
const MAX_NOT_STARTED = 5;
const NOT_STARTED_NOTE = "The job was not started";
const NOTE_PREFIX = "CI note:";
const ROOT_NOTE =
  "CI runs the tests as root in the image, so a failure where code switches to the project's user (`process.getuid() === 0`) does not reproduce as the project's user. See AGENTS.md (writing tests) and tests/temp.ts.";

export interface CiWatchDeps {
  deadlineMs?: number;
  resolveHost?: ResolveHost;
}

export interface CiWatchResult {
  projects: number;
  queued: number;
  noted: number;
  /** Red runs left unreported in this pass because a job log could not be read. */
  unknown: number;
}

interface Pass {
  requestId: string;
  deadline: number;
  logs: number;
  logBytes: number;
  queued: number;
  noted: number;
  unknown: number;
  resolveHost?: ResolveHost;
  /** Job lists by run id and notes by job id, so that each is read once in a pass. */
  jobs: Map<number, JobList>;
  notes: Map<number, string[]>;
  /** Work on runs that did not start, done after every project's own reports so that it takes nothing from them. */
  later: Array<{ projectId: string; work: () => Promise<void> }>;
}

type JobList = Extract<Awaited<ReturnType<typeof fetchGithubRunJobs>>, { ok: true }>;

interface Repo {
  projectId: string;
  accessToken: string;
  owner: string;
  name: string;
}

class StopProject extends Error {}

function checkTime(pass: Pass): void {
  if (Date.now() >= pass.deadline) throw new StopProject("deadline");
}

function ciTasks(projectId: string): ImprovementTask[] {
  return listImprovementTasks("all").filter((task) => task.sourceSessionId === CI_WATCH_SOURCE && task.projectId === projectId);
}

const isOpen = (task: ImprovementTask) => task.status !== "deployed" && task.status !== "rejected";

/** Notes go to the stored task only; the brief of a session already running is not changed. */
function addNote(task: ImprovementTask, note: string): boolean {
  if (task.reflectionText.split("\n").filter((line) => line.startsWith(NOTE_PREFIX)).length >= MAX_NOTES) return false;
  patchImprovementTask(task.id, { reflectionText: `${task.reflectionText}\n${NOTE_PREFIX} ${note}` });
  return true;
}

/** The runs that say pass or fail, newest first; cancelled and skipped runs change nothing. */
function eligibleRuns(repo: Repo, branch: string, runs: GithubWorkflowRunSummary[]): GithubWorkflowRunSummary[] {
  const own = `${repo.owner}/${repo.name}`.toLowerCase();
  return runs
    .filter(
      (run) =>
        run.event === "push" &&
        run.branch === branch &&
        run.headRepository.toLowerCase() === own &&
        CI_CONCLUSIONS.includes(run.conclusion as CiConclusion) &&
        SHA.test(run.headSha) &&
        Number.isSafeInteger(run.id) &&
        run.id > 0 &&
        Number.isFinite(Date.parse(run.createdAt))
    )
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id);
}

function newestPerWorkflow(runs: GithubWorkflowRunSummary[]): GithubWorkflowRunSummary[] {
  const seen = new Set<number>();
  return runs.filter((run) => !seen.has(run.workflowId) && Boolean(seen.add(run.workflowId)));
}

const failedJobs = (jobs: GithubWorkflowJob[]) => jobs.filter((job) => job.conclusion === "failure" || job.conclusion === "timed_out" || job.conclusion === "startup_failure");

/** True only when the whole job list is here and every failed job in it lists no step at all. */
function startedNothing(listed: JobList): boolean {
  const failed = failedJobs(listed.jobs);
  return listed.complete && failed.length > 0 && failed.every((job) => job.stepCount === 0);
}

/** A run's jobs, read once in a pass. Undefined when they cannot be read. */
async function readJobs(repo: Repo, pass: Pass, branch: string, runId: number): Promise<JobList | undefined> {
  const known = pass.jobs.get(runId);
  if (known) return known;
  checkTime(pass);
  const listed = await fetchGithubRunJobs({ ...repo, runId });
  if (!listed.ok) {
    logger.warn("ci jobs unreadable", { requestId: pass.requestId, projectId: repo.projectId, branch, runId, reason: listed.reason, rateLimited: Boolean(listed.rateLimited) });
    if (listed.rateLimited) throw new StopProject("rate_limited");
    return undefined;
  }
  pass.jobs.set(runId, listed);
  return listed;
}

/** GitHub's note that it did not start the jobs, only when every failed job carries it. */
async function notStartedNote(repo: Repo, pass: Pass, jobs: GithubWorkflowJob[]): Promise<string | undefined> {
  if (jobs.length > MAX_ANNOTATED_JOBS) return undefined;
  let first: string | undefined;
  for (const job of jobs) {
    let notes = pass.notes.get(job.id);
    if (!notes) {
      checkTime(pass);
      notes = await fetchGithubJobNotes({ ...repo, jobId: job.id });
      pass.notes.set(job.id, notes);
    }
    const note = notes.find((message) => message.startsWith(NOT_STARTED_NOTE));
    if (note === undefined) return undefined;
    first ??= note;
  }
  return first;
}

/** `retry` and `unknown` (a job log that cannot be read) leave the run unreported, to be tried again. */
type Report = "done" | "retry" | "unknown";

/** Reads what failed and queues or notes a task. */
async function reportFailure(repo: Repo, pass: Pass, branch: string, run: GithubWorkflowRunSummary): Promise<Report> {
  const context = { requestId: pass.requestId, projectId: repo.projectId, branch, runId: run.id };
  const listed = await readJobs(repo, pass, branch, run.id);
  if (!listed) return "retry";
  const failed = failedJobs(listed.jobs);
  // A job without steps ran nothing and has no log: asking for one must not hold the report back.
  const logged = new Set(failed.slice(0, MAX_LOGS_PER_RUN).filter((job) => job.stepCount !== 0));
  if (pass.logs + logged.size > MAX_LOGS_PER_PASS) throw new StopProject("log_limit");
  const jobs: FailedJobInput[] = [];
  for (const job of failed) {
    if (!logged.has(job)) {
      jobs.push({ name: job.name, failedSteps: job.failedSteps });
      continue;
    }
    checkTime(pass);
    pass.logs += 1;
    const log = await downloadGithubJobLog({
      ...repo,
      jobId: job.id,
      maxBytes: Math.min(MAX_LOG_BYTES, MAX_LOG_BYTES_PER_PASS - pass.logBytes),
      tailBytes: LOG_TAIL_BYTES,
      resolveHost: pass.resolveHost
    });
    if (!log.ok) {
      logger.warn("ci job log unreadable", {
        ...context,
        jobId: job.id,
        result: "unknown",
        errorName: log.errorName,
        errorCode: log.errorCode,
        reason: log.reason,
        rateLimited: Boolean(log.rateLimited)
      });
      if (log.rateLimited) {
        pass.unknown += 1;
        throw new StopProject("rate_limited");
      }
      return "unknown";
    }
    pass.logBytes += log.bytes;
    jobs.push({ name: job.name, failedSteps: job.failedSteps, log: log.text, truncated: log.bytes > LOG_TAIL_BYTES });
  }

  // The project may have been deleted while GitHub was answering.
  if (!getProjectById(repo.projectId)) return "retry";
  const excerpt = buildCiExcerpt({ workflow: run.name, conclusion: run.conclusion!, jobs });
  const key = failureKey(branch, excerpt.failing);
  const url = ciRunUrl(repo.owner, repo.name, run.id);
  const label = `ci-key:${key}`;
  let existing = ciTasks(repo.projectId)
    .filter((task) => task.labels?.includes(label))
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
  if (existing?.mergedIntoTaskId) existing = getImprovementTask(existing.mergedIntoTaskId) ?? existing;
  if (existing && isOpen(existing)) {
    if (addNote(existing, `the same failures at commit ${run.headSha}: ${url}`)) pass.noted += 1;
    return "done";
  }
  // A deployed or rejected task answers for the runs that came before it was closed.
  if (existing && Date.parse(run.createdAt) <= Date.parse(existing.updatedAt)) return "done";
  const task = createImprovementTaskFromPlaybook({
    projectId: repo.projectId,
    title: `Fix failing CI on ${branch} (${key.slice(0, 8)})`,
    detail: "CI watch: GitHub Actions reported this failure. No model read the run before this task was queued.",
    recommendation: [
      `CI failed on ${branch}. Make it pass again.`,
      `Run: ${url}`,
      `CI target: ${branch}`,
      `Commit: ${run.headSha}`,
      ROOT_NOTE,
      "",
      excerpt.marked
    ].join("\n"),
    labels: ["ci-watch", label, `ci-branch:${branch}`],
    priority: CI_TASK_PRIORITY,
    triageKept: true
  });
  if (task) {
    pass.queued += 1;
    logger.info("ci fix task queued", { ...context, taskId: task.id });
  }
  return "done";
}

async function watchBranch(repo: Repo, pass: Pass, branch: string): Promise<void> {
  checkTime(pass);
  const result = await fetchGithubWorkflowRuns({ ...repo, branch, status: "completed", event: "push", limit: RUNS_PER_BRANCH });
  if (!result.ok) {
    logger.warn("ci runs unreadable", { requestId: pass.requestId, projectId: repo.projectId, branch, reason: result.reason, rateLimited: Boolean(result.rateLimited) });
    if (result.rateLimited) throw new StopProject("rate_limited");
    return;
  }
  const runs = eligibleRuns(repo, branch, result.runs);
  const judged = newestPerWorkflow(runs);
  if (!judged.length || !getProjectById(repo.projectId)) return;
  const red = judged.filter((run) => run.conclusion !== "success");
  const shown = red[0] ?? judged[0];
  const previous = readCiState(repo.projectId)[branch];
  const entry: CiBranchState = {
    conclusion: shown.conclusion as CiConclusion,
    sha: shown.headSha,
    runId: shown.id,
    at: shown.createdAt,
    reported: previous?.reported ?? [],
    notRun: red.some((run) => run.id === previous?.notRun?.runId && run.attempt === previous.notRun.attempt) ? previous?.notRun : undefined
  };
  writeCiBranch(repo.projectId, branch, entry);
  if (!red.length && previous && previous.conclusion !== "success") {
    for (const task of ciTasks(repo.projectId).filter((task) => isOpen(task) && task.labels?.includes(`ci-branch:${branch}`))) {
      addNote(task, `CI passed again on ${branch} at commit ${shown.headSha}: ${ciRunUrl(repo.owner, repo.name, shown.id)}`);
    }
  }
  const commitKey = (run: GithubWorkflowRunSummary) => `${run.workflowId}:${run.headSha}`;
  // A run that started nothing answers for itself only: a later run or attempt of the commit that fails is still news.
  const ownKey = (run: GithubWorkflowRunSummary) => `${commitKey(run)}:notrun:${run.id}:${run.attempt}`;
  const isReported = (run: GithubWorkflowRunSummary) => entry.reported.includes(commitKey(run)) || entry.reported.includes(ownKey(run));
  const report = async (run: GithubWorkflowRunSummary) => {
    const outcome = await reportFailure(repo, pass, branch, run);
    if (outcome === "unknown") pass.unknown += 1;
    if (outcome !== "done" || !getProjectById(repo.projectId)) return;
    const listed = pass.jobs.get(run.id);
    entry.reported = [...entry.reported, listed && startedNothing(listed) ? ownKey(run) : commitKey(run)];
    writeCiBranch(repo.projectId, branch, entry);
  };
  for (const run of red) {
    if (!isReported(run)) await report(run);
  }
  if (red.length) pass.later.push({ projectId: repo.projectId, work: () => lookBehind(repo, pass, branch, { runs, red, entry, isReported, report }) });
}

/**
 * Only adds to what watchBranch did: the label for a red run that did not start, and the reports of the failures behind
 * it, back to the newest run of the workflow that ran.
 */
async function lookBehind(
  repo: Repo,
  pass: Pass,
  branch: string,
  input: {
    runs: GithubWorkflowRunSummary[];
    red: GithubWorkflowRunSummary[];
    entry: CiBranchState;
    isReported: (run: GithubWorkflowRunSummary) => boolean;
    report: (run: GithubWorkflowRunSummary) => Promise<void>;
  }
): Promise<void> {
  const { runs, red, entry, isReported, report } = input;
  if (!getProjectById(repo.projectId)) return;
  let notRun: CiNotRun | undefined;
  for (const run of red) {
    const listed = await readJobs(repo, pass, branch, run.id);
    if (!listed || !startedNothing(listed)) continue;
    if (!notRun) {
      const note = await notStartedNote(repo, pass, failedJobs(listed.jobs));
      if (note !== undefined) notRun = { sha: run.headSha, runId: run.id, attempt: run.attempt, at: run.createdAt, reason: notRunReason(note) };
    }
    let withoutSteps = 1;
    for (const older of runs.filter((other) => other.workflowId === run.workflowId).slice(1)) {
      if (older.conclusion === "success") break;
      const jobs = await readJobs(repo, pass, branch, older.id);
      const empty = jobs && startedNothing(jobs) ? failedJobs(jobs.jobs) : undefined;
      if (empty && ++withoutSteps > MAX_NOT_STARTED) break;
      // Without GitHub's note a run with no steps may be a real fault: it is reported and the search goes on.
      if (!isReported(older) && (!empty || (await notStartedNote(repo, pass, empty)) === undefined)) await report(older);
      if (!empty) break;
    }
  }
  if (!getProjectById(repo.projectId)) return;
  entry.notRun = notRun;
  writeCiBranch(repo.projectId, branch, entry);
}

/** The repository to read and the connection to read it with: only the project's own. */
function watchedRepo(projectId: string): (Repo & { branches: string[] }) | undefined {
  const parent = getParentRepositoryByProjectId(projectId);
  if (!parent) return undefined;
  const authorization = findGithubAuthorizationForProject(projectId);
  if (!authorization) {
    logger.warn("ci watch skipped: no stored GitHub connection can read the repository", { projectId });
    return undefined;
  }
  return {
    projectId,
    accessToken: authorization.accessToken,
    owner: parent.githubOrg,
    name: parent.githubRepoName,
    branches: [...new Set([INTEGRATION_BRANCH, parent.defaultBranch])].filter((branch) => SAFE_BRANCH_NAME.test(branch))
  };
}

/** One bounded pass. Projects take turns: the next pass starts after the last one this pass reached. */
export async function runCiWatch(deps: CiWatchDeps = {}): Promise<CiWatchResult> {
  const pass: Pass = {
    requestId: randomUUID(),
    deadline: Date.now() + (deps.deadlineMs ?? PASS_DEADLINE_MS),
    logs: 0,
    logBytes: 0,
    queued: 0,
    noted: 0,
    unknown: 0,
    resolveHost: deps.resolveHost,
    jobs: new Map(),
    notes: new Map(),
    later: []
  };
  const ids = listAllProjects().map((project) => project.id).sort();
  const cursor = readMetadataValue(CURSOR_KEY) ?? "";
  const ordered = [...ids.filter((id) => id > cursor), ...ids.filter((id) => id <= cursor)];
  let projects = 0;
  for (const projectId of ordered) {
    if (projects >= MAX_PROJECTS_PER_PASS || Date.now() >= pass.deadline) break;
    try {
      const repo = watchedRepo(projectId);
      if (repo) {
        projects += 1;
        for (const branch of repo.branches) await watchBranch(repo, pass, branch);
      }
    } catch (error) {
      if (!(error instanceof StopProject)) {
        logger.error("ci watch failed for a project", { requestId: pass.requestId, projectId, ...serializeError(error) });
      } else {
        logger.warn("ci watch stopped early for a project", { requestId: pass.requestId, projectId, reason: error.message });
        // Cut off by what earlier projects used: leave the cursor, so that it goes first next time.
        if (error.message !== "rate_limited" && projects > 1) break;
      }
    }
    writeMetadataValue(CURSOR_KEY, projectId);
  }
  for (const { projectId, work } of pass.later) {
    try {
      await work();
    } catch (error) {
      if (error instanceof StopProject) logger.warn("ci watch stopped early for a project", { requestId: pass.requestId, projectId, reason: error.message });
      else logger.error("ci watch failed for a project", { requestId: pass.requestId, projectId, ...serializeError(error) });
    }
  }
  const result = { projects, queued: pass.queued, noted: pass.noted, unknown: pass.unknown };
  logger.info("ci watch pass", { requestId: pass.requestId, ...result });
  return result;
}
