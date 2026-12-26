import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveProjectUnixIdentity } from "@/lib/project-user-runtime";
import { makeTempDir } from "./temp";

// Changing owners needs root; the modes, which are what these tests check, are set by the real chmod.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, chownSync: () => undefined };
});

// A test cannot switch users, so the uid and gid a command was to run as are recorded and then dropped.
const chmodRuns = vi.hoisted(() => [] as Array<{ uid?: number; gid?: number }>);
const chownRuns = vi.hoisted(() => [] as string[][]);
const chmodFailure = vi.hoisted(() => ({ stderr: "" }));
// Every program started, with the environment it was given: without an `env` option that is the app's own.
const started = vi.hoisted(() => [] as Array<{ command: string; uid?: number; env: Record<string, string | undefined> }>);
const stubs = vi.hoisted(() => ({ path: "" }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const spawnSync = (command: string, args: string[], options: Record<string, unknown> = {}) => {
    const { uid, gid, ...rest } = options as { uid?: number; gid?: number; env?: Record<string, string | undefined> };
    const env = rest.env ?? process.env;
    started.push({ command, uid, env: { ...env } });
    if (command === "chown") {
      chownRuns.push(args);
    }
    if (command === "chmod") {
      chmodRuns.push({ uid, gid });
      if (chmodFailure.stderr) {
        return { status: 1, stdout: "", stderr: chmodFailure.stderr };
      }
    }
    // The runtime gives its commands a fixed PATH, so the stand-ins are put on it here.
    return actual.spawnSync(command, args, { ...rest, env: { ...env, PATH: `${stubs.path}:${env.PATH}` } as unknown as NodeJS.ProcessEnv });
  };
  // Only the hard-link check uses it: recorded, never run, and answered as a check that could not be done.
  const execFile = (command: string, _args: string[], options: { env?: Record<string, string | undefined> }, done: (error: Error, stdout: string) => void) => {
    started.push({ command, env: { ...(options.env ?? process.env) } });
    done(Object.assign(new Error("not run"), { code: "ENOENT" }), "");
  };
  return { ...actual, spawnSync, execFile };
});

const PROJECT_ID = "p-folder-modes";

/** All a system command is given (docs/security/policy.md §2): how to find programs, and plain messages. */
const SYSTEM_ENV = { PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" };
/** Made-up values, set only to show that they do not arrive. */
const APP_ONLY = {
  SESSION_SECRET: "fake-session",
  APP_ENCRYPTION_KEY: "fake-key",
  CLAUDE_CODE_OAUTH_TOKEN: "fake-claude",
  CLAUDE_CONFIG_DIR: "/fake-claude",
  ANTHROPIC_API_KEY: "fake-anthropic",
  RF_LEAK_MARK: "fake-rf"
};

let root: string;
let codeRoot: string;
let homeRoot: string;
let stubPath: string;

/** Stand-ins for the commands that need root. getent finds nothing, so users and groups are "created". */
function writeStubs(directory: string): void {
  for (const [name, status] of [["getent", 2], ["groupadd", 0], ["useradd", 0], ["chown", 0]] as const) {
    writeFileSync(join(directory, name), `#!/bin/sh\nexit ${status}\n`);
    chmodSync(join(directory, name), 0o755);
  }
}

function mode(path: string): number {
  return lstatSync(path).mode & 0o7777;
}

/** A checkout and a worktree as they look under the old modes: folders 775, files readable by everyone. */
function makeOpenProject(): string {
  const projectRoot = join(codeRoot, PROJECT_ID);
  for (const directory of ["", "repo", "repo/src", "worktrees", "worktrees/s-1"]) {
    mkdirSync(join(projectRoot, directory), { recursive: true });
    chmodSync(join(projectRoot, directory), 0o775);
  }
  for (const [file, fileMode] of [["repo/src/code.ts", 0o664], ["repo/run.sh", 0o775], ["worktrees/s-1/notes.md", 0o646]] as const) {
    writeFileSync(join(projectRoot, file), "x\n");
    chmodSync(join(projectRoot, file), fileMode);
  }
  return projectRoot;
}

function pathsOpenToOthers(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      return [];
    }
    const open = mode(path) & 0o007 ? [path] : [];
    return entry.isDirectory() ? [...open, ...pathsOpenToOthers(path)] : open;
  });
}

