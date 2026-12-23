// File work in folders a project's user controls (its home and checkout). The app runs as root, and such a folder can
// hold links planted by that user, so the work is done by a short-lived Node process running *as* that user: a link, at
// the file or at any folder above it, then reaches only what the project could reach by itself
// (docs/decisions/0022-project-file-work-as-project-user.md).
//
// Imports nothing from lib/project-user-runtime.ts, which uses this module: callers pass the identity.
import { spawn, spawnSync } from "node:child_process";
import { resolve } from "node:path";

/** The project's Unix user. Without root there is no second user and the work runs as the app's own. */
export interface FileOwner {
  uid: number;
  gid: number;
}

export type ProjectFileErrorCode = "denied" | "refused" | "too_large" | "outside" | "failed";

export class ProjectFileError extends Error {
  constructor(
    readonly code: ProjectFileErrorCode,
    readonly path: string,
    detail = ""
  ) {
    super(`${MESSAGES[code]}: ${path}${detail ? ` (${detail})` : ""}`);
    this.name = "ProjectFileError";
  }
}

const MESSAGES: Record<ProjectFileErrorCode, string> = {
  denied: "The project's user cannot write or read this path",
  refused: "Refused: a link or something that is not a regular file",
  too_large: "Refused: the file is too large",
  outside: "Refused: the path is not inside the folder it must stay in",
  failed: "File work as the project's user failed"
};

const DEFAULT_MAX_BYTES = 1024 * 1024;
const MAX_WRITE_BYTES = 16 * 1024 * 1024;
// The call blocks the app, and the project's user can stop the helper (threat-model gap 23), so it is kept short.
const TIMEOUT_MS = 10_000;
// A removal that does not block the app may take longer, and is killed after this.
const BACKGROUND_REMOVE_TIMEOUT_MS = 5 * 60_000;

// A size walk ends itself at its deadline and is killed this long after it, if it has not exited.
const SIZE_KILL_GRACE_MS = 5_000;
const SIZE_MAX_OUTPUT = 4 * 1024;

export const FOLDER_SIZE_CATEGORIES = [
  "worktreeNodeModules",
  "worktreeOther",
  "sharedCheckouts",
  "trash",
  "planCheckouts",
  "otherProjectContent",
  "homes"
] as const;

const EXIT_MISSING = 3;
const EXIT_EXISTS = 6;
const EXIT_CODES: Record<number, ProjectFileErrorCode> = { 4: "refused", 5: "too_large", 7: "denied", 8: "outside" };

