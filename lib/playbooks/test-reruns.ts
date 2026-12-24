/**
 * The test results finished-work checks saw, per commit: one metadata value per project, no schema change. A commit that
 * both passed and failed is suspected flaky (the same code gave two answers). Deleted with the project.
 */
import { readMetadataValue, testRerunsKey, writeMetadataValue } from "@/lib/mock-db";

export const MAX_TEST_RUNS = 200;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

export interface TestRun {
  commit: string;
  result: "passed" | "failed";
  at: string;
  /** The run was stopped at its time limit. It counts as failed. */
  timedOut?: true;
}

export function readTestRuns(projectId: string): TestRun[] {
  let stored: unknown;
  try {
    stored = JSON.parse(readMetadataValue(testRerunsKey(projectId)) ?? "[]");
  } catch {
    return [];
  }
  return (Array.isArray(stored) ? stored : []).filter(
    (entry): entry is TestRun =>
      Boolean(entry) && typeof entry.commit === "string" && COMMIT.test(entry.commit) && (entry.result === "passed" || entry.result === "failed") && typeof entry.at === "string" && Number.isFinite(Date.parse(entry.at))
  );
}

/** Keeps the newest `MAX_TEST_RUNS`. A commit that is not a full git id is not recorded. */
export function recordTestRun(projectId: string, run: TestRun): void {
  if (!COMMIT.test(run.commit)) return;
  writeMetadataValue(testRerunsKey(projectId), JSON.stringify([...readTestRuns(projectId), run].slice(-MAX_TEST_RUNS)));
}

/** Commits with both results, the most recently run first. */
export function suspectedFlaky(projectId: string): Array<{ commit: string; passed: number; failed: number; lastAt: string }> {
  const commits = new Map<string, { commit: string; passed: number; failed: number; lastAt: string }>();
  for (const run of readTestRuns(projectId)) {
    const entry = commits.get(run.commit) ?? { commit: run.commit, passed: 0, failed: 0, lastAt: run.at };
    entry[run.result] += 1;
    if (run.at > entry.lastAt) entry.lastAt = run.at;
    commits.set(run.commit, entry);
  }
  return [...commits.values()].filter((entry) => entry.passed && entry.failed).sort((a, b) => b.lastAt.localeCompare(a.lastAt));
}
