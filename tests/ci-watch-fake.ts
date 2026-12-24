/** A faked GitHub Actions API for the CI watch tests: no request leaves the process. */
import { vi } from "vitest";

export const SHA_A = "a".repeat(40);
export const SHA_B = "b".repeat(40);
export const LOG_HOST = "productionresultssa3.blob.core.windows.net";
export const SIGNATURE = "sig-should-never-be-logged";

export const NOT_STARTED = "The job was not started because recent account payments have failed or your spending limit needs to be increased";

export interface FakeRun {
  id: number;
  sha?: string;
  conclusion?: string;
  createdAt?: string;
  workflowId?: number;
  event?: string;
  headRepository?: string;
  attempt?: number;
}

export interface FakeRequest {
  method: string;
  url: string;
  authorization?: string;
  redirect?: string;
}

export class FakeGithub {
  /** Runs by `owner/repo:branch`. */
  runs = new Map<string, FakeRun[]>();
  jobs = new Map<number, Array<{ id: number; name: string; conclusion: string; steps?: Array<{ name: string; conclusion: string }> }>>();
  logs = new Map<number, string>();
  /** Annotation messages by job id. */
  annotations = new Map<number, string[]>();
  requests: FakeRequest[] = [];
  /** Answers a request in place of the fake. */
  override: (url: URL) => Response | undefined = () => undefined;

  install(): this {
    vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit = {}) => {
      const url = new URL(String(input));
      this.requests.push({
        method: init.method ?? "GET",
        url: url.href,
        authorization: (init.headers as Record<string, string> | undefined)?.Authorization,
        redirect: init.redirect
      });
      return this.override(url) ?? this.answer(url);
    });
    return this;
  }

  /** A red run with one failed job and its log. */
  fail(repo: string, branch: string, run: FakeRun, log: string): void {
    this.add(repo, branch, { conclusion: "failure", ...run });
    this.jobs.set(run.id, [{ id: run.id * 10, name: "docker-build-and-test", conclusion: "failure", steps: [{ name: "Run unit tests in container", conclusion: "failure" }] }]);
    this.logs.set(run.id * 10, log);
  }

  /** A red run whose jobs GitHub never started: no steps, no log, and its note. */
  notStarted(repo: string, branch: string, run: FakeRun, note: string | null = NOT_STARTED): void {
    this.add(repo, branch, { conclusion: "failure", ...run });
    this.jobs.set(run.id, [{ id: run.id * 10, name: "docker-build-and-test", conclusion: "failure", steps: [] }]);
    if (note !== null) this.annotations.set(run.id * 10, [note]);
  }

  add(repo: string, branch: string, run: FakeRun): void {
    const key = `${repo}:${branch}`;
    this.runs.set(key, [...(this.runs.get(key) ?? []), run]);
  }

  private answer(url: URL): Response {
    if (url.hostname === LOG_HOST) {
      return new Response(this.logs.get(Number(url.pathname.slice(1))) ?? "");
    }
    const notes = /^\/repos\/[^/]+\/[^/]+\/check-runs\/(\d+)\/annotations$/.exec(url.pathname);
    if (url.hostname === "api.github.com" && notes) {
      return Response.json((this.annotations.get(Number(notes[1])) ?? []).map((message) => ({ annotation_level: "failure", message })));
    }
    const match = /^\/repos\/([^/]+\/[^/]+)\/actions\/(.+)$/.exec(url.pathname);
    if (url.hostname !== "api.github.com" || !match) return new Response("{}", { status: 404 });
    const [, repo, path] = match;
    if (path === "runs") {
      const branch = url.searchParams.get("branch");
      return Response.json({
        workflow_runs: (this.runs.get(`${repo}:${branch}`) ?? []).map((run) => ({
          id: run.id,
          run_attempt: run.attempt ?? 1,
          workflow_id: run.workflowId ?? 1,
          name: "CI",
          status: "completed",
          conclusion: run.conclusion ?? "success",
          head_branch: branch,
          head_sha: run.sha ?? SHA_A,
          head_repository: { full_name: run.headRepository ?? repo },
          event: run.event ?? "push",
          created_at: run.createdAt ?? "2026-12-22T18:25:00Z",
          html_url: `https://github.com/${repo}/actions/runs/${run.id}`
        }))
      });
    }
    const jobs = /^runs\/(\d+)\/jobs$/.exec(path);
    if (jobs) return Response.json({ jobs: this.jobs.get(Number(jobs[1])) ?? [] });
    const log = /^jobs\/(\d+)\/logs$/.exec(path);
    if (log && this.logs.has(Number(log[1]))) {
      return new Response(null, { status: 302, headers: { location: `https://${LOG_HOST}/${log[1]}?sig=${SIGNATURE}` } });
    }
    return new Response("{}", { status: 404 });
  }
}

export const publicHost = async () => ["20.60.1.2"];

export interface FakeTest {
  name: string;
  ms?: number;
  /** A passing test is in the tree only. */
  passed?: boolean;
  error?: string[];
}

const stamp = (rows: string[]) => rows.map((row) => `2026-12-22T18:26:00.1234567Z ${row}`).join("\n");

/**
 * A report as Vitest 5.1 writes it without a terminal: per file a line with its total, the tree of its tests with their
 * durations, the failures, and the totals. Failures with the same `error` array share one block.
 */
export function vitestReport(files: Array<{ file: string; ms?: number; tests: FakeTest[] }>): string {
  const rows: string[] = [];
  const blocks = new Map<string[], string[]>();
  let failed = 0;
  for (const { file, ms, tests } of files) {
    const own = tests.filter((test) => !test.passed).length;
    failed += own;
    rows.push(` \u001b[31m❯\u001b[39m ${file} (${tests.length} tests${own ? ` | ${own} failed` : ""})${ms === undefined ? "" : ` ${ms}\u001b[2mms\u001b[22m`}`);
    rows.push(`   ❯ suite (${tests.length})`);
    for (const test of tests) {
      rows.push(`     ${test.passed ? "✓" : "×"} ${test.name}${test.ms === undefined ? "" : `\u001b[32m ${test.ms}\u001b[2mms\u001b[22m\u001b[39m`}`);
      if (test.passed) continue;
      const error = test.error ?? ["AssertionError: expected 1 to be 2"];
      blocks.set(error, [...(blocks.get(error) ?? []), `\u001b[41m\u001b[1m FAIL \u001b[22m\u001b[49m ${file} > suite > ${test.name}`]);
    }
  }
  rows.push("", `⎯⎯⎯⎯⎯⎯⎯ Failed Tests ${failed} ⎯⎯⎯⎯⎯⎯⎯`, "");
  for (const [error, names] of blocks) rows.push(...names, ...error, " ❯ tests/sample.test.ts:12:3", "⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯", "");
  rows.push(` Test Files  ${files.length} failed (${files.length})`, `      Tests  ${failed} failed (${failed})`);
  return stamp(rows);
}

/** One failing file whose tests share one error. */
export function vitestLog(tests: string[], errorLines: string[] = ["AssertionError: expected 1 to be 2"]): string {
  return vitestReport([{ file: "tests/sample.test.ts", tests: tests.map((name) => ({ name, error: errorLines })) }]);
}