// Fixed text: paths are arguments and content is stdin, never part of the script. Only error codes go to stderr.
const SCRIPT = `
const fs = require("fs");
const path = require("path");
const args = process.argv.slice(1);
const op = args.shift();
const out = (value) => fs.writeFileSync(1, value);
const stop = (code) => { process.exitCode = code; };
const lstat = (p) => { try { return fs.lstatSync(p); } catch (e) { if (e.code === "ENOENT" || e.code === "ENOTDIR") return null; throw e; } };
const inside = (root, p) => p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
// The folder that bounds a removal or a move must itself be a real folder, and the target's parent must resolve inside it.
function contained(root, target) {
  const stat = lstat(root);
  if (!stat) return "missing";
  if (!stat.isDirectory() || !inside(root, target)) return "outside";
  let parent;
  try { parent = fs.realpathSync(path.dirname(target)); } catch (e) { if (e.code === "ENOENT" || e.code === "ENOTDIR") return "missing"; throw e; }
  const real = fs.realpathSync(root);
  return parent === real || inside(real, parent) ? "ok" : "outside";
}
function temporary(target, mode) {
  const name = path.join(path.dirname(target), ".rf-tmp-" + require("crypto").randomBytes(8).toString("hex"));
  const fd = fs.openSync(name, "wx", mode);
  try {
    fs.fchmodSync(fd, mode);
    fs.writeFileSync(fd, fs.readFileSync(0));
  } catch (e) {
    fs.unlinkSync(name);
    throw e;
  } finally {
    fs.closeSync(fd);
  }
  return name;
}
const ops = {
  read(target, max, root) {
    let file = target;
    if (root) {
      // Links are followed here, but only to a file that really is inside the root (a folder swapped between this check
      // and the open can still redirect it, to what this user could read anyway). Only a missing file reports as
      // missing: one this user may not reach fails.
      file = fs.realpathSync(target);
      if (!inside(fs.realpathSync(root), file)) return stop(4);
    }
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return stop(4);
    const limit = Number(max);
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    for (;;) {
      const read = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (!read) break;
      length += read;
      if (length > limit) return stop(5);
    }
    out(buffer.subarray(0, length));
  },
  write(target, mode) {
    const name = temporary(target, Number(mode));
    try {
      fs.renameSync(name, target);
    } catch (e) {
      fs.unlinkSync(name);
      throw e;
    }
  },
  create(target, mode) {
    if (lstat(target)) return stop(6);
    const name = temporary(target, Number(mode));
    try {
      fs.linkSync(name, target);
    } finally {
      fs.unlinkSync(name);
    }
  },
  mkdir(target, mode) {
    fs.mkdirSync(target, { recursive: true, mode: Number(mode) });
  },
  rename(root, from, to) {
    const source = contained(root, from);
    if (source === "outside") return stop(8);
    if (source === "missing" || !lstat(from)) return stop(3);
    const destination = contained(root, to);
    if (destination === "outside") return stop(8);
    // There is something to move and no folder to move it to: a failure, not "nothing to do".
    if (destination === "missing") return stop(1);
    if (lstat(to)) return stop(6);
    fs.renameSync(from, to);
  },
  remove(root, target) {
    const state = contained(root, target);
    if (state === "outside") return stop(8);
    if (state === "ok") fs.rmSync(target, { recursive: true, force: true });
  },
  empty(root, target) {
    const state = contained(root, target);
    if (state === "outside") return stop(8);
    const stat = state === "ok" ? lstat(target) : null;
    if (!stat) return;
    if (!stat.isDirectory()) return stop(4);
    for (const name of fs.readdirSync(target)) fs.rmSync(path.join(target, name), { recursive: true, force: true });
  },
  // Only numbers and flags under fixed keys are written out, never a name. A link is counted as itself and not
  // followed (a folder swapped for a link between the lstat and the opendir can be).
  size(deadlineMs, maxEntries, project, home) {
    const deadline = Date.now() + Number(deadlineMs);
    let left = Number(maxEntries);
    let stopped = false;
    const spent = () => stopped || (stopped = left <= 0 || Date.now() >= deadline);
    const totals = {};
    for (const key of ${JSON.stringify(FOLDER_SIZE_CATEGORIES)}) totals[key] = { bytes: 0, partial: false };
    const codeKeys = Object.keys(totals).filter((key) => key !== "homes");
    const partial = (keys) => keys.forEach((key) => { totals[key].partial = true; });
    const linked = new Set();
    // One open folder per level and no listing is held. "dev" keeps the walk on one filesystem. In the worktrees walk
    // the last key takes what is not under a node_modules.
    function walk(top, keys, options) {
      let first;
      try { first = lstat(top); } catch (e) { return partial(keys); }
      if (!first) return;
      if (spent()) return partial(keys);
      const dev = options.dev === undefined ? first.dev : options.dev;
      const open = [];
      function visit(file, stat, depth, modules) {
        // Another filesystem (a mount or a btrfs subvolume) is left out, and the total says it is not complete.
        if (stat.dev !== dev) return partial(keys);
        if (!stat.isDirectory() && stat.nlink > 1) {
          const id = stat.dev + ":" + stat.ino;
          if (linked.has(id)) return;
          linked.add(id);
        }
        totals[modules ? "worktreeNodeModules" : keys[keys.length - 1]].bytes += stat.blocks * 512;
        if (!stat.isDirectory()) return;
        if (open.length >= 256) return partial(keys);
        try { open.push({ dir: fs.opendirSync(file), file, depth, modules }); } catch (e) { if (e.code !== "ENOENT") partial(keys); }
      }
      visit(top, first, 0, false);
      while (open.length) {
        if (spent()) return partial(keys);
        const at = open[open.length - 1];
        let entry = null;
        try { entry = at.dir.readSync(); } catch (e) { partial(keys); }
        if (!entry) {
          open.pop().dir.closeSync();
          continue;
        }
        if (at.depth === 0 && options.skip && options.skip.includes(entry.name)) continue;
        left -= 1;
        const file = path.join(at.file, entry.name);
        let stat;
        try { stat = lstat(file); } catch (e) { partial(keys); continue; }
        if (!stat) {
          // A name that is not UTF-8 cannot be looked up again, so it goes uncounted.
          if (entry.name.includes(String.fromCharCode(65533))) partial(keys);
          continue;
        }
        const depth = at.depth + 1;
        visit(file, stat, depth, at.modules || Boolean(options.modules && depth >= 2 && entry.name === "node_modules"));
      }
    }
    walk(home, ["homes"], {});
    let root = null;
    try { root = lstat(project); } catch (e) { partial(codeKeys); }
    if (root && root.isDirectory()) {
      const known = [["trash", "trash"], ["plan-checkouts", "planCheckouts"], ["repo", "sharedCheckouts"], ["integration", "sharedCheckouts"]];
      for (const [name, key] of known) walk(path.join(project, name), [key], { dev: root.dev });
      walk(project, ["otherProjectContent"], { skip: known.map((pair) => pair[0]).concat("worktrees") });
      // Last, being the largest.
      walk(path.join(project, "worktrees"), ["worktreeNodeModules", "worktreeOther"], { dev: root.dev, modules: true });
    } else if (root) {
      // A link or a file where the project's folder belongs: not followed, and not a full measurement.
      partial(codeKeys);
    }
    out(JSON.stringify(totals));
  },
  stat(...targets) {
    out(JSON.stringify(targets.map((target) => {
      try {
        const stat = fs.lstatSync(target);
        const kind = stat.isDirectory() ? "directory" : stat.isFile() ? "file" : stat.isSymbolicLink() ? "link" : "other";
        return { size: stat.size, mtimeMs: stat.mtimeMs, mode: stat.mode & 0o777, kind };
      } catch {
        return null;
      }
    })));
  }
};
try {
  ops[op](...args);
} catch (e) {
  const code = String(e && e.code);
  fs.writeFileSync(2, code);
  stop(code === "ENOENT" || code === "ENOTDIR" ? 3 : code === "ELOOP" ? 4 : code === "EEXIST" ? 6 : code === "EACCES" || code === "EPERM" || code === "EROFS" ? 7 : 1);
}
`;

