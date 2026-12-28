/**
 * The history a push publishes (`readHistory`, lib/must-ask/read.ts) is read only as what each object's id says, as the
 * changed files are (review of the join at 04ae269d): a forged object in place during the check must not hide a secret in
 * an earlier version of a file, nor make it look as if it was there before. Real git in a repository of the test's own.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

import { afterEach, describe, expect, it } from "vitest";

import { readHistory, type ReadGit } from "@/lib/must-ask/read";

import { makeTempDir, removeTempDirs } from "./temp";

const SECRET = 'export const KEY = "not-a-real-key";\n';
const CLEAN = "export const KEY = process.env.KEY;\n";

function repository(): { dir: string; run: (...args: string[]) => string; commit: (text: string) => string } {
  const dir = makeTempDir("rf-history-");
  const run = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args], { encoding: "utf8" }).trim();
  run("init", "-q");
  const commit = (text: string) => {
    writeFileSync(join(dir, "a.ts"), text);
    run("add", "a.ts");
    run("commit", "-q", "-m", "step");
    return run("rev-parse", "HEAD");
  };
  return { dir, run, commit };
}

/** Real git, except that the print of `forged` gives `text`: as git does for a forged loose object, without a word. */
const gitWith = (dir: string, forged?: { id: string; text: string }): ReadGit => async (args) => {
  if (forged && args.includes("cat-file") && args.some((arg) => arg.startsWith(forged.id))) return { status: 0, stdout: forged.text };
  try {
    return { status: 0, stdout: execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }) };
  } catch {
    return { status: 1, stdout: "" };
  }
};

/** Puts `bytes` in place of the loose object `id`, as an agent that can write the object store could. */
function forge(dir: string, run: (...args: string[]) => string, id: string, bytes: Buffer): void {
  const object = join(dir, run("rev-parse", "--git-path", "objects"), id.slice(0, 2), id.slice(2));
  chmodSync(object, 0o644);
  writeFileSync(object, deflateSync(Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])));
}

afterEach(() => removeTempDirs());

describe("the history a push publishes", () => {
  it("reads a secret put in and taken out again, and counts a version that is not what its id says as unread", async () => {
    const { dir, run, commit } = repository();
    const from = commit(CLEAN.replace("KEY;", "KEY ?? '';"));
    commit(SECRET);
    const to = commit(CLEAN);
    const secretBlob = run("rev-parse", `${to}~1:a.ts`);
    const read = await readHistory(gitWith(dir), from, to);
    expect(read?.versions.map(({ text }) => text)).toContain(SECRET);
    // The version that held the secret, printed as something harmless: the history could not be read, which asks.
    expect(await readHistory(gitWith(dir, { id: secretBlob, text: CLEAN }), from, to)).toBeUndefined();
  });

  it("counts what a file held before that is not what its id says as unread, so that a secret never looks old", async () => {
    const { dir, run, commit } = repository();
    const from = commit(CLEAN);
    const to = commit(SECRET);
    const beforeBlob = run("rev-parse", `${from}:a.ts`);
    expect((await readHistory(gitWith(dir), from, to))?.before.get("a.ts")).toBe(CLEAN);
    // The earlier version printed as if it had held the secret already.
    expect(await readHistory(gitWith(dir, { id: beforeBlob, text: SECRET }), from, to)).toBeUndefined();
  });

  it("takes no version that git's own check of the object stops, also bytes that are not text and cannot be checked again here", async () => {
    const { dir, run, commit } = repository();
    const from = commit(CLEAN.replace("KEY;", "KEY ?? '';"));
    commit(SECRET);
    const to = commit(CLEAN);
    forge(dir, run, run("rev-parse", `${to}~1:a.ts`), Buffer.from([0x65, 0xff, 0x0a]));
    expect(await readHistory(gitWith(dir), from, to)).toBeUndefined();
  });

  it("takes nothing a file held before that git's own check of the object stops", async () => {
    const { dir, run, commit } = repository();
    const from = commit(CLEAN);
    const to = commit(SECRET);
    forge(dir, run, run("rev-parse", `${from}:a.ts`), Buffer.from([0x65, 0xff, 0x0a]));
    expect(await readHistory(gitWith(dir), from, to)).toBeUndefined();
  });
});