beforeEach(() => {
  root = makeTempDir("rf-folder-modes-");
  codeRoot = join(root, "code");
  homeRoot = join(root, "homes");
  stubPath = join(root, "bin");
  mkdirSync(stubPath);
  writeStubs(stubPath);
  stubs.path = stubPath;
  started.length = 0;
});

// A locked folder left by a failing test could not be removed (tests/setup.ts).
afterEach(() => {
  const locked = join(codeRoot, PROJECT_ID, "repo/src");
  if (existsSync(locked)) {
    chmodSync(locked, 0o700);
  }
});

describe("project folder modes at runtime", () => {
  let applyProjectOwnership: (projectId: string, targetPath: string) => void;

  beforeEach(async () => {
    // tests/setup.ts has already loaded the runtime with the real node:fs; load it again with the mock.
    vi.resetModules();
    ({ applyProjectOwnership } = await import("@/lib/project-user-runtime"));
    vi.stubEnv("RF_SOURCE_CODE_ROOT", codeRoot);
    vi.stubEnv("RF_USER_HOME_ROOT", homeRoot);
    vi.stubEnv("RF_SHARED_GID", "");
    vi.spyOn(process, "getuid").mockReturnValue(0);
  });

  afterEach(() => {
    chmodFailure.stderr = "";
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("closes an existing open project folder and checkout to other users", () => {
    const projectRoot = makeOpenProject();

    applyProjectOwnership(PROJECT_ID, join(projectRoot, "repo"));

    expect(mode(projectRoot)).toBe(0o2770);
    expect(pathsOpenToOthers(join(projectRoot, "repo"))).toEqual([]);
    expect(mode(join(projectRoot, "repo/src/code.ts"))).toBe(0o660);
    expect(mode(join(projectRoot, "repo/run.sh"))).toBe(0o770);
  });

  it("closes everything when the whole project folder is re-owned", () => {
    const projectRoot = makeOpenProject();

    applyProjectOwnership(PROJECT_ID, projectRoot);

    expect(mode(projectRoot)).toBe(0o2770);
    expect(pathsOpenToOthers(projectRoot)).toEqual([]);
  });

  // As root, `chmod -R` follows a link swapped in after any check; as the project user it cannot change what
  // the project does not own.
  it("changes checkout modes as the project user, not as root", () => {
    const projectRoot = makeOpenProject();
    chmodRuns.length = 0;

    applyProjectOwnership(PROJECT_ID, join(projectRoot, "repo"));

    const { uid, gid } = resolveProjectUnixIdentity(PROJECT_ID);
    expect(uid).toBeGreaterThan(0);
    expect(chmodRuns).toEqual([{ uid, gid }]);
  });

  // Another process of the project's user can read the environment of the `chmod` while it runs.
  it("gives the commands it starts nothing of the app's environment", () => {
    const projectRoot = makeOpenProject();
    for (const [name, value] of Object.entries(APP_ONLY)) vi.stubEnv(name, value);

    applyProjectOwnership(PROJECT_ID, join(projectRoot, "repo"));

    const { uid } = resolveProjectUnixIdentity(PROJECT_ID);
    expect(started.filter((run) => run.command === "chmod")).toEqual([{ command: "chmod", uid, env: SYSTEM_ENV }]);
    expect(started.filter((run) => run.command === "chown")).toEqual([{ command: "chown", uid: undefined, env: SYSTEM_ENV }]);
    // The lookups and the user's creation too. The file helper (lib/project-files.ts) has an environment of its own.
    const system = started.filter((run) => run.command !== process.execPath);
    expect(new Set(system.map((run) => run.command))).toEqual(new Set(["getent", "groupadd", "useradd", "chown", "chmod"]));
    for (const run of system) expect(run.env, run.command).toEqual(SYSTEM_ENV);
    for (const run of started.filter((entry) => entry.command === process.execPath)) expect(Object.keys(run.env)).toEqual(["PATH"]);
  });

  it("removes nothing when the hard-link check cannot run, and gives that check nothing of the app's environment", async () => {
    for (const [name, value] of Object.entries(APP_ONLY)) vi.stubEnv(name, value);
    const { removeProjectFolder } = await import("@/lib/project-user-runtime");
    const folder = join(root, "p-own");
    mkdirSync(folder);
    writeFileSync(join(folder, "a"), "a\n");

    await expect(removeProjectFolder({ uid: 1, gid: 1 }, root, folder)).rejects.toThrow("could not be checked");

    expect(existsSync(join(folder, "a"))).toBe(true);
    expect(started).toEqual([{ command: "find", env: SYSTEM_ENV }]);
  });

  it("gives the lookup of a deleted project's user nothing of the app's environment", async () => {
    const { existingProjectArtifacts, setProjectCleanupDepsForTests } = await import("@/lib/project-cleanup");
    for (const [name, value] of Object.entries(APP_ONLY)) vi.stubEnv(name, value);
    setProjectCleanupDepsForTests({ isRoot: true });
    try {
      started.length = 0;
      existingProjectArtifacts(PROJECT_ID);
    } finally {
      setProjectCleanupDepsForTests(undefined);
    }
    expect(started.length).toBeGreaterThan(0);
    for (const run of started) expect(run, run.command).toEqual({ command: "getent", uid: undefined, env: SYSTEM_ENV });
  });

  // Root runs this chown on a path the project user can swap for a link, so it must say it never follows one.
  it("changes the owner of a link itself, never of what it points to", () => {
    const projectRoot = makeOpenProject();
    chownRuns.length = 0;

    applyProjectOwnership(PROJECT_ID, join(projectRoot, "repo"));

    const { uid, gid } = resolveProjectUnixIdentity(PROJECT_ID);
    expect(chownRuns).toEqual([["-R", "-h", `${uid}:${gid}`, join(projectRoot, "repo")]]);
  });

  it("reports a chmod that fails", () => {
    const projectRoot = makeOpenProject();
    chmodFailure.stderr = "chmod: changing permissions failed";

    expect(() => applyProjectOwnership(PROJECT_ID, join(projectRoot, "repo"))).toThrow("chmod: changing permissions failed");
  });

  // Running as the owner, a folder it cannot read would make `chmod -R` fail.
  it("still closes a checkout holding a folder its owner locked", () => {
    const projectRoot = makeOpenProject();
    chmodSync(join(projectRoot, "repo/src"), 0o000);

    applyProjectOwnership(PROJECT_ID, join(projectRoot, "repo"));

    expect(pathsOpenToOthers(join(projectRoot, "repo"))).toEqual([]);
  });

  it("does not follow a checkout replaced by a link to somewhere else", () => {
    const projectRoot = join(codeRoot, PROJECT_ID);
    const elsewhere = join(root, "elsewhere");
    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(elsewhere);
    chmodSync(elsewhere, 0o755);
    writeFileSync(join(elsewhere, "file"), "x\n");
    chmodSync(join(elsewhere, "file"), 0o644);
    symlinkSync(elsewhere, join(projectRoot, "repo"));

    applyProjectOwnership(PROJECT_ID, join(projectRoot, "repo"));

    expect(mode(elsewhere)).toBe(0o755);
    expect(mode(join(elsewhere, "file"))).toBe(0o644);
  });
});

/** Runs the script on a database with one project, with its system commands replaced by tests/stub-system-path.mjs. */
function runBootstrap(extraEnv: Record<string, string> = {}) {
  const dbPath = join(root, "app.sqlite");
  const db = new Database(dbPath);
  try {
    db.exec("CREATE TABLE IF NOT EXISTS records (type TEXT, id TEXT, PRIMARY KEY (type, id))");
    db.prepare("INSERT OR IGNORE INTO records (type, id) VALUES (?, ?)").run("project", PROJECT_ID);
  } finally {
    db.close();
  }
  return spawnSync(process.execPath, ["--import", pathToFileURL(resolve("tests/stub-system-path.mjs")).href, resolve("scripts/bootstrap-project-users.mjs")], {
    encoding: "utf8",
    env: {
      ...process.env,
      RF_TEST_STUB_BIN: stubPath,
      RF_SOURCE_CODE_ROOT: codeRoot,
      RF_USER_HOME_ROOT: homeRoot,
      RF_DB_PATH: dbPath,
      ...extraEnv
    }
  });
}

// No system command is started here and the uid is pretended, so this also runs where the tests are root (CI).
describe("the environment of the bootstrap script's commands", () => {
  it("holds nothing of the app's, for the chmod it runs as the project's user and for every other command", () => {
    const log = join(root, "spawns.ndjson");

    const result = runBootstrap({ ...APP_ONLY, RF_TEST_FAKE_ROOT: "1", RF_TEST_SPAWN_LOG: log });

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const runs = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { command: string; args: string[]; uid?: number; gid?: number; env: Record<string, string> });
    const asProject = runs.filter((run) => run.uid !== undefined);
    expect(asProject).toHaveLength(1);
    expect(asProject[0]).toMatchObject({ command: "chmod", args: ["-R", "u+rX,g+rwX,o-rwx", join(codeRoot, PROJECT_ID)], env: SYSTEM_ENV });
    expect(asProject[0].uid).toBeGreaterThan(0);
    expect(new Set(runs.map((run) => run.command))).toEqual(new Set(["getent", "groupadd", "useradd", "chown", "chmod"]));
    for (const run of runs) expect(run.env, run.command).toEqual(SYSTEM_ENV);
  });
});

// These replace chown, useradd and getent with stand-ins, which is a run as an ordinary user. As root the script also
// switches to the project's user for chmod, which the stand-ins cannot fake (that user does not own the stand-in tree).
describe.skipIf(process.getuid?.() === 0)("project folder modes from the bootstrap script", () => {
  function bootstrap(): void {
    const result = runBootstrap();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  }

  it("creates a new project folder closed to other users, under a code root they can still pass through", () => {
    bootstrap();

    expect(mode(join(codeRoot, PROJECT_ID))).toBe(0o2770);
    expect(mode(codeRoot) & 0o001).toBe(0o001);
    expect(mode(join(homeRoot, resolveProjectUnixIdentity(PROJECT_ID).username))).toBe(0o700);
  });

  it("changes the owner of links in the project folder itself, never of what they point to", () => {
    const projectRoot = makeOpenProject();
    const log = join(root, "chown.log");
    writeFileSync(join(stubPath, "chown"), `#!/bin/sh\necho "$@" >> '${log}'\n`);

    bootstrap();

    const calls = readFileSync(log, "utf8").split("\n").filter((line) => line.endsWith(` ${projectRoot}`));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/^-R -h \d+:\d+ /);
  });

  it("exits non-zero when chmod fails, with the project folder itself closed", () => {
    const projectRoot = makeOpenProject();
    writeFileSync(join(stubPath, "chmod"), '#!/bin/sh\n[ "$1" = "-R" ] || exit 0\necho "chmod: stub failure" >&2\nexit 1\n');
    chmodSync(join(stubPath, "chmod"), 0o755);

    const result = runBootstrap();

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("chmod: stub failure");
    expect(mode(projectRoot)).toBe(0o2770);
  });

  it("is not stopped by a folder its owner locked", () => {
    const projectRoot = makeOpenProject();
    chmodSync(join(projectRoot, "repo/src"), 0o000);

    bootstrap();

    expect(pathsOpenToOthers(projectRoot)).toEqual([]);
  });

  it("closes an existing open tree, and stays the same on a second run", () => {
    const projectRoot = makeOpenProject();

    for (let run = 0; run < 2; run += 1) {
      bootstrap();

      expect(mode(projectRoot)).toBe(0o2770);
      expect(pathsOpenToOthers(projectRoot)).toEqual([]);
      expect(mode(join(projectRoot, "repo/src/code.ts"))).toBe(0o660);
      expect(mode(join(projectRoot, "repo/run.sh"))).toBe(0o770);
    }
  });
});
