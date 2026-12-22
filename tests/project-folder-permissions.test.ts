import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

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
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const spawnSync = (command: string, args: string[], options: Record<string, unknown> = {}) => {
    const { uid, gid, ...rest } = options as { uid?: number; gid?: number };
    if (command === "chown") {
      chownRuns.push(args);
    }
    if (command === "chmod") {
      chmodRuns.push({ uid, gid });
      if (chmodFailure.stderr) {
        return { status: 1, stdout: "", stderr: chmodFailure.stderr };
      }
    }
    return actual.spawnSync(command, args, rest);
  };
  return { ...actual, spawnSync };
});

const PROJECT_ID = "p-folder-modes";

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
    vi.stubEnv("PATH", `${stubPath}:${process.env.PATH}`);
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

// These replace chown, useradd and getent with stand-ins, which is a run as an ordinary user. As root the script also
// switches to the project's user for chmod, which the stand-ins cannot fake (that user does not own the stand-in tree).
describe.skipIf(process.getuid?.() === 0)("project folder modes from the bootstrap script", () => {
  function runBootstrap() {
    const dbPath = join(root, "app.sqlite");
    const db = new Database(dbPath);
    try {
      db.exec("CREATE TABLE IF NOT EXISTS records (type TEXT, id TEXT, PRIMARY KEY (type, id))");
      db.prepare("INSERT OR IGNORE INTO records (type, id) VALUES (?, ?)").run("project", PROJECT_ID);
    } finally {
      db.close();
    }
    return spawnSync(process.execPath, [resolve("scripts/bootstrap-project-users.mjs")], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${stubPath}:${process.env.PATH}`,
        RF_SOURCE_CODE_ROOT: codeRoot,
        RF_USER_HOME_ROOT: homeRoot,
        RF_DB_PATH: dbPath
      }
    });
  }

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