interface Outcome {
  status: "ok" | "missing" | "exists";
  stdout: Buffer;
}

/** How every helper process is started: as the project's user when the app is root, with nothing of the app's environment. */
function helperOptions(owner: FileOwner, subject: string) {
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  // Root must never fall through to doing the work itself.
  if (isRoot && !(Number.isInteger(owner?.uid) && Number.isInteger(owner?.gid))) {
    throw new ProjectFileError("failed", subject, "no project user");
  }
  return {
    cwd: "/",
    // Deliberately only PATH: nothing of the app's environment is needed, and none of it may reach a project process.
    env: { PATH: process.env.PATH ?? "" } as unknown as NodeJS.ProcessEnv,
    ...(isRoot ? { uid: owner.uid, gid: owner.gid } : {})
  };
}

/** `subject` is the path named in an error. Throws ProjectFileError for everything but "missing" and "exists". */
function run(owner: FileOwner, op: string, args: string[], subject: string, options: { input?: string; maxOutput?: number } = {}): Outcome {
  const spawnOptions = helperOptions(owner, subject);
  if (options.input !== undefined && Buffer.byteLength(options.input, "utf8") > MAX_WRITE_BYTES) {
    throw new ProjectFileError("too_large", subject);
  }
  const result = spawnSync(process.execPath, ["-e", SCRIPT, "--", op, ...args], {
    ...spawnOptions,
    input: options.input ?? "",
    timeout: TIMEOUT_MS,
    killSignal: "SIGKILL",
    maxBuffer: (options.maxOutput ?? 64 * 1024) + 1024
  });
  const stdout = result.stdout ?? Buffer.alloc(0);
  if (!result.error) {
    if (result.status === 0) return { status: "ok", stdout };
    if (result.status === EXIT_MISSING) return { status: "missing", stdout };
    if (result.status === EXIT_EXISTS) return { status: "exists", stdout };
  }
  // The script writes only an error code to stderr. Anything else there is not repeated.
  const reason = result.error ? (result.error as NodeJS.ErrnoException).code : /^[A-Z_]{2,40}$/.exec(String(result.stderr))?.[0];
  throw new ProjectFileError((result.status !== null && EXIT_CODES[result.status]) || "failed", subject, reason ?? "");
}

