import { describe, expect, it } from "vitest";

import { enqueueBackgroundJob, processBootTimeIso, waitForBackgroundJobsForTests } from "@/lib/claude/background-jobs";

describe("background jobs", () => {
  it("runs at most two jobs at once and drains the queue", async () => {
    let running = 0;
    let peak = 0;
    const finished: string[] = [];
    const job = (key: string) => async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 10));
      running -= 1;
      finished.push(key);
    };

    for (const key of ["a", "b", "c", "d"]) {
      expect(enqueueBackgroundJob(key, job(key), { projectId: "p-x" })).toBe(true);
    }
    await waitForBackgroundJobsForTests();

    expect(peak).toBe(2);
    expect(finished.sort()).toEqual(["a", "b", "c", "d"]);
  });

  it("deduplicates by key and keeps going after a job throws", async () => {
    const results: string[] = [];
    expect(enqueueBackgroundJob("same", async () => {
      throw new Error("boom");
    }, { projectId: "p-x" })).toBe(true);
    expect(enqueueBackgroundJob("same", async () => {
      results.push("duplicate");
    }, { projectId: "p-x" })).toBe(false);
    expect(enqueueBackgroundJob("other", async () => {
      results.push("other");
    }, { projectId: "p-x" })).toBe(true);

    await waitForBackgroundJobsForTests();
    expect(results).toEqual(["other"]);
  });

  it("reports a boot time in the past", () => {
    expect(processBootTimeIso() < new Date().toISOString()).toBe(true);
  });
});
