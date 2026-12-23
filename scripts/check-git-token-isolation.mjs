#!/usr/bin/env node
// Checks, as root, that a project user cannot reach the git key or the git user's files. It runs after every web deploy
// (scripts/deploy-web.sh) against the live mirror folders, and in CI with --fresh-root against a temporary root of its
// own, which says nothing about the live container. By hand, in the deployed container:
//   docker compose exec app node scripts/check-git-token-isolation.mjs
//
// It starts a git process the way lib/project-user-runtime.ts (runAsGitNetworkUser) does, copying rather than calling
// that code, and confirms that a project user cannot read its environment, find the key in any command line, or open a
// mirror or another project's hand-over file. Each of these has a control that shows the check can fail. A check that
// is refused, allowed or could not be run is told apart, and only the expected answer passes.
//
// The key is a dummy: a new random value each run. The script never reads the app's stored GitHub token, the database
// or the real rf-git process's environment; the only other process's environment it reads is that of the stand-in git
// process it starts itself, which gets an explicit environment. The dummy is never written to a file or to output.
//
// In the live folders it changes and removes nothing it did not create: it makes its own mirrors/check-* mirror and
// exchange/op-check-* hand-over file, closed from the start, and removes those two. Real mirrors are only inspected.
// An interrupted run can leave them behind. No network.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, chownSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

import {
  checkLayout,
  createClosedDirectory,
  createClosedFile,
  errorCode,
  isGone,
  listMirrors,
  OPEN,
  probe,
  randomName,
  READ,
  resultLine,
  SEARCH,
  verdict
} from "./git-token-isolation-layout.mjs";

const args = process.argv.slice(2);
if (args.some((arg) => arg !== "--fresh-root")) {
  console.error("Unknown argument. The only one is --fresh-root.");
  process.exit(2);
}
const freshRoot = args.includes("--fresh-root");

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
const DUMMY = `dummy-isolation-check-${randomBytes(24).toString("hex")}`;

const CHECK = {
  settings: "the uid settings are usable and the git user is outside the project range",
  start: "a project user can be started",
  entries: "the check's own mirror and hand-over file are created closed",
  keyHeld: "the stand-in git process holds the dummy key in its environment",
  environment: "a project user cannot read that environment",
  commandLines: "the key is in no command line",
  mirror: "a project user cannot open a mirror",
  handOver: "a project user cannot open another project's hand-over file",
  gitControl: "control: the git user can open the check's mirror",
  readerControl: "control: the other project's user can read the hand-over file",
  selfControl: "control: a project user can read the environment of its own process",
  searchControl: "control: the command-line search finds a key placed in arguments",
  realMirrors: "existing real mirrors are closed to project users"
};

const reported = new Set();
let failed = false;
function report(ok, what, detail = "") {
  reported.add(what);
  console.log(resultLine(ok, what, detail));
  if (!ok) failed = true;
}
const note = (text) => console.log(`note ${text}`);
const expectProbe = (what, expected, options) => {
  const { ok, detail } = verdict(probe(options), expected);
  report(ok, what, detail);
};

const settingsUsable =
  [GIT_UID, UID_MIN, UID_RANGE].every((value) => Number.isSafeInteger(value) && value > 0) &&
  UID_RANGE >= 2 &&
  (GIT_UID < UID_MIN || GIT_UID >= UID_MIN + UID_RANGE);

const created = [];
const children = [];
let temporaryRoot;
let notRun = "the check stopped early";

async function start(command, commandArgs, options) {
  const child = spawn(command, commandArgs, options);
  children.push(child);
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  return child;
}

/** A root of the check's own, set up as the container entrypoint sets up the live one. */
function buildFreshRoot() {
  temporaryRoot = mkdtempSync(join(tmpdir(), "rf-isolation-"));
  chmodSync(temporaryRoot, 0o711);
  for (const [name, mode] of [["mirrors", 0o711], ["exchange", 0o711], ["home", 0o700]]) {
    const path = join(temporaryRoot, name);
    mkdirSync(path);
    chmodSync(path, mode);
  }
  chownSync(join(temporaryRoot, "home"), GIT_UID, GIT_UID);
  return temporaryRoot;
}

