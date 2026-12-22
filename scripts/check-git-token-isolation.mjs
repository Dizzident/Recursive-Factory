#!/usr/bin/env node
// Operator check, in the deployed container as root: docker compose exec app node scripts/check-git-token-isolation.mjs
// Starts a git process the way lib/project-user-runtime.ts (runAsGitNetworkUser) does, with a dummy key, and confirms
// that a project user cannot read its environment, find the key in any command line, or open a mirror or another
// project's hand-over file. Creates its own directories and removes them again. Uses no real key and no network.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, chownSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

if (process.getuid?.() !== 0) {
  console.error("Run this as root inside the app container.");
  process.exit(2);
}

const GIT_UID = Number(process.env.RF_GIT_UID || "19000");
const UID_MIN = Number(process.env.RF_PROJECT_UID_MIN || "20000");
const UID_RANGE = Number(process.env.RF_PROJECT_UID_RANGE || "40000");
// Two ids at the top of the project range stand for two projects.
const PROJECT = UID_MIN + UID_RANGE - 1;
const OTHER_PROJECT = UID_MIN + UID_RANGE - 2;
const root =
  process.env.RF_GIT_MIRROR_ROOT || join(dirname(process.env.RF_SOURCE_CODE_ROOT || "/srv/recursive-factory/code"), "git-mirrors");
const DUMMY = `dummy-isolation-check-${process.pid}-${Date.now()}`;

const failures = [];
const expect = (ok, what) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};

function asUser(uid, code, ...args) {
  return spawnSync(process.execPath, ["-e", code, ...args], { uid, gid: uid, encoding: "utf8", env: { PATH: process.env.PATH } });
}

const created = [];
let child;
try {
  expect(GIT_UID > 0 && (GIT_UID < UID_MIN || GIT_UID >= UID_MIN + UID_RANGE), "the git user is outside the project range");
  for (const directory of [root, join(root, "exchange"), join(root, "mirrors")]) {
    mkdirSync(directory, { recursive: true });
    chmodSync(directory, 0o711);
  }

  const mirror = mkdtempSync(join(root, "mirrors", "check-"));
  created.push(mirror);
  chownSync(mirror, GIT_UID, GIT_UID);
  chmodSync(mirror, 0o700);
  spawnSync("git", ["init", "--bare", "-q"], { cwd: mirror, uid: GIT_UID, gid: GIT_UID, env: { PATH: process.env.PATH, HOME: mirror } });

  const exchange = mkdtempSync(join(root, "exchange", "op-check-"));
  created.push(exchange);
  const handOver = join(exchange, "transfer.bundle");
  writeFileSync(handOver, "other project's code\n");
  chownSync(handOver, 0, OTHER_PROJECT);
  chmodSync(handOver, 0o640);
  chownSync(exchange, 0, OTHER_PROJECT);
  chmodSync(exchange, 0o750);

  // A git process that stays alive while its stdin is open.
  child = spawn("git", ["cat-file", "--batch"], {
    cwd: mirror,
    uid: GIT_UID,
    gid: GIT_UID,
    stdio: ["pipe", "ignore", "ignore"],
    env: {
      PATH: process.env.PATH,
      HOME: mirror,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${DUMMY}`
    }
  });
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  await new Promise((resolve) => setTimeout(resolve, 200));

  // Without CAP_SYS_PTRACE (Docker's default) even root may not read another user's environment: that is stricter,
  // not a failure, and the project-user checks below still run.
  let rootView;
  try {
    rootView = readFileSync(`/proc/${child.pid}/environ`, "utf8");
  } catch (error) {
    if (!/EACCES|EPERM/.test(String(error?.code ?? error))) throw error;
  }
  if (rootView === undefined) {
    console.log("ok   even root cannot read the git process's environment here (no ptrace capability)");
  } else {
    expect(rootView.includes(DUMMY), "the running git process holds the key in its environment (root can see it)");
  }
  const read = asUser(PROJECT, "require('fs').readFileSync(process.argv[1])", `/proc/${child.pid}/environ`);
  expect(read.status !== 0 && /EACCES|EPERM/.test(read.stderr), "a project user cannot read that environment");

  const scan = asUser(
    PROJECT,
    `const fs = require("fs");
     const key = ["dummy", "isolation", ""].join("-") + process.argv[1];
     const found = fs.readdirSync("/proc").filter((p) => /^\\d+$/.test(p) && Number(p) !== process.pid).some((p) => {
       try { return fs.readFileSync("/proc/" + p + "/cmdline", "utf8").includes(key); } catch { return false; }
     });
     process.exit(found ? 1 : 0);`,
    // The key is passed in two parts, so the scanner's own command line does not contain it. The second part must not
    // start with "-": node read it as an option and failed, which looked like a found key.
    DUMMY.slice("dummy-isolation-".length)
  );
  expect(scan.status === 0, `the key is in no command line${scan.status === 0 ? "" : ` (${scan.status === 1 ? "found" : scan.stderr.trim().slice(0, 200)})`}`);

  for (const [path, what] of [
    [mirror, "a mirror"],
    [handOver, "another project's hand-over file"]
  ]) {
    const open = asUser(PROJECT, "const fs = require('fs'); const p = process.argv[1]; fs.statSync(p).isDirectory() ? fs.readdirSync(p) : fs.readFileSync(p)", path);
    expect(open.status !== 0 && /EACCES|EPERM/.test(open.stderr), `a project user cannot open ${what}`);
  }
} catch (error) {
  expect(false, `the check could not run: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  child?.kill("SIGKILL");
  for (const directory of created) {
    rmSync(directory, { recursive: true, force: true });
  }
}

process.exit(failures.length ? 1 : 0);
