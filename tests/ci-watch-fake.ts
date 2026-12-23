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

/** A Vitest failure report as a job log carries it: timestamps and colour codes included. */
export function vitestLog(tests: string[], errorLines: string[] = ["AssertionError: expected 1 to be 2"]): string {
  const rows = [
    "⎯⎯⎯⎯⎯⎯⎯ Failed Tests ⎯⎯⎯⎯⎯⎯⎯",
    "",
    ...tests.map((name) => `\u001b[41m\u001b[1m FAIL \u001b[22m\u001b[49m tests/sample.test.ts > suite > ${name}`),
    ...errorLines,
    " ❯ tests/sample.test.ts:12:3",
    "⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯",
    " Test Files  1 failed (1)"
  ];
  return rows.map((row) => `2026-12-22T18:26:00.1234567Z ${row}`).join("\n");
}
