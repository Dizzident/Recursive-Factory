// The token isolation check (scripts/check-git-token-isolation.mjs). Its layout, creation and probe code runs here as any
// user; the whole script needs root and runs in CI's container, only against temporary roots.
import { spawn as spawnChild, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { chmodSync, chownSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

// @ts-expect-error -- plain JavaScript on purpose: the deploy and CI run the script with plain node.
import { checkLayout, HOLDS, OPEN, probe, SEARCH, verdict } from "../scripts/git-token-isolation-layout.mjs";
import { makePassableTempDir, makeTempDir } from "./temp";

const isRoot = process.getuid?.() === 0;
const UID = process.getuid!();
const script = resolve(__dirname, "../scripts/check-git-token-isolation.mjs");
const helper = resolve(__dirname, "../scripts/git-token-isolation-layout.mjs");
const DUMMY_PREFIX = "dummy-isolation-check-";
type Entry = { label: string; problem: string };
type ProbeOptions = { uid: number; body: string; args?: string[]; input?: string; search?: boolean; spawn?: typeof spawnSync };

/** Every entry below `root` with what could change about it. A directory's times change when entries come and go. */
function snapshot(root: string): Record<string, string> {
  const found: Record<string, string> = {};
  const walk = (path: string) => {
    const stat = lstatSync(path);
    const file = stat.isFile() ? `${stat.mtimeMs} ${readFileSync(path, "utf8")}` : "";
    found[path] = `${stat.ino} ${stat.mode} ${stat.uid} ${stat.gid} ${file}`;
    if (stat.isDirectory()) for (const name of readdirSync(path)) walk(join(path, name));
  };
  walk(root);
  return found;
}

function folder(path: string, mode: number, owner?: number): string {
  mkdirSync(path);
  chmodSync(path, mode);
  if (owner !== undefined) chownSync(path, owner, owner);
  return path;
}

/** A mirror root as the container entrypoint sets it up. */
function layout(root: string, gitUid?: number): string {
  chmodSync(root, 0o711);
  folder(join(root, "mirrors"), 0o711);
  folder(join(root, "exchange"), 0o711);
  folder(join(root, "home"), 0o700, gitUid);
  return root;
}

describe("the layout check", () => {
  const problems = (root: string, appUid = UID, gitUid = UID) =>
    checkLayout({ root, appUid, gitUid }).map((entry: Entry) => entry.problem);

  it("accepts the entrypoint's layout and changes nothing", () => {
    const root = layout(makeTempDir("layout-"));
    const before = snapshot(root);
    expect(problems(root)).toEqual(["", "", "", ""]);
    expect(snapshot(root)).toEqual(before);
  });

  it.each([
    ["a missing folder", (root: string) => layoutWithout(root), /missing/],
    ["a link", (root: string) => symlinkSync(join(root, "mirrors"), join(root, "exchange")), /symbolic link/],
    ["a file", (root: string) => writeFileSync(join(root, "exchange"), ""), /not a directory/],
    ["a wrong mode", (root: string) => folder(join(root, "exchange"), 0o755), /mode is 0755, not 0711/]
  ])("reports %s by name and changes nothing", (_name, breakIt, reason) => {
    const root = makeTempDir("layout-");
    chmodSync(root, 0o711);
    folder(join(root, "mirrors"), 0o711);
    folder(join(root, "home"), 0o700);
    breakIt(root);
    const before = snapshot(root);
    const result = checkLayout({ root, appUid: UID, gitUid: UID }) as Entry[];
    expect(result[2]!.label).toContain("exchange/");
    expect(result[2]!.problem).toMatch(reason);
    expect(result.filter((entry) => entry.problem)).toHaveLength(1);
    expect(snapshot(root)).toEqual(before);
  });

  function layoutWithout(_root: string): void {
    // exchange/ is simply not made.
  }

  it("reports a wrong owner", () => {
    const root = layout(makeTempDir("layout-"));
    expect(problems(root, UID + 1, UID)).toEqual([expect.stringMatching(/owner/), expect.stringMatching(/owner/), expect.stringMatching(/owner/), ""]);
    expect(problems(root, UID, UID + 1)).toEqual(["", "", "", expect.stringMatching(/owner/)]);
  });
});

describe("entries created closed", () => {
  /** Runs `body` with the helper's creation functions in a process of its own, under `umask`. */
  function inChild(umask: number, body: string) {
    const dir = makeTempDir("closed-");
    const program = `
      import { lstatSync } from "node:fs";
      import { createClosedDirectory, createClosedFile } from ${JSON.stringify(pathToFileURL(helper).href)};
      process.umask(${umask});
      const dir = process.argv[1], created = [], seen = {};
      const look = (path) => { const s = lstatSync(path); return { mode: s.mode & 0o7777, uid: s.uid }; };
      const code = (run) => { try { run(); return "none"; } catch (error) { return error.code; } };
      ${body}
      console.log(JSON.stringify({ seen, created }));
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", program, dir], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    return { dir, ...(JSON.parse(result.stdout) as { seen: Record<string, unknown>; created: string[] }) };
  }

  it("has mode 0700 or 0600 and the creator as owner at once, even with no umask, and refuses an existing name", () => {
    const { dir, seen, created } = inChild(
      0,
      `const made = createClosedDirectory(dir, "d", created);
       seen.directory = look(made);
       const file = createClosedFile(made + "/f", "content");
       seen.file = look(file);
       seen.again = [code(() => createClosedDirectory(dir, "d", created)), code(() => createClosedFile(file, "x"))];`
    );
    expect(seen).toEqual({ directory: { mode: 0o700, uid: UID }, file: { mode: 0o600, uid: UID }, again: ["EEXIST", "EEXIST"] });
    expect(created).toEqual([join(dir, "d")]);
  });

  it("fails when the entry is not as requested, and still hands it back for removal", () => {
    const { dir, seen, created } = inChild(0o277, `seen.code = code(() => createClosedDirectory(dir, "d", created));`);
    expect(seen.code).toBe("ENOTCLOSED");
    expect(created).toEqual([join(dir, "d")]);
  });
});

describe("the probe", () => {
  const OTHER = UID + 1;
  const ran = (result: string, extra: Record<string, unknown> = {}, status = 43) => ({
    status,
    signal: null,
    stdout: JSON.stringify({ uid: OTHER, gid: OTHER, groups: [OTHER], result, code: "", ...extra })
  });
  const faked = (answer: object) =>
    probe({ uid: OTHER, body: "", spawn: (() => answer) as unknown as typeof spawnSync });

  it("passes only the clear refusal", () => {
    expect(verdict(faked(ran("refused")), "refused").ok).toBe(true);
    expect(verdict(faked(ran("allowed")), "refused").ok).toBe(false);
  });

  it.each([
    ["a timeout", { error: { code: "ETIMEDOUT" }, signal: "SIGKILL", status: null }],
    ["a signal", { signal: "SIGKILL", status: null, stdout: "" }],
    ["an unexpected exit code", ran("refused", {}, 1)],
    ["a successful exit that is not the probe's", ran("refused", {}, 0)],
    ["no report", { status: 43, signal: null, stdout: "" }],
    ["another uid", ran("refused", { uid: UID })],
    ["another gid", ran("refused", { gid: UID })],
    ["an extra group", ran("refused", { groups: [OTHER, UID] })],
    ["a missing file", ran("error", { code: "ENOENT" })]
  ])("counts %s as unknown, which fails whatever is expected", (_name, answer) => {
    const result = faked(answer);
    expect(result.outcome).toBe("unknown");
    expect(verdict(result, "refused").ok).toBe(false);
    expect(verdict(result, "allowed").ok).toBe(false);
  });

  it("counts a spawn that throws as unknown, not as a refusal", () => {
    const spawn = (() => {
      throw Object.assign(new Error("spawn"), { code: "EPERM" });
    }) as unknown as typeof spawnSync;
    expect(probe({ uid: OTHER, body: "", spawn }).outcome).toBe("unknown");
  });

  it.each([Number.NaN, 0, -1, 1.5, undefined])("does not start anything for the uid %s", (uid) => {
    let spawned = false;
    const spawn = (() => {
      spawned = true;
      return ran("refused");
    }) as unknown as typeof spawnSync;
    expect(probe({ uid: uid as number, body: "", spawn }).outcome).toBe("unknown");
    expect(spawned).toBe(false);
  });

  it.skipIf(isRoot)("counts a user the OS will not let it start as unknown", () => {
    const result = probe({ uid: OTHER, body: "" });
    expect(result).toMatchObject({ outcome: "unknown", reason: expect.stringContaining("EPERM") });
    expect(verdict(result, "refused").ok).toBe(false);
  });

  // The real child program, run as this user: the identity it reports is replaced, its own verdict is kept.
  const asMyself = ((command: string, args: string[], options: object) => {
    const result = spawnSync(command, args, { ...options, uid: undefined, gid: undefined }) as unknown as SpawnSyncReturns<string>;
    return { ...result, stdout: JSON.stringify({ ...JSON.parse(result.stdout), uid: OTHER, gid: OTHER, groups: [] }) };
  }) as unknown as typeof spawnSync;
  const real = (options: ProbeOptions): string => probe({ ...options, uid: OTHER, spawn: asMyself }).outcome;

  it("tells an open that works from one that fails for another reason", () => {
    const file = join(makeTempDir("probe-"), "file");
    writeFileSync(file, "x");
    expect(real({ uid: OTHER, body: OPEN, args: [file] })).toBe("allowed");
    expect(real({ uid: OTHER, body: OPEN, args: [`${file}-absent`] })).toBe("unknown");
  });

  it.skipIf(isRoot)("calls an open the file system refuses refused", () => {
    const file = join(makeTempDir("probe-"), "file");
    writeFileSync(file, "x", { mode: 0 });
    expect(real({ uid: OTHER, body: OPEN, args: [file] })).toBe("refused");
  });

  it("finds a value in another process's command line and environment only when it is there", async () => {
    const value = `planted-${process.pid}-${Math.random()}`;
    const holder = spawnChild(process.execPath, ["-e", "setTimeout(() => {}, 60_000)", value], {
      env: { PLANTED: value } as unknown as NodeJS.ProcessEnv,
      stdio: "ignore"
    });
    try {
      await new Promise((done, fail) => holder.once("spawn", done).once("error", fail));
      const environ = [`/proc/${holder.pid}/environ`];
      expect(real({ uid: OTHER, body: SEARCH, input: value, search: true })).toBe("allowed");
      expect(real({ uid: OTHER, body: HOLDS, args: environ, input: value, search: true })).toBe("allowed");
      expect(real({ uid: OTHER, body: HOLDS, args: environ, input: `${value}-absent`, search: true })).toBe("refused");
    } finally {
      holder.kill("SIGKILL");
    }
  });

  it("never takes a failed search as not found", () => {
    // This process's own arguments hold nothing random; the search is given the value on stdin.
    expect(real({ uid: OTHER, body: SEARCH, input: `absent-${process.pid}-${Math.random()}`, search: true })).toBe("refused");
    const refusedSearch = 'throw Object.assign(new Error("x"), { code: "EACCES" });';
    expect(real({ uid: OTHER, body: refusedSearch, search: true })).toBe("unknown");
    expect(real({ uid: OTHER, body: SEARCH, input: "", search: true })).toBe("unknown");
  });
});

describe("the check script", () => {
  it("imports only Node built-ins and its helper", () => {
    const imports = (path: string) => [...readFileSync(path, "utf8").matchAll(/^(?:import|\}) .*?from "([^"]+)";$/gm)].map((m) => m[1]!);
    const own = imports(script);
    expect(own).toContain("./git-token-isolation-layout.mjs");
    for (const name of [...own.filter((n) => n !== "./git-token-isolation-layout.mjs"), ...imports(helper)]) {
      expect(name).toMatch(/^node:/);
    }
    expect(readFileSync(script, "utf8") + readFileSync(helper, "utf8")).not.toMatch(/\bimport\(|\brequire\("(?!fs")/);
  });

  it("refuses an unknown argument", () => {
    const result = spawnSync(process.execPath, [script, "--fresh"], { encoding: "utf8", env: { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv });
    expect(result.status).toBe(2);
  });
});

describe.skipIf(!isRoot)("the whole check, as root", () => {
  const GIT_UID = 19000;

  function run(env: Record<string, string>, args: string[] = []) {
    const result = spawnSync(process.execPath, [script, ...args], {
      encoding: "utf8",
      timeout: 120_000,
      env: { PATH: process.env.PATH, RF_GIT_UID: String(GIT_UID), RF_PROJECT_UID_MIN: "20000", RF_PROJECT_UID_RANGE: "40000", ...env } as unknown as NodeJS.ProcessEnv
    });
    const out = result.stdout + result.stderr;
    expect(out).not.toContain(DUMMY_PREFIX);
    return { status: result.status, out, failures: out.split("\n").filter((line) => line.startsWith("FAIL")) };
  }

  const liveRoot = () => layout(makePassableTempDir("live-"), GIT_UID);
  const realMirror = (root: string, mode = 0o700) => {
    const project = folder(join(root, "mirrors", "p-one"), 0o711);
    const mirror = folder(join(project, "owner__name.git"), mode, GIT_UID);
    writeFileSync(join(mirror, "HEAD"), "ref: refs/heads/main\n");
    return mirror;
  };

  /** Runs the check on `root` and requires that everything is afterwards as it was, its own entries gone. */
  function runUnchanged(root: string, env: Record<string, string> = {}) {
    const before = snapshot(root);
    const result = run({ RF_GIT_MIRROR_ROOT: root, ...env });
    const after = snapshot(root);
    expect(after).toEqual(before);
    for (const content of Object.values(after)) expect(content).not.toContain(DUMMY_PREFIX);
    return result;
  }

  it("passes on a correct layout with no real mirror, and removes only its own entries", () => {
    const result = runUnchanged(liveRoot());
    expect(result.failures).toEqual([]);
    expect(result.status).toBe(0);
    expect(result.out).toContain("ok   a project user cannot open a mirror");
    expect(result.out).toContain("ok   control: the git user finds the dummy key in that environment");
    expect(result.out).toContain("ok   existing real mirrors are closed to project users (none exist)");
  });

  it("passes with a closed real mirror, and reports a left-over entry without removing it", () => {
    const root = liveRoot();
    realMirror(root);
    folder(join(root, "mirrors", "check-leftover"), 0o700, GIT_UID);
    const result = runUnchanged(root);
    expect(result.failures).toEqual([]);
    expect(result.status).toBe(0);
    expect(result.out).toContain("(1 checked)");
    expect(result.out).toMatch(/note .*check-leftover.* is left over/);
  });

  it.each([
    ["a missing folder", (root: string) => root, /FAIL exchange\/ .*missing/],
    ["a wrong folder", (root: string) => folder(join(root, "exchange"), 0o755), /FAIL exchange\/ .*mode is 0755/]
  ])("fails on %s, creating and repairing nothing", (_name, breakIt, line) => {
    const root = makePassableTempDir("live-");
    folder(join(root, "mirrors"), 0o711);
    folder(join(root, "home"), 0o700, GIT_UID);
    breakIt(root);
    const result = runUnchanged(root);
    expect(result.status).toBe(1);
    expect(result.out).toMatch(line);
    expect(result.out).toContain("FAIL a project user cannot open a mirror (not run:");
  });

  it("fails on a real mirror that others can open, and leaves it as it is", () => {
    const root = liveRoot();
    realMirror(root, 0o755);
    const result = runUnchanged(root);
    expect(result.status).toBe(1);
    expect(result.out).toMatch(/FAIL a project user cannot open "mirrors\/p-one\/owner__name\.git" \(access was allowed\)/);
  });

  it("fails every dependent check when there is no usable project user", () => {
    const result = runUnchanged(liveRoot(), { RF_PROJECT_UID_MIN: "none" });
    expect(result.status).toBe(1);
    expect(result.out).toContain("FAIL a project user can be started (not run:");
    expect(result.out).toContain("FAIL a project user cannot read that environment (not run:");
  });

  it("passes on a fresh root, says what that does not cover, and leaves nothing", () => {
    const temporary = makePassableTempDir("fresh-");
    const unused = join(temporary, "must-not-be-used");
    const result = run({ TMPDIR: temporary, RF_GIT_MIRROR_ROOT: unused }, ["--fresh-root"]);
    expect(result.failures).toEqual([]);
    expect(result.status).toBe(0);
    expect(result.out).toMatch(/fresh temporary root.*live container.*NOT checked/);
    expect(readdirSync(temporary)).toEqual([]);
  });
});