/** A regular file's text, or `undefined` when there is none. A link at the file, a pipe or a device is refused. */
export function readProjectFile(owner: FileOwner, path: string, options: { maxBytes?: number; inside?: string } = {}): string | undefined {
  const target = resolve(path);
  const max = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const args = [target, String(max), ...(options.inside === undefined ? [] : [resolve(options.inside)])];
  const outcome = run(owner, "read", args, target, { maxOutput: max });
  return outcome.status === "ok" ? outcome.stdout.toString("utf8") : undefined;
}

/** Replaces the file in one step. A link at the path is replaced itself, never written through. The folder must exist. */
export function writeProjectFile(owner: FileOwner, path: string, content: string, mode = 0o644): void {
  const target = resolve(path);
  const outcome = run(owner, "write", [target, String(mode)], target, { input: content });
  if (outcome.status !== "ok") throw new ProjectFileError("failed", target, outcome.status);
}

/** Writes the file only if nothing is at the path, a link included. Returns whether it wrote. */
export function createProjectFile(owner: FileOwner, path: string, content: string, mode = 0o644): boolean {
  const target = resolve(path);
  const outcome = run(owner, "create", [target, String(mode)], target, { input: content });
  if (outcome.status === "missing") throw new ProjectFileError("failed", target, "no folder");
  return outcome.status === "ok";
}

export function makeProjectDirectory(owner: FileOwner, path: string, mode = 0o777): void {
  const target = resolve(path);
  const outcome = run(owner, "mkdir", [target, String(mode)], target);
  if (outcome.status !== "ok") throw new ProjectFileError("failed", target, outcome.status);
}

/** Moves inside `root`. Does nothing when `from` is missing or `to` exists; fails when `to` has no folder. */
export function renameInProject(owner: FileOwner, root: string, from: string, to: string): void {
  run(owner, "rename", [resolve(root), resolve(root, from), resolve(root, to)], resolve(root, from));
}

/**
 * Removes a file or folder strictly inside `root` (a link is removed, not what it points to); a missing one is fine.
 * Refused when `root` is a link or the target's folder resolves outside it. Those checks can be raced by the project
 * user, which then removes only what that user could remove itself.
 */
export function removeInProject(owner: FileOwner, root: string, target: string): void {
  const absolute = resolve(root, target);
  run(owner, "remove", [resolve(root), absolute], absolute);
}

/**
 * removeInProject for large folders: the same `remove` script, user, environment and containment rules (a `root` that is
 * a link is refused; `fs.rmSync` removes a link and never follows it), in a process the app does not wait for. It is
 * killed after `timeoutMs`, which can leave part of the folder behind.
 */
export function removeInProjectLater(owner: FileOwner, root: string, target: string, timeoutMs = BACKGROUND_REMOVE_TIMEOUT_MS): Promise<void> {
  return runLater(owner, "remove", root, resolve(root, target), timeoutMs);
}

/** Removes everything inside `folder`, a real folder inside `root`, leaving `folder` itself (links are not followed). */
export function emptyProjectFolder(owner: FileOwner, root: string, folder: string, timeoutMs = 30 * 60_000): Promise<void> {
  return runLater(owner, "empty", root, resolve(root, folder), timeoutMs);
}

function runLater(owner: FileOwner, op: "remove" | "empty", root: string, absolute: string, timeoutMs: number): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ["-e", SCRIPT, "--", op, resolve(root), absolute], {
      ...helperOptions(owner, absolute),
      stdio: "ignore",
      timeout: timeoutMs,
      killSignal: "SIGKILL"
    });
    child.once("error", (error: NodeJS.ErrnoException) => fail(new ProjectFileError("failed", absolute, error.code ?? "")));
    child.once("exit", (status, signal) => {
      if (status === 0 || status === EXIT_MISSING) done();
      else fail(new ProjectFileError((status !== null && EXIT_CODES[status]) || "failed", absolute, signal ?? ""));
    });
  });
}