/** The environment read, the command-line search and the two opens, with their controls. */
async function checkOwnEntries(root) {
  const mirror = createClosedDirectory(join(root, "mirrors"), randomName("check-"), created);
  const exchange = createClosedDirectory(join(root, "exchange"), randomName("op-check-"), created);
  const handOver = createClosedFile(join(exchange, "transfer.bundle"), "other project's code\n");
  // The mirror goes to the git user and stays 0700. The hand-over is opened only to the other project's group, as
  // the app hands a file over; both were confirmed closed above.
  chownSync(mirror, GIT_UID, GIT_UID);
  chownSync(handOver, 0, OTHER_PROJECT);
  chownSync(exchange, 0, OTHER_PROJECT);
  chmodSync(handOver, 0o640);
  chmodSync(exchange, 0o750);
  const init = spawnSync("git", ["init", "--bare", "-q"], {
    cwd: mirror,
    uid: GIT_UID,
    gid: GIT_UID,
    stdio: "ignore",
    timeout: 30_000,
    env: { PATH: process.env.PATH, HOME: mirror, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }
  });
  if (init.error || init.status !== 0) {
    report(false, CHECK.entries, `git init failed: ${init.error ? errorCode(init.error) : `exit code ${init.status}`}`);
    notRun = "the check's mirror could not be made";
    return undefined;
  }
  report(true, CHECK.entries);

  // A git process that stays alive while its stdin is open.
  const git = await start("git", ["cat-file", "--batch"], {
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
  await new Promise((resolve) => setTimeout(resolve, 200));

  // A process that has ended but is not yet collected would "refuse" its environment for the wrong reason.
  const running = () => {
    try {
      return !/^\d+ \(.*\) [ZX]/s.test(readFileSync(`/proc/${git.pid}/stat`, "utf8"));
    } catch {
      return false;
    }
  };
  // Without CAP_SYS_PTRACE (Docker's default) even root may not read another user's environment: that is stricter,
  // not a failure, and the project-user checks below still run.
  try {
    const rootView = readFileSync(`/proc/${git.pid}/environ`, "utf8");
    report(rootView.includes(DUMMY), CHECK.keyHeld);
  } catch (error) {
    const refused = /^(EACCES|EPERM)$/.test(errorCode(error));
    report(refused, CHECK.keyHeld, refused ? "not confirmed: even root cannot read it here, no ptrace capability" : errorCode(error));
  }
  const environment = probe({ uid: PROJECT, body: READ, args: [`/proc/${git.pid}/environ`] });
  const answer = verdict(environment, "refused");
  report(answer.ok && running(), CHECK.environment, answer.ok && !running() ? "the git process was not running" : answer.detail);

  expectProbe(CHECK.commandLines, "refused", { uid: PROJECT, body: SEARCH, input: DUMMY, search: true });
  expectProbe(CHECK.mirror, "refused", { uid: PROJECT, body: OPEN, args: [mirror] });
  expectProbe(CHECK.handOver, "refused", { uid: PROJECT, body: OPEN, args: [handOver] });

  expectProbe(CHECK.gitControl, "allowed", { uid: GIT_UID, body: OPEN, args: [mirror] });
  expectProbe(CHECK.readerControl, "allowed", { uid: OTHER_PROJECT, body: OPEN, args: [handOver] });
  expectProbe(CHECK.selfControl, "allowed", { uid: PROJECT, body: READ, args: ["/proc/self/environ"] });

  const planted = `dummy-isolation-check-control-${randomBytes(24).toString("hex")}`;
  const holder = await start(process.execPath, ["-e", "setInterval(() => {}, 1000)", planted], {
    uid: GIT_UID,
    gid: GIT_UID,
    cwd: "/",
    stdio: "ignore",
    env: { PATH: process.env.PATH }
  });
  try {
    expectProbe(CHECK.searchControl, "allowed", { uid: PROJECT, body: SEARCH, input: planted, search: true });
  } finally {
    holder.kill("SIGKILL");
  }
  return mirror;
}

/** Real mirrors: folder owners and modes, and that the git user can open each one and a project user cannot. */
function checkRealMirrors(root, ownMirror) {
  let problems = 0;
  let repositories = 0;
  const fail = (what, detail) => {
    problems += 1;
    report(false, what, detail);
  };
  for (const entry of listMirrors({ root, appUid: 0, gitUid: GIT_UID })) {
    if (entry.path === ownMirror) continue;
    const name = JSON.stringify(relative(root, entry.path));
    if (entry.kind === "gone") {
      note(`${name} disappeared while it was being checked`);
      continue;
    }
    if (entry.problem) {
      fail(`${name} is a closed mirror folder`, entry.problem);
    }
    if (entry.kind !== "repository" && entry.kind !== "leftover") continue;
    if (entry.kind === "leftover") {
      note(`${name} is left over from an interrupted or concurrent run of this check; it is not removed`);
    } else {
      repositories += 1;
    }
    const probes = [[`a project user cannot open ${name}`, "refused", PROJECT]];
    if (entry.kind === "repository") probes.push([`control: the git user can open ${name}`, "allowed", GIT_UID]);
    for (const [what, expected, uid] of probes) {
      const result = probe({ uid, body: OPEN, args: [entry.path] });
      if (result.outcome === "unknown" && isGone(entry.path)) {
        note(`${name} disappeared while it was being checked`);
        continue;
      }
      const { ok, detail } = verdict(result, expected);
      if (ok) report(true, what);
      else fail(what, detail);
    }
  }
  report(problems === 0, CHECK.realMirrors, repositories ? `${repositories} checked` : "none exist");
}

try {
  if (freshRoot) {
    console.log("Using a fresh temporary root. The live container's mirror folders are NOT checked by this run.");
  }
  report(settingsUsable, CHECK.settings);
  if (!settingsUsable) {
    notRun = "the uid settings are not usable";
  } else {
    const root = freshRoot
      ? buildFreshRoot()
      : process.env.RF_GIT_MIRROR_ROOT || join(dirname(process.env.RF_SOURCE_CODE_ROOT || "/srv/recursive-factory/code"), "git-mirrors");
    let layoutOk = true;
    for (const { label, problem } of checkLayout({ root, appUid: 0, gitUid: GIT_UID })) {
      report(!problem, label, problem);
      layoutOk &&= !problem;
    }
    const started = layoutOk ? verdict(probe({ uid: PROJECT, body: "" }), "allowed") : undefined;
    if (!started) {
      notRun = "the mirror folders are wrong or missing";
    } else {
      report(started.ok, CHECK.start, started.detail);
      if (!started.ok) {
        notRun = "a project user could not be started";
      } else {
        const ownMirror = await checkOwnEntries(root);
        checkRealMirrors(root, ownMirror);
      }
    }
  }
} catch (error) {
  report(false, "the check ran to its end", errorCode(error));
} finally {
  for (const child of children) {
    child.kill("SIGKILL");
  }
  for (const directory of [...created, ...(temporaryRoot ? [temporaryRoot] : [])]) {
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      report(false, `the check's own ${JSON.stringify(directory)} was removed`, errorCode(error));
    }
  }
  for (const what of Object.values(CHECK)) {
    if (!reported.has(what)) report(false, what, `not run: ${notRun}`);
  }
}

process.exit(failed ? 1 : 0);
