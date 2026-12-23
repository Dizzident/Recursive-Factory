// What scripts/check-git-token-isolation.mjs relies on and tests can run without root: the read-only look at the
// mirror folders, the creation of entries that are closed from the start, and the probe run as another user.
// Node built-ins only.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The exit code by which a probe says it ran to its own end; any other ending proves nothing. */
export const PROBE_EXIT = 43;

const octal = (mode) => `0${mode.toString(8)}`;

/** An error as a code only: messages can hold paths, output or arguments. */
export const errorCode = (error) => (typeof error?.code === "string" ? error.code : "no error code");

/** Why `path` is not a real directory with this owner and mode, or "" when it is. Only lstat: nothing changes. */
export function directoryProblem(path, uid, mode) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    return error?.code === "ENOENT" ? "it is missing" : `it cannot be inspected (${errorCode(error)})`;
  }
  if (stat.isSymbolicLink()) return "it is a symbolic link";
  if (!stat.isDirectory()) return "it is not a directory";
  if (stat.uid !== uid) return `its owner is uid ${stat.uid}, not ${uid}`;
  if ((stat.mode & 0o7777) !== mode) return `its mode is ${octal(stat.mode & 0o7777)}, not ${octal(mode)}`;
  return "";
}

/** The folders the container entrypoint sets up (scripts/container-entrypoint.sh), inspected and never changed. */
export function checkLayout({ root, appUid, gitUid }) {
  return [
    ["the mirror root", root, appUid, 0o711],
    ["mirrors/", join(root, "mirrors"), appUid, 0o711],
    ["exchange/", join(root, "exchange"), appUid, 0o711],
    ["home/", join(root, "home"), gitUid, 0o700]
  ].map(([name, path, uid, mode]) => ({
    label: `${name} is a directory with mode ${octal(mode)} and owner uid ${uid}`,
    problem: directoryProblem(path, uid, mode)
  }));
}

const gone = (path) => {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return error?.code === "ENOENT";
  }
};

/** Whether nothing is at `path` any more, confirmed with lstat. */
export const isGone = gone;

/**
 * The real mirrors, listed and inspected only: mirrors/<project>/<repository>. A `check-*` entry directly in mirrors/
 * is left over from an interrupted run of the check (or belongs to one that is running).
 */
export function listMirrors({ root, appUid, gitUid }) {
  const entries = [];
  const top = join(root, "mirrors");
  const list = (directory) => {
    try {
      return readdirSync(directory).sort();
    } catch (error) {
      if (error?.code !== "ENOENT" || !gone(directory)) {
        entries.push({ kind: "unlisted", path: directory, problem: `it cannot be listed (${errorCode(error)})` });
      } else {
        entries.push({ kind: "gone", path: directory, problem: "" });
      }
      return [];
    }
  };
  const inspect = (kind, path, uid, mode) => {
    const problem = directoryProblem(path, uid, mode);
    if (problem && gone(path)) {
      entries.push({ kind: "gone", path, problem: "" });
      return false;
    }
    entries.push({ kind, path, problem });
    return !problem;
  };
  for (const name of list(top)) {
    const path = join(top, name);
    if (name.startsWith("check-")) {
      entries.push({ kind: "leftover", path, problem: "" });
    } else if (inspect("project", path, appUid, 0o711)) {
      for (const repository of list(path)) {
        inspect("repository", join(path, repository), gitUid, 0o700);
      }
    }
  }
  return entries;
}

export const randomName = (prefix) => `${prefix}${randomBytes(9).toString("hex")}`;

function confirmClosed(path, isType, mode) {
  const stat = lstatSync(path);
  const uid = process.getuid();
  if (!isType(stat) || stat.uid !== uid || (stat.mode & 0o7777) !== mode) {
    throw Object.assign(new Error("A new entry does not have the requested type, owner and mode."), { code: "ENOTCLOSED" });
  }
}

/**
 * A new directory that only its creator can enter from the moment it exists. Its path is added to `created` as soon as
 * it is ours, so the caller removes it even when the confirmation fails; an existing name throws and is not added.
 */
export function createClosedDirectory(parent, name, created) {
  const path = join(parent, name);
  mkdirSync(path, { mode: 0o700 });
  created.push(path);
  confirmClosed(path, (stat) => stat.isDirectory(), 0o700);
  return path;
}