export interface ProjectFileStat {
  size: number;
  mtimeMs: number;
  mode: number;
  kind: "directory" | "file" | "link" | "other";
}

/** Each path's own kind, permission bits, size and time (a link is not followed); `null` where it cannot be read. */
export function statProjectFiles(owner: FileOwner, paths: readonly string[]): Array<ProjectFileStat | null> {
  const targets = paths.map((path) => resolve(path));
  const outcome = run(owner, "stat", targets, targets[0] ?? "/");
  return JSON.parse(outcome.stdout.toString("utf8")) as Array<ProjectFileStat | null>;
}

/**
 * Whether a path from the database may be joined onto a checkout: relative, without `..` and without a `.git` segment.
 */
export function isSafeRelativePath(path: string): boolean {
  if (!path || path.startsWith("/") || path.includes("\0")) return false;
  const segments = path.split("/").filter((segment) => segment && segment !== ".");
  return segments.length > 0 && !segments.some((segment) => segment === ".." || segment.toLowerCase() === ".git");
}

export type FolderSizeCategory = (typeof FOLDER_SIZE_CATEGORIES)[number];

/** Allocated bytes per category; `partial` marks a total that is only a lower bound. */
export type FolderSizes = Record<FolderSizeCategory, { bytes: number; partial: boolean }>;

/**
 * The size helper's output, or `undefined` unless it is exactly the fixed categories with non-negative integer byte
 * counts. The helper runs as the project's user, whose other processes can interfere with it.
 */
export function parseFolderSizes(text: string): FolderSizes | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== "object" || Object.keys(value).length !== FOLDER_SIZE_CATEGORIES.length) return undefined;
  const sizes = {} as FolderSizes;
  for (const key of FOLDER_SIZE_CATEGORIES) {
    const entry = (value as Record<string, { bytes?: unknown; partial?: unknown } | null>)[key];
    const bytes = entry?.bytes;
    if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0 || typeof entry?.partial !== "boolean") return undefined;
    sizes[key] = { bytes, partial: entry.partial };
  }
  return sizes;
}

/**
 * Adds up what a project's folder and home take on disk, as the project's user, in a process the app does not block on.
 * The helper stops at `deadlineMs` or after `maxEntries` entries and reports what it has as partial; it is killed
 * shortly after the deadline, and when it writes more than a result can be.
 */
export function sizeProjectFolders(
  owner: FileOwner,
  roots: { project: string; home: string },
  limits: { deadlineMs: number; maxEntries: number }
): Promise<FolderSizes> {
  const subject = resolve(roots.project);
  return new Promise((done, fail) => {
    const args = [String(limits.deadlineMs), String(limits.maxEntries), subject, resolve(roots.home)];
    const child = spawn(process.execPath, ["-e", SCRIPT, "--", "size", ...args], {
      ...helperOptions(owner, subject),
      stdio: ["ignore", "pipe", "ignore"]
    });
    const chunks: Buffer[] = [];
    let length = 0;
    let settled = false;
    let grace: NodeJS.Timeout | undefined;
    const settle = (result: FolderSizes | undefined, reason: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      // Not waited for: another process of the user can hold the pipe open.
      child.stdout?.destroy();
      if (result) done(result);
      else fail(new ProjectFileError("failed", subject, reason));
    };
    const stop = (reason: string) => {
      child.kill("SIGKILL");
      settle(undefined, reason);
    };
    const timer = setTimeout(() => stop("ETIMEDOUT"), limits.deadlineMs + SIZE_KILL_GRACE_MS);
    child.stdout?.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > SIZE_MAX_OUTPUT) stop("ENOBUFS");
      else chunks.push(chunk);
    });
    child.once("error", (error: NodeJS.ErrnoException) => settle(undefined, error.code ?? ""));
    const finish = (status: number | null) => {
      const result = status === 0 ? parseFolderSizes(Buffer.concat(chunks).toString("utf8")) : undefined;
      settle(result, status === 0 ? "bad result" : "");
    };
    child.once("close", finish);
    child.once("exit", (status) => {
      grace = setTimeout(() => finish(status), 1_000);
    });
  });
}
