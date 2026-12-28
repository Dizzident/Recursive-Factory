import { getPriority } from "node:os";

import { describe, expect, it } from "vitest";

import { runAsProjectUserAsync } from "@/lib/project-user-runtime";
import { PROJECT } from "./autonomy-helpers";
import { makePassableTempDir } from "./temp";

// `git` runs `nice`, which prints the value it was started at. Not an npm script: a host may change the nice value of a
// `node` process after it starts (an `ananicy-cpp` rule did, confirmed 2026-12-24), so the value is read at once.
const input = (cwd: string) => ({ projectId: PROJECT, cwd, command: "git", args: ["-c", "alias.priority=!nice", "priority"], timeoutMs: 60_000 });

// As root (CI) each child also switches to the project's user, so this is not skipped there.
describe("the priority a project command is started at", { timeout: 120_000 }, () => {
  it.each([
    ["the parent's without a niceness", undefined],
    ["5 higher", 5],
    ["19 higher, capped", 19]
  ])("is %s", async (_name, niceness) => {
    const parent = getPriority();
    const result = await runAsProjectUserAsync({ ...input(makePassableTempDir("rf-priority-")), ...(niceness === undefined ? {} : { niceness }) });
    expect(result).toMatchObject({ status: 0 });
    expect(Number(result.stdout.trim())).toBe(niceness === undefined ? parent : Math.min(19, parent + niceness));
  });

  it.each([-1, 20, 1.5, Number.NaN])("refuses a niceness of %s before anything is started", (niceness) => {
    expect(() => runAsProjectUserAsync({ ...input(process.cwd()), niceness })).toThrow(/niceness must be a whole number from 0 to 19/);
  });
});
