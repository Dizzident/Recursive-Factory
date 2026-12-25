/**
 * scripts/host-updater.sh (report only). Each test runs a copy whose child PATH starts with a folder of fakes: `docker`
 * answers from files, `curl` must never be called, and `git` records the call and runs the real git, so ancestry and
 * missing commits behave as they do on a server. git runs as the checkout's owner: as root the checkout is another
 * user's and the real setpriv switches to it; as anyone else a fake records setpriv's arguments and runs the command.
 * keyctl is always a fake, which marks what it starts: a container's seccomp filter may refuse the kernel's keyrings, so
 * no test here shows that a real new session keyring hides the caller's keys.
 */
import { spawnSync, type StdioOptions } from "node:child_process";
import { chmodSync, chownSync, closeSync, existsSync, lchownSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { beforeEach, describe, expect, it } from "vitest";

import { resolveDatabasePath } from "@/lib/db/connection";
import { UPDATER_OUTCOMES, readUpdaterStatus } from "@/lib/host-updater/status";
import { createImprovementTaskFromPlaybook, listAllSessions, patchImprovementTask, transitionSessionStatus, updateSessionReflectionStatus } from "@/lib/mock-db";

import { makePassableTempDir } from "./temp";

const root = resolve(__dirname, "..");
const source = readFileSync(resolve(root, "scripts", "host-updater.sh"), "utf8");
const realGit = spawnSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
const realStat = spawnSync("bash", ["-c", "command -v stat"], { encoding: "utf8" }).stdout.trim();
const PROJECT = "p-recursive-factory";
const APP = "0123456789ab";
const isRoot = process.getuid?.() === 0;
/** The checkout's owner: another user when the tests run as root, else the one running them. */
const OWNER_UID = isRoot ? 19000 : process.getuid!();
const OWNER_GID = isRoot ? 19000 : process.getgid!();
const account = (gid: number) => `deploy:x:${OWNER_UID}:${gid}::/nonexistent:/bin/sh\n`;

let dir: string;
let checkout: string;
let stateDir: string;
let deployedSha: string;

const at = (...parts: string[]) => join(dir, ...parts);
const write = (name: string, text: string, mode = 0o600) => {
  writeFileSync(at(name), text);
  chmodSync(at(name), mode);
};
const lines = (name: string) => (existsSync(at(name)) ? readFileSync(at(name), "utf8").split("\n").filter(Boolean) : []);

/**
 * As root, gives a file or folder and everything in it to the checkout's owner. The checkout's .data is left alone: the
 * updater makes its status folder as root and refuses one that is anyone else's.
 */
function give(path: string): void {
  if (!isRoot) return;
  lchownSync(path, OWNER_UID, OWNER_GID);
  if (lstatSync(path).isDirectory()) for (const name of readdirSync(path)) if (join(path, name) !== join(checkout, ".data")) give(join(path, name));
}

function git(...args: string[]): string {
  const env = {
    PATH: process.env.PATH,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid"
  } as unknown as NodeJS.ProcessEnv;
  const owner = isRoot ? { uid: OWNER_UID, gid: OWNER_GID } : {};
  const result = spawnSync("git", ["-C", checkout, ...args], { encoding: "utf8", env, ...owner });
  expect(result.status, `git ${args.join(" ")}: ${result.stderr}`).toBe(0);
  return result.stdout.trim();
}

function commit(file: string, text: string): string {
  mkdirSync(join(checkout, "lib"), { recursive: true });
  writeFileSync(join(checkout, file), text);
  give(checkout);
  git("add", "-A");
  git("commit", "-q", "-m", file);
  return git("rev-parse", "HEAD");
}
const schema = (version: number) => `export const CURRENT_DATA_SCHEMA_VERSION = "${version}";\n`;

interface AppState {
  status?: string;
  head?: string | null;
  schemaVersion?: number;
  busy?: string[];
}
const stateLine = ({ status = "empty", head = null, schemaVersion = 25, busy = [] }: AppState = {}) =>
  JSON.stringify({ projectId: PROJECT, integration: { status, head }, dataSchemaVersion: schemaVersion, busy });
const appSays = (state: AppState = {}) => write("state.json", `${stateLine(state)}\n`);

const script = () => at("updater.sh");
const config = () => at("updater.conf");

function run(args: string[] = [], env: Record<string, string> = {}) {
  const result = spawnSync("bash", ["-p", script(), "--config", config(), ...args], {
    env: { PATH: process.env.PATH, ...env } as unknown as NodeJS.ProcessEnv,
    encoding: "utf8",
    timeout: 20_000
  });
  return { status: result.status, out: result.stdout, err: result.stderr };
}

const statusFile = () => join(checkout, ".data", "updater-status", "status.json");
const report = () => JSON.parse(readFileSync(statusFile(), "utf8")) as Record<string, unknown>;
const logText = () => readFileSync(join(stateDir, "updater.log"), "utf8");
const record = (sha: string) => expect(run(["--record-deployed", sha]).status).toBe(0);

/** One pass after the given commit was recorded as running. */
function pass(state: AppState = {}, deployed = deployedSha) {
  record(deployed);
  appSays(state);
  return run();
}

beforeEach(() => {
  dir = makePassableTempDir("rf-updater-");
  checkout = at("checkout");
  stateDir = at("state");
  mkdirSync(checkout, { mode: 0o755 });
  mkdirSync(at("bin"));
  chmodSync(at("bin"), 0o755);
  give(checkout);
  git("init", "-q", "-b", "main");
  writeFileSync(join(checkout, ".gitignore"), ".data/\n.env\n");
  writeFileSync(join(checkout, "docker-compose.yml"), "services: {}\n");
  writeFileSync(join(checkout, ".env"), "SESSION_SECRET=planted-env-secret\n");
  deployedSha = commit("lib/mock-db.ts", schema(25));
  chmodSync(checkout, 0o755);
  chmodSync(join(checkout, ".git"), 0o755);
  give(checkout);
  // git, run as the owner, appends to these.
  for (const log of ["git.log", "env.log", "ids.log"]) {
    write(log, "", 0o644);
    give(at(log));
  }
  write("passwd", account(OWNER_GID), 0o644);

  write(
    "bin/docker",
    `#!/bin/sh
d='${dir}'
echo "$*" >> "$d/docker.log"
env >> "$d/env.log"
echo "docker sid=$(cut -d' ' -f6 /proc/$$/stat)" >> "$d/ids.log"
env | sed 's/^/docker env /' >> "$d/ids.log"
case "$*" in
  *" ps -q app") if [ -f "$d/nested" ]; then mv "$d/nested" "$d/nested.done"; bash -p '${script()}' --config '${config()}' > /dev/null 2>&1; echo $? > "$d/nested.exit"
      [ -e '${statusFile()}' ] && echo wrote > "$d/nested.report"
      bash -p '${script()}' --config '${config()}' --record-deployed 1111111 > /dev/null 2>&1; echo $? > "$d/nested.record"; fi
    cat "$d/ps" ;;
  "inspect "*) cat "$d/started" ;;
  *" exec -T app node scripts/host-updater-state.mjs "*)
    if [ -f "$d/real-db" ]; then
      while [ "$1" != scripts/host-updater-state.mjs ]; do shift; done
      shift
      RF_DB_PATH="$(cat "$d/real-db")" exec '${process.execPath}' '${resolve(root, "scripts", "host-updater-state.mjs")}' "$@"
    fi
    cat "$d/state.json"; exit "$(cat "$d/state.exit")" ;;
  *) exit 99 ;;
esac
`,
    0o755
  );
  write(
    "bin/git",
    `#!/bin/sh
d='${dir}'
echo "$*" >> "$d/git.log"
env >> "$d/env.log"
env | sed 's/^/git env /' >> "$d/ids.log"
ls -l /proc/$$/fd | sed 's/^/git fd /' >> "$d/ids.log"
echo "git cwd=$(pwd -P)" >> "$d/ids.log"
echo "git keyring=\${FAKE_KEYRING:-callers}" >> "$d/ids.log"
echo "git uid=$(id -u) gid=$(id -g) groups=$(id -G) nnp=$(awk '/^NoNewPrivs:/ {print $2}' /proc/self/status) sid=$(cut -d' ' -f6 /proc/$$/stat)" >> "$d/ids.log"
if [ -f "$d/git.fail" ] && echo "$*" | grep -qF -f "$d/git.fail"; then exit 128; fi
exec '${realGit}' "$@"
`,
    0o755
  );
  // Stands in for \`keyctl session - <command...>\`, which prints the new keyring's number on stderr and runs the command.
  write("bin/keyctl", `#!/bin/sh\necho "$*" >> '${at("keyctl.log")}'\n[ "$1 $2" = "session -" ] || exit 64\nshift 2\necho "Joined session keyring: 1" >&2\nFAKE_KEYRING=new exec "$@"\n`, 0o755);
  write("bin/getent", `#!/bin/sh\n[ "$1" = passwd ] && grep "^[^:]*:[^:]*:$2:" '${at("passwd")}'\n`, 0o755);
  if (!isRoot) {
    write("bin/setpriv", `#!/bin/sh\necho "$*" >> '${at("setpriv.log")}'\nwhile [ "\${1#--}" != "$1" ]; do shift; done\nexec "$@"\n`, 0o755);
  }
  // Reports the path named in `foreign` as another user's, and in `rootowned` as root's, which only root could really arrange.
  // It also lists the files it was started with, and answers for the checkout's owner as `ownerstat` says.
  write("bin/stat", `#!/bin/sh\nls -l /proc/$$/fd >> '${at("stat.fds")}'\nif [ -f '${at("ownerstat")}' ] && [ "$2" = %u ] && [ "$4" = '${checkout}' ]; then . '${at("ownerstat")}'; fi\nif [ -f '${at("rootowned")}' ] && [ "$2" = %u ] && [ "$4" = "$(cat '${at("rootowned")}')" ]; then echo 0; exit 0; fi\nif [ -f '${at("foreign")}' ] && [ "$2" = %u ] && [ "$4" = "$(cat '${at("foreign")}')" ]; then echo 19000; exit 0; fi\nexec '${realStat}' "$@"\n`, 0o755);
  write("bin/curl", `#!/bin/sh\necho "$*" >> '${at("curl.log")}'\n`, 0o755);
  write("ps", `${APP}\n`);
  write("started", "2026-12-23T10:00:00.123456789Z\n");
  write("state.exit", "0\n");

  const replaced = source.replace(/^FIXED_PATH=(.*)$/m, `FIXED_PATH=${at("bin")}:$1`);
  expect(replaced).not.toBe(source);
  write("updater.sh", replaced, 0o700);
  write("updater.conf", `# test\nDEPLOY_CHECKOUT=${checkout}\nSTATE_DIR=${stateDir}\nCOMPOSE_PROJECT=rf\n`);
});

describe("what a pass reports", () => {
  it("nothing to compare with until a deployed commit is recorded, and then asks docker nothing", () => {
    const result = run();
    expect(result.status).toBe(0);
    expect(report()).toMatchObject({ outcome: "no_record", candidate: null, deployed: null, schemaChanged: null });
    expect(lines("docker.log")).toEqual([]);
  });

  it.each(["main", "HEAD~0", "$(id)", "abc123", "a".repeat(41)])("refuses %s as a commit id without asking git", (bad) => {
    const result = run(["--record-deployed", bad]);
    expect(result.status).not.toBe(0);
    expect(result.err).toContain("give the commit as 7 to 40 hex digits");
    expect(lines("git.log").filter((call) => call.includes("rev-parse"))).toEqual([]);
    expect(existsSync(join(stateDir, "deployed"))).toBe(false);
  });

  it("records a deployed commit by its full id, and refuses one the checkout does not have", () => {
    expect(run(["--record-deployed", deployedSha.slice(0, 8)]).status).toBe(0);
    expect(readFileSync(join(stateDir, "deployed"), "utf8")).toBe(`${deployedSha}\n`);
    expect(run(["--record-deployed", "1".repeat(40)]).status).not.toBe(0);
    expect(readFileSync(join(stateDir, "deployed"), "utf8")).toBe(`${deployedSha}\n`);
  });

  it("no new version", () => {
    expect(pass().status).toBe(0);
    expect(report()).toMatchObject({ outcome: "up_to_date", candidate: null, deployed: deployedSha });
  });

  it("a main the operator moved, and whether the database format differs", () => {
    const newer = commit("lib/other.ts", "x\n");
    expect(pass().status).toBe(0);
    expect(report()).toMatchObject({ outcome: "update_waiting", candidate: newer, deployed: deployedSha, schemaChanged: false });

    const migrated = commit("lib/mock-db.ts", schema(26));
    expect(pass().status).toBe(0);
    expect(report()).toMatchObject({ candidate: migrated, schemaChanged: true });

    const unreadable = commit("lib/mock-db.ts", "nothing here\n");
    expect(pass().status).toBe(0);
    expect(report()).toMatchObject({ candidate: unreadable, schemaChanged: null });
  });

  it("main ahead of integration: the candidate is main", () => {
    const newer = commit("lib/other.ts", "x\n");
    pass({ status: "ready", head: deployedSha });
    expect(report()).toMatchObject({ outcome: "update_waiting", candidate: newer });
  });

  it("main and integration diverged: the candidate is main, and nothing is merged", () => {
    git("checkout", "-q", "-b", "side");
    const side = commit("lib/side.ts", "s\n");
    git("checkout", "-q", "main");
    const newer = commit("lib/other.ts", "x\n");
    pass({ status: "ready", head: side });
    expect(report()).toMatchObject({ outcome: "update_waiting", candidate: newer });
    expect(git("rev-parse", "main")).toBe(newer);
  });

  it("integration ahead of main is never brought onto main (moving main is not accepted)", () => {
    git("checkout", "-q", "-b", "side");
    const ahead = commit("lib/side.ts", "s\n");
    git("checkout", "-q", "main");
    pass({ status: "ready", head: ahead });
    expect(report()).toMatchObject({ outcome: "up_to_date", candidate: null });
    expect(git("rev-parse", "main")).toBe(deployedSha);
    expect(lines("docker.log").join("\n")).not.toMatch(/bundle/);
    expect(lines("git.log").join("\n")).not.toMatch(/\b(merge|bundle|fetch|update-ref)\b/);
  });

  it("says it cannot compare when the server lacks the integration commit, or there is none to name", () => {
    for (const head of ["2".repeat(40), null]) {
      expect(pass({ status: "ready", head }).status).toBe(0);
      expect(report()).toMatchObject({ outcome: "integration_unavailable", candidate: null });
    }
  });

  it.each([
    [["planning_task"], "busy"],
    [["playbook_run", "workflow_step"], "busy"],
    [["unknown_status"], "busy"],
    [["integration_attention"], "integration_attention"],
    [["integration_attention", "plan_job"], "busy"]
  ])("skips while %j (%s), naming no candidate", (busy, outcome) => {
    commit("lib/other.ts", "x\n");
    const attention = busy.includes("integration_attention");
    expect(pass({ busy, status: attention ? "attention" : "empty" }).status).toBe(0);
    expect(report()).toMatchObject({ outcome, candidate: null, deployed: deployedSha });
  });

  it("reads the real helper's output from a real database", () => {
    // The seeded sessions are still in progress; end them.
    for (const session of listAllSessions()) {
      transitionSessionStatus(session.id, "completed", { skipReflection: true });
      updateSessionReflectionStatus(session.id, "completed");
    }
    write("real-db", resolveDatabasePath());
    const replaced = readFileSync(config(), "utf8");
    write("updater.conf", `${replaced}FACTORY_PROJECT_ID=p-recursive-core\n`);
    record(deployedSha);
    expect(run().status).toBe(0);
    expect(report()).toMatchObject({ outcome: "up_to_date" });
    const task = createImprovementTaskFromPlaybook({ projectId: "p-recursive-core", title: "t", detail: "d", recommendation: "r" })!;
    patchImprovementTask(task.id, { dispatchState: "planning" });
    expect(run().status).toBe(0);
    expect(report()).toMatchObject({ outcome: "busy" });
    expect(logText()).toContain("busy=planning_task");
  });

  it("writes a report the app accepts", () => {
    commit("lib/other.ts", "x\n");
    pass();
    process.env.RF_UPDATER_STATUS_DIR = join(checkout, ".data", "updater-status");
    try {
      expect(readUpdaterStatus()).toMatchObject({ state: "report", stale: false, report: { outcome: "update_waiting" } });
    } finally {
      delete process.env.RF_UPDATER_STATUS_DIR;
    }
  });
});

describe("what it cannot check ends the pass as check_failed", () => {
  const failed = (result: ReturnType<typeof run>) => {
    expect(result.status).not.toBe(0);
    expect(report()).toMatchObject({ outcome: "check_failed", candidate: null });
  };

  it.each([
    ["not JSON", "oops"],
    ["an extra field", stateLine().replace("{", '{"x":1,')],
    ["an unknown busy reason", stateLine({ busy: ["napping"] })],
    ["another project", stateLine().replace(PROJECT, "p-other")],
    ["two lines", `${stateLine()}\n${stateLine()}`],
    ["a head that is not a commit", stateLine({ status: "ready", head: "main" })],
    ["merging with no busy reason", stateLine({ status: "merging" })],
    ["nothing", ""]
  ])("the app's state is %s", (_name, output) => {
    record(deployedSha);
    write("state.json", output);
    failed(run());
  });

  it.each(["1", "124"])("the helper exits %s (124 is a timeout)", (code) => {
    record(deployedSha);
    appSays();
    write("state.exit", code);
    failed(run());
    expect(logText()).toContain(`step=app-state exit=${code}`);
  });

  it.each([
    ["no running app", ""],
    ["two containers", `${APP}\n${APP}\n`]
  ])("docker finds %s", (_name, ps) => {
    record(deployedSha);
    appSays();
    write("ps", ps);
    failed(run());
    expect(lines("docker.log").join("\n")).not.toContain("exec");
  });

  it("the app's start time is not a time", () => {
    record(deployedSha);
    appSays();
    write("started", "never\n");
    failed(run());
  });

  it("the deploy checkout is not clean", () => {
    record(deployedSha);
    appSays();
    writeFileSync(join(checkout, "stray"), "x");
    failed(run());
    expect(logText()).toContain("stopped: the deploy checkout is not clean");
    expect(lines("docker.log")).toEqual([]);
  });

  it("git cannot read part of the checkout, which status only warns about", () => {
    record(deployedSha);
    appSays();
    const hidden = join(checkout, "hidden");
    mkdirSync(hidden);
    writeFileSync(join(hidden, "stray"), "x");
    chmodSync(hidden, 0o000);
    try {
      failed(run());
    } finally {
      chmodSync(hidden, 0o755);
    }
    expect(logText()).toContain("step=status exit=0");
    expect(logText()).toContain("stopped: the deploy checkout is not clean, or git could not read all of it");
    expect(logText()).not.toContain("hidden");
    expect(lines("docker.log")).toEqual([]);
  });

  // git's own refusal of another user's repository, which an override would switch off.
  describe.skipIf(!isRoot)("as root, with a .git that is not the checkout owner's", () => {
    it("git refuses it", () => {
      record(deployedSha);
      appSays();
      chownSync(join(checkout, ".git"), 19001, 19001);
      failed(run());
      expect(logText()).toContain("step=status exit=128");
      expect(logText()).toContain("stopped: git status failed");
    });
  });

  it.each([
    ["git status", " status --porcelain", {}],
    ["the integration commit lookup", "5555555555", { status: "ready", head: "5".repeat(40) }]
  ])("%s fails", (_name, call, state) => {
    record(deployedSha);
    appSays(state);
    write("git.fail", `${call}\n`, 0o644);
    failed(run());
  });

  it("the branch does not exist", () => {
    write("updater.conf", `${readFileSync(config(), "utf8")}BRANCH=self-hosting\n`);
    record(deployedSha);
    appSays();
    failed(run());
  });

  it("the recorded commit is damaged", () => {
    record(deployedSha);
    writeFileSync(join(stateDir, "deployed"), "junk\n");
    failed(run());
  });

  it.each([
    ["can be written by the group", () => chmodSync(join(stateDir, "deployed"), 0o620)],
    [
      "is a link",
      () => {
        renameSync(join(stateDir, "deployed"), at("real-deployed"));
        symlinkSync(at("real-deployed"), join(stateDir, "deployed"));
      }
    ],
    ["belongs to another user", () => write("foreign", join(stateDir, "deployed"))]
  ])("the recorded commit is valid but its file %s", (_name, damage) => {
    record(deployedSha);
    appSays();
    damage();
    failed(run());
    expect(report()).toMatchObject({ deployed: null });
    expect(lines("docker.log")).toEqual([]);
  });
});

describe("what it refuses outright, writing no report", () => {
  const refused = () => {
    const result = run();
    expect(result.status).not.toBe(0);
    expect(existsSync(statusFile())).toBe(false);
    expect(lines("docker.log")).toEqual([]);
  };

  it.each([
    ["the checkout", () => chmodSync(checkout, 0o775)],
    [".git", () => chmodSync(join(checkout, ".git"), 0o757)],
    [".data", () => (mkdirSync(join(checkout, ".data")), chmodSync(join(checkout, ".data"), 0o777))],
    ["the status folder", () => (mkdirSync(join(checkout, ".data", "updater-status"), { recursive: true }), chmodSync(join(checkout, ".data", "updater-status"), 0o770))],
    ["the config file", () => chmodSync(config(), 0o620)],
    ["the state folder", () => (mkdirSync(stateDir), chmodSync(stateDir, 0o770))]
  ])("%s can be written by others", (_name, open) => {
    open();
    refused();
  });

  const foreign = [
    ["the config file", () => config()],
    ["the state folder", () => (mkdirSync(stateDir, { mode: 0o700 }), stateDir)],
    ["the status folder", () => (mkdirSync(join(checkout, ".data", "updater-status"), { recursive: true, mode: 0o700 }), join(checkout, ".data", "updater-status"))]
  ] as const;

  it.each(foreign)("%s is reported as another user's", (_name, make) => {
    write("foreign", make());
    refused();
  });

  // The same with a real owner, which only root can give.
  describe.skipIf(process.getuid?.() !== 0)("as root", () => {
    it.each(foreign)("%s belongs to another user", (_name, make) => {
      chownSync(make(), 19000, 19000);
      refused();
    });
  });

  it.each(["updater-status", ""])("a link in place of .data/%s is not followed", (inside) => {
    const target = at("target");
    mkdirSync(target, { mode: 0o755 });
    if (inside) mkdirSync(join(checkout, ".data"), { mode: 0o755 });
    symlinkSync(target, join(checkout, ".data", inside));
    expect(run().status).not.toBe(0);
    expect(readdirSync(target)).toEqual([]);
    expect(statSync(target).mode & 0o777).toBe(0o755);
  });

  it.each([
    ["an unknown key", "EXTRA=1\n"],
    ["a line that is not KEY=VALUE", "echo hi\n"],
    ["a command in a value", "BRANCH=$(touch PWNED)\n"],
    ["a relative path", "STATE_DIR=state\n"],
    ["a branch with ..", "BRANCH=main..x\n"],
    ["a compose project name that is none", "COMPOSE_PROJECT=Bad.Name\n"],
    ["a factory project id that is a pattern", "FACTORY_PROJECT_ID=.*\n"]
  ])("the config has %s", (_name, extra) => {
    write("updater.conf", `${readFileSync(config(), "utf8")}${extra}`);
    refused();
    expect(existsSync("PWNED")).toBe(false);
  });

  it("there is no config file", () => {
    write("updater.conf", "");
    refused();
  });
});

describe("a checkout whose owner git may not run as", () => {
  const refused = (message: string, args: string[] = []) => {
    const result = run(args);
    expect(result.status).not.toBe(0);
    expect(result.err).toContain(message);
    expect(existsSync(statusFile())).toBe(false);
    expect(existsSync(join(stateDir, "deployed"))).toBe(false);
    expect(lines("git.log")).toEqual([]);
    expect(lines("setpriv.log")).toEqual([]);
    expect(lines("docker.log")).toEqual([]);
  };
  const ownedByRoot = () => {
    if (isRoot) chownSync(checkout, 0, 0);
    else write("rootowned", checkout);
  };

  it.each([
    ["a pass", () => [] as string[]],
    ["--record-deployed", () => ["--record-deployed", deployedSha]]
  ])("refuses a root-owned checkout in %s", (_name, args) => {
    ownedByRoot();
    refused("the deploy checkout is owned by root", args());
  });

  it.each([
    ["stat fails", "exit 1"],
    ["stat fails after naming a user", `echo ${OWNER_UID}; exit 1`],
    ["stat answers no number", "echo nobody; exit 0"]
  ])("refuses an owner it cannot read: %s", (_name, answer) => {
    write("ownerstat", `${answer}\n`);
    refused("the deploy checkout's owner could not be read");
  });

  it("refuses an owner with no account", () => {
    write("passwd", "", 0o644);
    refused("the deploy checkout's owner has no account");
  });

  it("refuses an owner whose primary group is 0", () => {
    write("passwd", account(0), 0o644);
    refused("the deploy checkout's owner has group 0 as its primary group");
  });
});

describe("what git and the app's answer cannot do", () => {
  it("fetches nothing for a commit a partial clone lacks, whatever id the app names", () => {
    // The owner can write here, so a fetch would leave its mark.
    mkdirSync(at("remote"));
    give(at("remote"));
    write("upload-pack", `#!/bin/sh\ntouch '${at("remote", "fetched")}'\nexit 1\n`, 0o755);
    git("init", "-q", "--bare", at("remote", "remote.git"));
    for (const [key, value] of [
      ["core.repositoryformatversion", "1"],
      ["extensions.partialclone", "origin"],
      ["remote.origin.url", at("remote", "remote.git")],
      ["remote.origin.promisor", "true"],
      ["remote.origin.uploadpack", at("upload-pack")]
    ]) {
      git("config", "--local", key!, value!);
    }
    expect(pass({ status: "ready", head: "3".repeat(40) }).status).toBe(0);
    expect(report()).toMatchObject({ outcome: "integration_unavailable" });
    expect(existsSync(at("remote", "fetched"))).toBe(false);
  });

  it("does not record the commit a branch points at when the branch is named like a short id", () => {
    const other = commit("lib/other.ts", "x\n");
    const short = deployedSha.slice(0, 9);
    git("branch", short, other);
    expect(run(["--record-deployed", short]).status).not.toBe(0);
    expect(existsSync(join(stateDir, "deployed"))).toBe(false);
  });

  it("does not take in an answer of any size", () => {
    record(deployedSha);
    // Valid in form, so only the size limit can refuse it: without one this pass reports "busy".
    write("state.json", `${stateLine({ busy: Array(1000).fill("plan_job") })}\n`);
    expect(run().status).not.toBe(0);
    expect(report()).toMatchObject({ outcome: "check_failed" });
  });
});

describe("how it runs", () => {
  it("lets one run at a time: the second exits, writes no report and cannot record", () => {
    record(deployedSha);
    appSays();
    write("nested", "");
    expect(run().status).toBe(0);
    expect(lines("nested.exit")).toEqual(["0"]);
    expect(lines("nested.report")).toEqual([]);
    expect(lines("nested.record")).toEqual(["1"]);
    expect(logText()).toContain("another run holds the lock");
    expect(logText().match(/outcome=/g)).toHaveLength(1);
  });

  it("only looks: no docker or git call that builds, starts, stops, fetches or moves anything", () => {
    commit("lib/other.ts", "x\n");
    pass({ status: "ready", head: deployedSha });
    pass({ busy: ["plan_job"] });
    const docker = lines("docker.log");
    expect(docker.length).toBeGreaterThan(0);
    for (const call of docker) {
      expect(call).toMatch(/^(compose --project-name rf --project-directory \S+ -f \S+ (ps -q app|exec -T app node scripts\/host-updater-state\.mjs --project p-recursive-factory --since 2026-12-23T10:00:00Z)|inspect --format \{\{\.State\.StartedAt\}\} 0123456789ab)$/);
    }
    for (const call of lines("git.log")) {
      expect(call).toMatch(/^-c core\.hooksPath=\/dev\/null -c core\.fsmonitor=false --no-replace-objects --no-optional-locks -C \S+ (rev-parse|status|show) /);
    }
    expect(lines("git.log").join("\n")).not.toContain("safe.directory");
    expect(lines("curl.log")).toEqual([]);
  });

  it("runs every git call as the checkout's owner, with no other group, no way back and a session of its own", () => {
    commit("lib/other.ts", "x\n");
    pass({ status: "ready", head: deployedSha });
    const ids = lines("ids.log");
    const gitCalls = ids.filter((line) => line.startsWith("git uid="));
    expect(gitCalls.length).toBe(lines("git.log").length);
    expect(gitCalls.length).toBeGreaterThan(0);
    const dockerSessions = new Set(ids.filter((line) => line.startsWith("docker sid=")).map((line) => line.split("=")[1]));
    expect(dockerSessions.size).toBeGreaterThan(0);
    for (const call of gitCalls) expect(dockerSessions).not.toContain(/ sid=(\d+)$/.exec(call)![1]);
    if (isRoot) {
      for (const call of gitCalls) expect(call).toMatch(/^git uid=19000 gid=19000 groups=19000 nnp=1 sid=\d+$/);
    } else {
      const setpriv = lines("setpriv.log");
      expect(setpriv.length).toBe(lines("git.log").length);
      for (const call of setpriv) {
        expect(call.startsWith(`--reuid=${OWNER_UID} --regid=${OWNER_GID} --clear-groups --no-new-privs git -c `)).toBe(true);
      }
    }
    const env = (who: string) => ids.filter((line) => line.startsWith(`${who} env `)).map((line) => line.slice(who.length + 5));
    expect(env("git")).toContain("HOME=/dev/null");
    expect(env("git").filter((line) => line.startsWith("DOCKER_CONFIG="))).toEqual([]);
    expect(env("docker")).toContain(`HOME=${stateDir}/home`);
    expect(env("docker")).toContain(`DOCKER_CONFIG=${stateDir}/docker`);
  });

  it("gives every git call a new session keyring, joined before it switches to the owner", () => {
    commit("lib/other.ts", "x\n");
    pass({ status: "ready", head: deployedSha });
    const seen = lines("ids.log").filter((line) => line.startsWith("git keyring="));
    expect(seen.length).toBe(lines("git.log").length);
    expect(new Set(seen)).toEqual(new Set(["git keyring=new"]));
    // keyctl starts setpriv, not the other way round: the owner's process never holds the caller's keyring.
    const joins = lines("keyctl.log");
    expect(joins.length).toBe(seen.length);
    for (const call of joins) expect(call).toMatch(/^session - (sh -c exec "\$@" 2>&1 sh )?setpriv --reuid=/);
  });

  it("starts no git when it cannot join a new session keyring", () => {
    record(deployedSha);
    appSays();
    write("bin/keyctl", "#!/bin/sh\nexit 1\n", 0o755);
    write("git.log", "", 0o644);
    expect(run().status).not.toBe(0);
    expect(report()).toMatchObject({ outcome: "check_failed" });
    expect(lines("git.log")).toEqual([]);
  });

  it("hands git no file the caller left open, and not the caller's folder", () => {
    appSays();
    writeFileSync(at("caller-file"), "x");
    const file = openSync(at("caller-file"), "r");
    try {
      // Open as descriptors 3 and 12, below and above the lock's 9.
      const stdio: StdioOptions = ["ignore", "pipe", "pipe", file, ...Array<"ignore">(8).fill("ignore"), file];
      for (const args of [["--record-deployed", deployedSha], []]) {
        const result = spawnSync("bash", ["-p", script(), "--config", config(), ...args], { cwd: dir, env: { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv, stdio, timeout: 20_000 });
        expect(result.status).toBe(0);
      }
    } finally {
      closeSync(file);
    }
    // The script itself does get them, so their absence below is the script's doing.
    expect(lines("stat.fds").join("\n")).toContain(at("caller-file"));
    const ids = lines("ids.log");
    expect(ids.filter((line) => line.startsWith("git fd ")).length).toBeGreaterThan(0);
    expect(ids.filter((line) => line.startsWith("git fd ") && line.includes("caller-file"))).toEqual([]);
    const folders = ids.filter((line) => line.startsWith("git cwd="));
    expect(folders.length).toBeGreaterThan(0);
    expect(new Set(folders)).toEqual(new Set(["git cwd=/"]));
  });

  it("starts no git when it cannot list the files it would hand over", () => {
    record(deployedSha);
    appSays();
    const copy = readFileSync(script(), "utf8");
    const blind = copy.replace("/proc/$BASHPID/fd/", at("no-such-folder/"));
    expect(blind).not.toBe(copy);
    write("updater.sh", blind, 0o700);
    write("git.log", "", 0o644);
    expect(run().status).not.toBe(0);
    expect(report()).toMatchObject({ outcome: "check_failed" });
    expect(lines("git.log")).toEqual([]);
    expect(logText()).toContain("step=status exit=126");
  });

  it("holds no code that builds, deploys, backs up, fetches or moves a branch", () => {
    const code = source
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n");
    expect(code).not.toMatch(/\b(compose|docker)\b[^\n]*\s(build|up|down|stop|restart|rm|kill|run|tag|pull|push|prune|create)\b/);
    expect(code).not.toMatch(/git_checkout\s+(?!rev-parse|status|show)\S/);
    expect(code).not.toMatch(/deploy-web|ci-local|\bcurl\b|\.backup\b|\.env\b/);
    expect(code).not.toContain("safe.directory");
  });

  it("gives its children none of the caller's environment", () => {
    const planted = {
      COMPOSE: "planted",
      RF_HOST_PORT: "planted",
      RF_BUILD_ID: "planted",
      COMPOSE_PROJECT_NAME: "planted",
      DOCKER_HOST: "planted",
      http_proxy: "planted",
      SSL_CERT_FILE: "planted",
      GIT_DIR: "planted",
      GIT_CONFIG_COUNT: "planted",
      SSH_AUTH_SOCK: "planted"
    };
    appSays();
    expect(run(["--record-deployed", deployedSha], planted).status).toBe(0);
    expect(run([], planted).status).toBe(0);
    const env = lines("env.log");
    expect(env.filter((line) => line.includes("planted"))).toEqual([]);
    expect(env).toContain(`DOCKER_CONFIG=${stateDir}/docker`);
    expect(env).toContain(`HOME=${stateDir}/home`);
    expect(env).toContain("GIT_CONFIG_GLOBAL=/dev/null");
    expect(env).toContain("GIT_NO_LAZY_FETCH=1");
    expect(env).toContain("GIT_ALLOW_PROTOCOL=none");
  });

  it("keeps the report and log private, leaves .env alone and no temp file behind", () => {
    const before = readFileSync(join(checkout, ".env"), "utf8");
    pass();
    pass();
    expect(statSync(statusFile()).mode & 0o777).toBe(0o600);
    expect(statSync(join(checkout, ".data", "updater-status")).mode & 0o777).toBe(0o700);
    expect(statSync(join(stateDir, "updater.log")).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(checkout, ".data", "updater-status"))).toEqual(["status.json"]);
    expect(readFileSync(join(checkout, ".env"), "utf8")).toBe(before);
    expect(logText() + readFileSync(statusFile(), "utf8")).not.toContain("planted-env-secret");
  });

  it.each(["before a deployed commit is recorded", "after one is recorded"])("leaves nothing behind and claims no outcome when the report cannot be saved, %s", (when) => {
    if (when === "after one is recorded") {
      record(deployedSha);
      appSays();
    }
    const folder = join(checkout, ".data", "updater-status");
    mkdirSync(folder, { recursive: true });
    chmodSync(join(checkout, ".data"), 0o755);
    chmodSync(folder, 0o700);
    mkdirSync(join(folder, "status.json"));
    expect(run().status).not.toBe(0);
    expect(readdirSync(folder)).toEqual(["status.json"]);
    expect(logText()).not.toContain("outcome=");
    expect(logText()).toContain("the report could not be saved");
  });

  it("closes a status folder compose made with a wider mode", () => {
    mkdirSync(join(checkout, ".data", "updater-status"), { recursive: true });
    chmodSync(join(checkout, ".data", "updater-status"), 0o755);
    expect(run().status).toBe(0);
    expect(statSync(join(checkout, ".data", "updater-status")).mode & 0o777).toBe(0o700);
  });

  it("is executable, valid bash", () => {
    expect(statSync(resolve(root, "scripts", "host-updater.sh")).mode & 0o111).not.toBe(0);
    expect(spawnSync("bash", ["-n", resolve(root, "scripts", "host-updater.sh")]).status).toBe(0);
  });

  it("writes only outcome codes and busy reasons the app and the helper know", () => {
    const codes = new Set([...source.matchAll(/^\s*report ([a-z_]+) /gm)].map((match) => match[1]!));
    expect([...codes].sort()).toEqual([...UPDATER_OUTCOMES].sort());
    const accepted = /^reason='"\(([a-z_|]+)\)"'$/m.exec(source)![1]!.split("|").sort();
    const helper = readFileSync(resolve(root, "scripts", "host-updater-state.mjs"), "utf8");
    expect([...new Set([...helper.matchAll(/busy\.add\("([a-z_]+)"\)/g)].map((match) => match[1]!))].sort()).toEqual(accepted);
  });
});

describe("compose", () => {
  const compose = readFileSync(resolve(root, "docker-compose.yml"), "utf8");

  it("mounts the status folder read-only into the app only, where the app looks, with no writable mount over it", () => {
    const mounts = [...compose.matchAll(/^ {6}- (\S*updater-status\S*)$/gm)].map((match) => match[1]);
    expect(mounts).toEqual(["./.data/updater-status:/srv/recursive-factory/updater-status:ro"]);
    const app = /^ {2}app:\n([\s\S]*?)(?=^ {2}agent-host:)/m.exec(compose)![1]!;
    expect(app).toContain(mounts[0]);
    expect(compose).not.toMatch(/^ {6}- (\.\/?|\.\/\.data\/?|\/srv\/recursive-factory\/?)?:/m);
    expect(compose).not.toContain("docker.sock");
  });
});
