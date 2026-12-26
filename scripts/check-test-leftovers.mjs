#!/usr/bin/env node
// `npm run test:leftovers`: runs `npm test` in the current directory with a private TMPDIR and fails when anything is
// left there. Only the top level is read, and only counts by prefix are printed: what a leftover holds may be sensitive.
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The tests get nothing else from the caller: no Claude login and no RF_* setting. VITEST_MAX_WORKERS=1 runs the test
// files one at a time (vitest.config.ts).
const PASSED_VARIABLES = /^(PATH|HOME|LANG|LANGUAGE|LC_[A-Z]+|TERM|COLORTERM|FORCE_COLOR|NO_COLOR|CI|VITEST_MAX_WORKERS)$/;

// Short prefix: tests create Unix sockets below this directory, and socket paths have a small length limit.
const dir = mkdtempSync(join(tmpdir(), "rf-lc-"));
chmodSync(dir, 0o700);

const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => PASSED_VARIABLES.test(name)));
env.TMPDIR = dir;
env.NODE_DISABLE_COMPILE_CACHE = "1";

let interrupted = null;
let child = null;

/** Signals every process of the test run: `npm` alone does not reach what its shell started. */
function signalTests(signal) {
  if (!child?.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // Nothing of the group is running any more.
  }
}

/** Zombies do not count: they have stopped, but stay in the group until something reaps them. */
function testsRunning() {
  let entries;
  try {
    entries = readdirSync("/proc");
  } catch {
    return false; // No /proc here: do not wait.
  }
  return entries.some((entry) => {
    if (!/^\d+$/.test(entry)) return false;
    try {
      const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
      // After the command name, which may hold spaces: state, parent, process group.
      const [state, , group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      return Number(group) === child.pid && state !== "Z";
    } catch {
      return false; // It ended while being read.
    }
  });
}

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    interrupted = signal;
    signalTests(signal);
  });
}

async function runTests() {
  const failure = await new Promise((resolve) => {
    // `detached` gives the run its own process group, so it is no longer the terminal's: hence no stdin.
    child = spawn("npm", ["test"], { env, detached: true, stdio: ["ignore", "inherit", "inherit"] });
    child.on("error", (error) => resolve(`npm test could not be started (${error.code ?? "unknown error"})`));
    child.on("close", (code, signal) => resolve(code === 0 ? null : `npm test failed (${signal ?? `exit code ${code}`})`));
  });
  // After an interrupt `npm` can exit before the tests have finished stopping.
  for (let waited = 0; interrupted && child.pid && waited < 10000 && testsRunning(); waited += 100) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return failure;
}

function checkDirectory() {
  const kept = `The directory is kept and may hold sensitive data: ${dir}`;
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return `the temp directory could not be listed, so leftovers were not checked. ${kept}`;
  }
  if (names.length) {
    const counts = new Map();
    for (const name of names) {
      const prefix = name.replace(/-[^-]*$/, "");
      counts.set(prefix, (counts.get(prefix) ?? 0) + 1);
    }
    const lines = [...counts.keys()].sort().map((prefix) => `  ${counts.get(prefix)} ${prefix}`);
    return `${names.length} entries were left in the temp directory, by prefix:\n${lines.join("\n")}\n${kept}`;
  }
  try {
    rmdirSync(dir);
  } catch {
    return `the empty temp directory could not be removed. ${kept}`;
  }
  return null;
}

const failures = [await runTests()];
if (interrupted) {
  failures.push(`the run was interrupted (${interrupted})`);
}
failures.push(checkDirectory());

const failed = failures.filter(Boolean);
if (failed.length) {
  process.stderr.write(failed.map((failure) => `test:leftovers: ${failure}\n`).join(""));
  process.exitCode = 1;
} else {
  process.stdout.write("test:leftovers: tests passed and nothing was left in the private TMPDIR.\n");
}