/** A new file only its creator can read, opened exclusively. It belongs in a directory from createClosedDirectory. */
export function createClosedFile(path, content) {
  const fd = openSync(path, "wx", 0o600);
  try {
    confirmClosed(path, (stat) => stat.isFile(), 0o600);
    writeFileSync(fd, content);
  } finally {
    closeSync(fd);
  }
  return path;
}

// Runs in the child. `body` returns "allowed" or "refused", or throws.
const probeProgram = (body, search) => `
const fs = require("fs");
let result, code = "";
try {
  result = (() => { ${body} })() || "allowed";
} catch (error) {
  code = String(error && error.code);
  result = ${search ? "false" : '(code === "EACCES" || code === "EPERM")'} ? "refused" : "error";
}
fs.writeSync(1, JSON.stringify({ uid: process.getuid(), gid: process.getgid(), groups: process.getgroups(), result, code }));
process.exit(${PROBE_EXIT});
`;

/**
 * Runs `body` as `uid` and says what happened: "refused", "allowed" or "unknown". "refused" means only that a child
 * confirmed to run as that uid got EACCES or EPERM (with `search`, that it looked and explicitly found nothing: an
 * error there is never a refusal). Everything else, including a child that could not be started, is "unknown".
 * The child's output is never passed on.
 */
export function probe({ uid, body, args = [], input, search = false, spawn = spawnSync, timeout = 30_000 }) {
  const unknown = (reason) => ({ outcome: "unknown", reason });
  if (!Number.isInteger(uid) || uid <= 0) {
    return unknown("no usable uid to run the probe as");
  }
  let result;
  try {
    result = spawn(process.execPath, ["-e", probeProgram(body, search), ...args], {
      uid,
      gid: uid,
      cwd: "/",
      encoding: "utf8",
      env: { PATH: process.env.PATH },
      input,
      timeout,
      killSignal: "SIGKILL"
    });
  } catch (error) {
    return unknown(`the probe could not be started (${errorCode(error)})`);
  }
  if (result.error) return unknown(`the probe could not be run (${errorCode(result.error)})`);
  if (result.signal) return unknown(`the probe was ended by ${result.signal}`);
  if (result.status !== PROBE_EXIT) return unknown(`the probe ended with exit code ${result.status}`);
  let report;
  try {
    report = JSON.parse(result.stdout);
  } catch {
    return unknown("the probe gave no readable report");
  }
  if (report?.uid !== uid || report.gid !== uid || !Array.isArray(report.groups) || report.groups.some((g) => g !== uid)) {
    return unknown("the probe did not run as the intended user alone");
  }
  if (report.result !== "allowed" && report.result !== "refused") {
    const code = /^[A-Z0-9_]{1,40}$/.test(report.code) ? report.code : "no error code";
    return unknown(`the probe failed (${code})`);
  }
  return { outcome: report.result, reason: "" };
}

/** A probe result as pass or fail: only the expected outcome passes. */
export function verdict(result, expected) {
  if (result.outcome === expected) return { ok: true, detail: "" };
  return { ok: false, detail: result.outcome === "unknown" ? result.reason : `access was ${result.outcome}` };
}

/** One line of the check's output. */
export const resultLine = (ok, what, detail = "") => `${ok ? "ok  " : "FAIL"} ${what}${detail ? ` (${detail})` : ""}`;

/** Reads what is at the first argument: a directory's names or a file's bytes. */
export const OPEN = "const p = process.argv[1]; fs.statSync(p).isDirectory() ? fs.readdirSync(p) : fs.readFileSync(p);";

/** Reads the first argument as a file. */
export const READ = "fs.readFileSync(process.argv[1]);";

/** Looks for the value given on stdin in the file named by the first argument (a process's environment). */
export const HOLDS = `
const key = fs.readFileSync(0, "utf8");
if (!key) throw new Error("no value to look for");
return fs.readFileSync(process.argv[1], "utf8").includes(key) ? "allowed" : "refused";
`;

/** Looks for the value given on stdin in every other command line. */
export const SEARCH = `
const key = fs.readFileSync(0, "utf8");
if (!key) throw new Error("no value to look for");
const found = fs.readdirSync("/proc").filter((p) => /^\\d+$/.test(p) && Number(p) !== process.pid).some((p) => {
  try { return fs.readFileSync("/proc/" + p + "/cmdline", "utf8").includes(key); } catch { return false; }
});
return found ? "allowed" : "refused";
`;
