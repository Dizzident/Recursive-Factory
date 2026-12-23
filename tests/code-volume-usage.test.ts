import { chmodSync, linkSync, mkdirSync, symlinkSync, writeFileSync, existsSync, lstatSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { measureCodeVolume } from "@/lib/maintenance/code-volume-usage";
import { FOLDER_SIZE_CATEGORIES, parseFolderSizes, sizeProjectFolders } from "@/lib/project-files";
import { resolveProjectUnixIdentity } from "@/lib/project-user-runtime";
import { makePassableTempDir } from "./temp";

const ID = "p-volume";
const MB = 1024 * 1024;
let codeRoot: string;
let homeRoot: string;

function file(path: string, bytes: number): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, Buffer.alloc(bytes, 1));
  return path;
}

const inProject = (path: string) => join(codeRoot, ID, path);
const home = () => resolveProjectUnixIdentity(ID).homeDir;

beforeEach(() => {
  codeRoot = makePassableTempDir("rf-vol-code-");
  homeRoot = makePassableTempDir("rf-vol-home-");
  vi.stubEnv("RF_SOURCE_CODE_ROOT", codeRoot);
  vi.stubEnv("RF_USER_HOME_ROOT", homeRoot);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** A file of `bytes` is counted as at least that, plus a little for the folders around it. */
function near(actual: number, bytes: number) {
  expect(actual).toBeGreaterThanOrEqual(bytes);
  expect(actual).toBeLessThan(bytes + MB / 2);
}

describe("code volume usage", () => {
  it("counts each category, nested node_modules included", async () => {
    file(inProject("worktrees/s-1/node_modules/a/index.js"), MB);
    file(inProject("worktrees/s-2/packages/x/node_modules/b"), MB);
    file(inProject("worktrees/s-1/src/a.ts"), 3 * MB);
    file(inProject("repo/a"), 4 * MB);
    file(inProject("integration/node_modules/a"), MB);
    file(inProject("trash/old/node_modules/a"), 6 * MB);
    file(inProject("plan-checkouts/abc/a"), 7 * MB);
    file(inProject("exports/a"), 8 * MB);
    file(join(home(), ".cache/a"), 9 * MB);

    const usage = await measureCodeVolume([ID]);

    near(usage.totals.worktreeNodeModules.bytes, 2 * MB);
    near(usage.totals.worktreeOther.bytes, 3 * MB);
    near(usage.totals.sharedCheckouts.bytes, 5 * MB);
    near(usage.totals.trash.bytes, 6 * MB);
    near(usage.totals.planCheckouts.bytes, 7 * MB);
    near(usage.totals.otherProjectContent.bytes, 8 * MB);
    near(usage.totals.homes.bytes, 9 * MB);
    expect(Object.values(usage.totals).some((total) => total.partial)).toBe(false);
    expect(usage).toMatchObject({ projects: 1, partial: 0, failed: 0, notReached: 0, homesOnCodeFilesystem: true });
    expect(JSON.stringify(usage)).not.toContain("index.js");
  });

  it("does not follow links, at a folder of the project or below it", async () => {
    const outside = makePassableTempDir("rf-vol-outside-");
    file(join(outside, "big"), 5 * MB);
    mkdirSync(inProject("worktrees/s-1"), { recursive: true });
    symlinkSync(outside, inProject("worktrees/s-1/node_modules"));
    symlinkSync(outside, inProject("repo"));
    symlinkSync(outside, inProject("out"));

    const usage = await measureCodeVolume([ID]);

    for (const key of FOLDER_SIZE_CATEGORIES) expect(usage.totals[key].bytes, key).toBeLessThan(MB);
  });

  it("does not follow a link where the project's folder belongs, and says the figures are partial", async () => {
    const outside = makePassableTempDir("rf-vol-outside-");
    file(join(outside, "repo/big"), 5 * MB);
    symlinkSync(outside, join(codeRoot, ID));

    const usage = await measureCodeVolume([ID]);

    expect(usage.totals.sharedCheckouts).toEqual({ bytes: 0, partial: true });
    expect(usage.partial).toBe(1);
  });

  it("counts a file with two links once", async () => {
    const first = file(inProject("repo/a"), 4 * MB);
    mkdirSync(inProject("worktrees/s-1"), { recursive: true });
    linkSync(first, inProject("worktrees/s-1/a"));

    const { totals } = await measureCodeVolume([ID]);

    near(totals.sharedCheckouts.bytes + totals.worktreeOther.bytes, 4 * MB);
  });

  it("gives partial results at the entry cap and at the deadline", async () => {
    for (let index = 0; index < 20; index += 1) file(inProject(`worktrees/s-1/f${index}`), 4096);

    const capped = await measureCodeVolume([ID], { maxEntries: 5 });
    expect(capped.totals.worktreeOther.partial).toBe(true);
    expect(capped.totals.worktreeNodeModules.partial).toBe(true);
    expect(capped.totals.worktreeOther.bytes).toBeGreaterThan(0);
    expect(capped.totals.worktreeOther.bytes).toBeLessThan(20 * 4096);
    expect(capped.partial).toBe(1);

    const late = await measureCodeVolume([ID], { projectDeadlineMs: 0 });
    expect(late.totals.worktreeOther).toEqual({ bytes: 0, partial: true });
    expect(late.partial).toBe(1);
  });

  it("marks a folder it cannot read as partial", async () => {
    file(inProject("trash/a/b"), 4096);
    file(inProject("repo/a"), 4096);
    chmodSync(inProject("trash/a"), 0o000);
    try {
      const { totals } = await measureCodeVolume([ID]);
      expect(totals.trash.partial).toBe(true);
      expect(totals.sharedCheckouts.partial).toBe(false);
    } finally {
      chmodSync(inProject("trash/a"), 0o755);
    }
  });

  it("counts projects that failed or were not reached, and marks every total partial", async () => {
    mkdirSync(join(codeRoot, ID), { recursive: true });

    const failed = await measureCodeVolume([ID], { size: async () => Promise.reject(new Error("helper died")) });
    expect(failed).toMatchObject({ projects: 1, failed: 1 });
    expect(Object.values(failed.totals).every((total) => total.partial && total.bytes === 0)).toBe(true);

    const none = await measureCodeVolume([ID], { budgetMs: 0 });
    expect(none).toMatchObject({ projects: 1, notReached: 1 });
  });

  it("kills a helper that outlives its time limit and reports a failure", async () => {
    mkdirSync(join(codeRoot, ID), { recursive: true });
    const owner = resolveProjectUnixIdentity(ID);
    // A limit that far in the past makes the kill timer fire before the process can answer.
    const sizing = sizeProjectFolders(owner, { project: join(codeRoot, ID), home: owner.homeDir }, { deadlineMs: -5_000, maxEntries: 10 });
    await expect(sizing).rejects.toThrow("ETIMEDOUT");
  });

  it("accepts from the helper only the fixed categories with non-negative whole numbers", () => {
    const good = Object.fromEntries(FOLDER_SIZE_CATEGORIES.map((key) => [key, { bytes: 1, partial: false }]));
    expect(parseFolderSizes(JSON.stringify(good))).toEqual(good);
    const bad = [
      "",
      "null",
      "[]",
      JSON.stringify({ ...good, "/etc/passwd": { bytes: 1, partial: false } }),
      JSON.stringify({ ...good, trash: undefined }),
      ...[-1, 1.5, "1", null, 1e300].map((bytes) => JSON.stringify({ ...good, trash: { bytes, partial: false } })),
      JSON.stringify({ ...good, trash: { bytes: 1, partial: "a/path" } })
    ];
    for (const text of bad) expect(parseFolderSizes(text), text).toBeUndefined();
    const extra = parseFolderSizes(JSON.stringify({ ...good, trash: { bytes: 1, partial: false, name: "a/path" } }));
    expect(extra?.trash).toEqual({ bytes: 1, partial: false });
  });

  it("creates nothing for a project without a folder or a home", async () => {
    const usage = await measureCodeVolume(["p-absent"]);
    expect(usage).toMatchObject({ projects: 0, failed: 0 });
    expect(existsSync(join(codeRoot, "p-absent"))).toBe(false);
    expect(existsSync(resolveProjectUnixIdentity("p-absent").homeDir)).toBe(false);
    expect(lstatSync(homeRoot).isDirectory()).toBe(true);
  });

  it("leaves the app's event loop running, and shares a measurement already under way", async () => {
    file(inProject("repo/a"), 4096);
    let ticks = 0;
    const timer = setInterval(() => (ticks += 1), 1);
    try {
      const first = measureCodeVolume([ID]);
      expect(measureCodeVolume([ID])).toBe(first);
      await first;
      expect(ticks).toBeGreaterThan(0);
      expect(measureCodeVolume([ID])).not.toBe(first);
      await measureCodeVolume([ID]);
    } finally {
      clearInterval(timer);
    }
  });
});
