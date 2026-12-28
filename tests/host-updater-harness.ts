/**
 * The harness for scripts/host-updater.sh (tests/host-updater.test.ts, tests/host-updater-cuts.ts). Each test runs a
 * copy whose fixed PATH starts with a folder of fakes: `docker` and `curl` are small node programs that answer from one
 * JSON file (containers, tags, images, the database's data version and holds, the agent host's paused conversations,
 * failures to play) and log every call; `date` and `sleep` read and move a fake clock. git is the real one, against
 * throwaway repositories: `origin` stands in for GitHub's `main`, `checkout` is the server's deploy checkout. As root
 * (GitHub CI) the copy runs as another user, since the updater refuses root, and every file is given to that user first.
 *
 * Kill points (tests/host-updater-cuts.ts): when the file `killat` holds a number N, the N-th event of the pass
 * kills it with SIGKILL right after the event, as a power cut would. Events are every docker call that changed the
 * fake's state and, in the script copy from `withKillPoints`, every saved step, state file, list of updates, request to
 * the app and checkout.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { expect } from "vitest";

import { UPDATE_FAILURES, UPDATER_OUTCOMES, readUpdaterHistory, readUpdaterStatus } from "@/lib/host-updater/status";

import { makePassableTempDir } from "./temp";

const root = resolve(__dirname, "..");
export const source = readFileSync(resolve(root, "scripts", "host-updater.sh"), "utf8");
const which = (name: string) => spawnSync("bash", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
const realDate = which("date");
export const isRoot = process.getuid?.() === 0;
const OWNER_UID = isRoot ? 19001 : process.getuid!();
const OWNER_GID = isRoot ? 19001 : process.getgid!();
export const START = Date.parse("2026-12-20T10:00:00Z") / 1000;
const LIMIT = 60_000;

export let dir: string;
export let origin: string;
export let checkout: string;
export let stateDir: string;
export let deployedSha: string;

export const at = (...parts: string[]) => join(dir, ...parts);
export const imageId = (label: string) => `sha256:${createHash("sha256").update(label).digest("hex")}`;
export const OLD_APP = imageId("old-app");
export const OLD_HOST = imageId("old-host");

export interface Container {
  id: string;
  image: string;
  running: boolean;
  restarts: number;
  started: number;
}
export interface DockerState {
  containers: Record<string, Container | undefined>;
  byId: Record<string, Container>;
  tags: Record<string, string>;
  created: Record<string, number>;
  images: Record<string, { schema: number; host: string; breaks: string }>;
  dbVersion: number;
  deploy: "auto" | "ask";
  busy: string[];
  fail: Record<string, boolean>;
  /** The one image whose hold-for-rollback run fails. */
  failHoldImage?: string;
  /** What the door to main says (scripts/host-update-door.mjs): allowed by default; "old" is an app without the script. */
  door?: "allow" | "wait" | "unchecked" | "unchecked-as-two" | "fail" | "old" | "other" | "allowed-but-failed" | "silent" | "big" | "hang";
  /** The real door instead: the bundled script, run with these settings (a test database and a test repository). */
  doorReal?: { script: string; env: Record<string, string> };
  /** Every question to the door: project, recorded commit, candidate. */
  doorAsked?: string[][];
  /** The one image whose hold-for-rollback is older than --hold-all. */
  oldHoldImage?: string;
  /** hold-for-rollback ends with 2 (a plan still being written). */
  planOpen?: boolean;
  /** How often hold-for-rollback ran in a one-off container. */
  holdRuns?: number;
  backups: { name: string; version: number; held: boolean }[];
  restores: { name: string; copy: string }[];
  holds: { image: string; dbVersion: number }[];
  /** Whether the database holds new tasks (hold-for-rollback wrote it; a restore brings back the backup's). */
  held: boolean;
  /** Whether a drain paused the agent host's conversations and no resume-all came since. */
  paused: boolean;
  /** Copies of failed versions in the backups folder, and their size, as the prune reports them. */
  savedCopies?: [number, number];
  ctl: string[];
  pruneKeep: string[];
  next: number;
  /** What the app reports as busy once the backup was taken: work that started during the build. */
  busyAfterBackup?: string[];
  copyEnvAfterBackup?: boolean;
  /** Every `compose up`: the service, its image, the checkout's commit at that moment and whether new tasks were held. */
  ups?: { service: string; image: string; head: string; heldAtStart: boolean }[];
}

function give(path: string): void {
  if (!isRoot) return;
  chownSync(path, OWNER_UID, OWNER_GID);
  if (lstatSync(path).isDirectory()) for (const name of readdirSync(path)) give(join(path, name));
}

export function gitIn(repo: string, ...args: string[]): string {
  const env = {
    PATH: process.env.PATH,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid"
  } as unknown as NodeJS.ProcessEnv;
  // As root, as the repository's owner: once a run gave the files to the updater's user (`give`), git refuses a
  // repository of another user, as it should.
  const owner = isRoot ? { uid: lstatSync(repo).uid, gid: lstatSync(repo).gid } : {};
  const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env, ...owner });
  expect(result.status, `git ${args.join(" ")}: ${result.stderr}`).toBe(0);
  return result.stdout.trim();
}
export const schema = (version: number) => `export const CURRENT_DATA_SCHEMA_VERSION = "${version}";\n`;

/** A commit on origin's main that changes the given files. */
export function commit(files: Record<string, string>): string {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(origin, name, ".."), { recursive: true });
    writeFileSync(join(origin, name), text);
  }
  // -f: a test may track a path that .gitignore ignores, as an agent's commit can.
  gitIn(origin, "add", "-A", "-f");
  gitIn(origin, "commit", "-q", "-m", Object.keys(files).join(" "));
  return gitIn(origin, "rev-parse", "HEAD");
}

export const docker = (): DockerState => JSON.parse(readFileSync(at("docker.json"), "utf8")) as DockerState;
export function setDocker(change: (state: DockerState) => void): void {
  const state = docker();
  change(state);
  writeFileSync(at("docker.json"), JSON.stringify(state));
}
export const dockerCalls = () =>
  readFileSync(at("docker.log"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { a: string[]; app?: string; host?: string; env: string[] });
export const notices = () => (existsSync(at("notify.log")) ? readFileSync(at("notify.log"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { a: string[]; bus?: string }) : []);
export const curlCalls = () => (existsSync(at("curl.log")) ? readFileSync(at("curl.log"), "utf8").split("\n").filter(Boolean) : []);
export const now = () => Number(readFileSync(at("now"), "utf8"));
export const setNow = (seconds: number) => writeFileSync(at("now"), `${seconds}\n`);

/** GitHub's answer for runs of a commit: one success on rf/integration and one on main unless told otherwise. */
export interface Run {
  sha: string;
  branch?: string;
  status?: string;
  conclusion?: string | null;
  path?: string;
  repo?: string;
  event?: string;
}
export function ci(...runs: Run[]): void {
  writeFileSync(
    at("runs.json"),
    JSON.stringify({
      total_count: runs.length,
      workflow_runs: runs.map((run) => ({
        head_sha: run.sha,
        head_branch: run.branch ?? "rf/integration",
        status: run.status ?? "completed",
        conclusion: run.conclusion === undefined ? "success" : run.conclusion,
        path: run.path ?? ".github/workflows/ci.yml",
        event: run.event ?? "push",
        head_repository: { full_name: run.repo ?? "example/factory" }
      }))
    })
  );
}
export const passed = (sha: string) => ci({ sha }, { sha, branch: "main" });
/** What the list of recent push runs shows, when it differs from the per-commit answers of ci(). */
export function listedRuns(...runs: Run[]): void {
  const saved = readFileSync(at("runs.json"), "utf8");
  ci(...runs);
  writeFileSync(at("list-runs.json"), readFileSync(at("runs.json"), "utf8"));
  writeFileSync(at("runs.json"), saved);
}

export function writeConfig(extra: Record<string, string | undefined> = {}): void {
  const values: Record<string, string | undefined> = {
    DEPLOY_CHECKOUT: checkout,
    COMPOSE_PROJECT: "recursive-factory",
    GITHUB_REPO: "example/factory",
    HOST_PORT: "3100",
    STATE_DIR: stateDir,
    REMOTE_URL: origin,
    WATCH_MINUTES: "3",
    SCHEDULER_WAIT_SECONDS: "120",
    ENV_FILE: at("live.env"),
    // The scratch folders lie on the host's /tmp, which other jobs fill: a free-space rule of the host's own would make
    // these tests depend on them (the disk_low test sets its own).
    MIN_FREE_GB: "0",
    ...extra
  };
  writeFileSync(at("updater.conf"), `# test\n${Object.entries(values).filter(([, value]) => value !== undefined).map(([key, value]) => `${key}=${value}`).join("\n")}\n`);
  chmodSync(at("updater.conf"), 0o600);
}

export function run(args: string[] = [], env: Record<string, string> = {}) {
  give(dir);
  const owner = isRoot ? { uid: OWNER_UID, gid: OWNER_GID } : {};
  const result = spawnSync("bash", [at("updater.sh"), "--config", at("updater.conf"), ...args], {
    env: { HOME: at("home"), DOCKER_HOST: "tcp://planted.invalid:2375", GIT_DIR: "/planted", ...env } as unknown as NodeJS.ProcessEnv,
    encoding: "utf8",
    timeout: LIMIT,
    ...owner
  });
  return { status: result.status, out: result.stdout, err: result.stderr };
}
export const statusFile = () => join(checkout, ".data", "updater-status", "status.json");
export const outcome = () => (JSON.parse(readFileSync(statusFile(), "utf8")) as { outcome: string }).outcome;
export const quiesceFile = () => join(checkout, ".data", "updater-status", "quiesce.json");
export const history = () => (JSON.parse(readFileSync(join(stateDir, "history.json"), "utf8")) as { updates: Record<string, unknown>[] }).updates;
export const lastUpdate = () => history().at(-1)!;
export const deployedRecord = () => readFileSync(join(stateDir, "deployed"), "utf8").trim();
export const logText = () => readFileSync(join(stateDir, "updater.log"), "utf8");
export const pass = () => {
  const result = run();
  expect(result.status, result.err).toBe(0);
  return outcome();
};

/** Node code for the fakes: counts an event and, at the one `killat` names, kills the pass (every updater.sh ancestor). */
const killPointCode = () => `function killPoint() {
  if (!fs.existsSync(${JSON.stringify(at("killat"))})) return;
  const count = Number(fs.existsSync(${JSON.stringify(at("count"))}) ? fs.readFileSync(${JSON.stringify(at("count"))}, "utf8") : "0") + 1;
  fs.writeFileSync(${JSON.stringify(at("count"))}, String(count));
  if (count !== Number(fs.readFileSync(${JSON.stringify(at("killat"))}, "utf8"))) return;
  for (let pid = process.ppid; pid > 1; ) {
    let stat, cmd;
    try { stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8"); cmd = fs.readFileSync("/proc/" + pid + "/cmdline", "utf8"); } catch { break; }
    const parent = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    if (cmd.includes("updater.sh")) { try { process.kill(pid, "SIGKILL"); } catch {} }
    pid = parent;
  }
}`;

function fakes(): void {
  const node = process.execPath;
  writeFileSync(
    at("bin", "date"),
    `#!/bin/sh\ncase " $* " in *" -d "*) exec ${realDate} "$@" ;; esac\nexec ${realDate} -d "@$(cat ${at("now")})" "$@"\n`
  );
  writeFileSync(at("bin", "sleep"), `#!/bin/sh\nn=$(cat ${at("now")})\necho $((n + \${1%%.*})) > ${at("now")}\n`);
  writeFileSync(
    at("bin", "curl"),
    `#!${node}
const fs = require("fs");
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(at("curl.log"))}, JSON.stringify(a) + "\\n");
const st = JSON.parse(fs.readFileSync(${JSON.stringify(at("docker.json"))}, "utf8"));
const url = a.find((x) => x.startsWith("http"));
if (url.endsWith("/login")) {
  const app = st.containers.app;
  const ok = app && app.running && !(st.images[app.image] && st.images[app.image].breaks === "login");
  process.stdout.write(ok ? "200" : "000");
  process.exit(ok ? 0 : 7);
}
if (fs.existsSync(${JSON.stringify(at("github-down"))})) process.exit(6);
// Only the list of recent runs, or only the query about one commit, fails.
if (!url.includes("head_sha=") && fs.existsSync(${JSON.stringify(at("list-down"))})) process.exit(6);
if (fs.existsSync(${JSON.stringify(at("sha-down"))}) && url.includes("head_sha=" + fs.readFileSync(${JSON.stringify(at("sha-down"))}, "utf8").trim())) process.exit(6);
// The list of recent runs (no head_sha) can differ from what a commit's own query gives: list-runs.json when present.
const list = ${JSON.stringify(at("list-runs.json"))};
process.stdout.write(fs.readFileSync(!url.includes("head_sha=") && fs.existsSync(list) ? list : ${JSON.stringify(at("runs.json"))}, "utf8"));
`
  );
  writeFileSync(
    at("bin", "docker"),
    `#!${node}
const fs = require("fs"), crypto = require("crypto");
const S = ${JSON.stringify(at("docker.json"))};
const st = JSON.parse(fs.readFileSync(S, "utf8"));
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(at("docker.log"))}, JSON.stringify({ a, app: process.env.RF_APP_IMAGE, host: process.env.RF_AGENT_HOST_IMAGE, env: Object.keys(process.env).sort() }) + "\\n");
const now = () => Number(fs.readFileSync(${JSON.stringify(at("now"))}, "utf8"));
const iso = (t) => new Date(t * 1000).toISOString().replace(".000Z", ".123456789Z");
const before = JSON.stringify(st);
const save = () => {
  const after = JSON.stringify(st);
  fs.writeFileSync(S, after);
  if (after !== before) killPoint();
};
${killPointCode()}
const out = (text) => { save(); process.stdout.write(text + "\\n"); process.exit(0); };
const fail = () => { save(); process.exit(1); };
const resolveRef = (ref) => (ref && ref.startsWith("sha256:") ? (st.images[ref] ? ref : undefined) : st.tags[ref]);
const restartsOf = (c) => (st.images[c.image] && st.images[c.image].breaks === "later" && now() >= c.started + 120 ? 1 : c.restarts);
if (a[0] === "compose") {
  const i = a.indexOf("-f") + 2;
  const [cmd, ...rest] = a.slice(i);
  if (cmd === "ps") { const c = st.containers[rest[1]]; c ? out(c.id) : out(""); }
  if (cmd === "exec") {
    const c = st.containers.app;
    if (!c || !c.running) fail();
    if (rest.includes("scripts/host-updater-state.mjs")) {
      if (st.fail.state) fail();
      const scheduler = st.images[c.image] && st.images[c.image].breaks === "scheduler" ? null : iso(now()).replace(".123456789Z", ".000Z");
      out(JSON.stringify({ projectId: rest[rest.indexOf("--project") + 1], deploy: st.deploy, dataSchemaVersion: st.dbVersion, busy: st.busy, schedulerRanAt: scheduler }));
    }
    if (rest.includes("dist/host-update-door.js")) {
      const args = rest.slice(rest.indexOf("dist/host-update-door.js") + 1);
      st.doorAsked = [...(st.doorAsked || []), args];
      if (st.doorReal) {
        // What the real script prints and how it ends is what the updater reads.
        const real = require("child_process").spawnSync(process.execPath, [st.doorReal.script, ...args], { encoding: "utf8", env: st.doorReal.env, timeout: 90000 });
        save();
        fs.appendFileSync(${JSON.stringify(at("door-real.log"))}, JSON.stringify({ status: real.status, stdout: real.stdout, stderr: real.stderr }) + "\\n");
        process.stdout.write(real.stdout || "");
        process.exit(real.status === null ? 1 : real.status);
      }
      const door = st.door || "allow";
      if (door === "big") { save(); process.stdout.write("DOOR-ALLOWED " + args[2] + "\\n" + "- x\\n".repeat(3000)); process.exit(0); }
      // Longer than the updater waits for the door (DOOR_TIMEOUT_SECONDS): really waits, the fake sleep only moves the clock.
      if (door === "hang") { save(); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000); out("DOOR-ALLOWED " + args[2]); }
      if (door === "fail") fail();
      if (door === "old") { save(); process.stderr.write("Cannot find module dist/host-update-door.js\\n"); process.exit(1); }
      if (door === "other") out("DOOR-ALLOWED " + "e".repeat(40));
      if (door === "silent") out("");
      if (door === "allowed-but-failed") { save(); process.stdout.write("DOOR-ALLOWED " + args[2] + "\\n"); process.exit(3); }
      if (door === "wait") { save(); process.stdout.write("DOOR-WAITS " + args[2] + "\\n- Waits for the owner's yes: a test effect\\n"); process.exit(2); }
      if (door === "unchecked") { save(); process.stdout.write("DOOR-UNCHECKED " + args[2] + "\\n- The app could not read all of what the change since main does\\n"); process.exit(3); }
      if (door === "unchecked-as-two") { save(); process.stdout.write("DOOR-UNCHECKED " + args[2] + "\\n"); process.exit(2); }
      out("DOOR-ALLOWED " + args[2]);
    }
    if (rest.includes("dist/agent-host-ctl.js")) {
      const sub = rest[rest.indexOf("dist/agent-host-ctl.js") + 1];
      st.ctl.push(sub);
      if (st.fail["ctl-" + sub] || (sub === "status" && st.images[c.image] && st.images[c.image].breaks === "agent-host")) fail();
      if (sub === "drain") st.paused = true;
      if (sub === "resume-all") st.paused = false;
      out("");
    }
    if (rest.includes("scripts/check-git-token-isolation.mjs")) st.fail.isolation ? fail() : out("ok");
    if (rest.includes("dist/hold-for-rollback.js")) { st.holds.push({ image: c.image, dbVersion: st.dbVersion }); st.held = true; out(""); }
    const e = rest.indexOf("-e");
    if (e >= 0) {
      const js = rest[e + 1];
      if (js.includes("pruned")) { st.pruneKeep.push(rest[e + 2] || ""); const [c, b] = st.savedCopies || [0, 0]; out("pruned 0 copies " + c + " bytes " + b); }
      if (js.includes("backup(out)")) {
        if (st.fail.backup) fail();
        st.backups.push({ name: rest[e + 2], version: st.dbVersion, held: st.held });
        if (st.busyAfterBackup) st.busy = st.busyAfterBackup;
        // Someone puts a copy in place of the deploy checkout's .env link during the update.
        if (st.copyEnvAfterBackup) { const env = ${JSON.stringify(join(checkout, ".env"))}; fs.unlinkSync(env); fs.writeFileSync(env, "SESSION_SECRET=copy\\n", { mode: 0o600 }); }
        out((st.fail.backupVersion ? "ok 1" : "ok " + st.dbVersion));
      }
    }
    fail();
  }
  if (cmd === "up") {
    const service = rest.at(-1);
    const img = resolveRef(service === "app" ? process.env.RF_APP_IMAGE : process.env.RF_AGENT_HOST_IMAGE);
    if (!img || st.fail["up-" + service]) fail();
    const info = st.images[img];
    const c = { id: (st.next++).toString(16).padStart(12, "0") + "beef", image: img, running: !(info && info.breaks === "start"), restarts: 0, started: now() };
    st.containers[service] = c;
    st.byId[c.id] = c;
    const project = a[a.indexOf("--project-directory") + 1];
    st.ups = (st.ups || []).concat([{ service, image: img, head: require("child_process").execFileSync("git", ["-C", project, "rev-parse", "HEAD"], { encoding: "utf8" }).trim(), heldAtStart: st.held }]);
    if (service === "app" && info && info.breaks !== "migrate" && info.schema > st.dbVersion) st.dbVersion = info.schema;
    out("");
  }
  if (cmd === "stop") { if (st.fail.stop) fail(); const c = st.containers[rest[0]]; if (c) { c.running = false; st.byId[c.id] = c; } out(""); }
  if (cmd === "run") {
    if (rest.includes("dist/hold-for-rollback.js")) {
      const img = resolveRef(process.env.RF_APP_IMAGE);
      st.holdRuns = (st.holdRuns || 0) + 1;
      if (!img || st.fail.hold || st.failHoldImage === img) fail();
      // An older script that does not know --hold-all: ends with 0, holds nothing, prints no HOLD-ALL-OK.
      if (st.oldHoldImage === img) out("No project holds new tasks, so no task was changed.");
      st.holds.push({ image: img, dbVersion: st.dbVersion });
      st.held = true;
      // A plan still being written: the projects hold new tasks, but the script ends with 2.
      if (st.planOpen) { save(); process.stdout.write("p-x: NOT YET: 1 task(s) have a plan that is still being written.\\nHOLD-ALL-OK 1\\n"); process.exit(2); }
      out("HOLD-ALL-OK 1");
    }
    const e = rest.indexOf("-e");
    const js = rest[e + 1];
    if (js.includes("restored")) {
      if (st.fail.restore) fail();
      const backup = st.backups.find((b) => b.name === rest[e + 2]);
      if (!backup) fail();
      st.restores.push({ name: rest[e + 2], copy: rest[e + 3] });
      st.dbVersion = backup.version;
      st.held = backup.held;
      out("restored " + backup.version);
    }
    out(String(st.dbVersion));
  }
  fail();
}
if (a[0] === "build") {
  if (st.fail.build) fail();
  const tag = a[a.indexOf("-t") + 1];
  const ctx = a.at(-1);
  const read = (name, fallback) => (fs.existsSync(ctx + "/" + name) ? fs.readFileSync(ctx + "/" + name, "utf8").trim() : fallback);
  const id = "sha256:" + crypto.createHash("sha256").update(tag + ":" + st.next++).digest("hex");
  st.images[id] = { schema: Number(/"([0-9]+)"/.exec(read("lib/mock-db.ts", '"0"'))[1]), host: read("agent-host.txt", "h0"), breaks: read("breaks.txt", "") };
  st.tags[tag] = id;
  st.created[tag] = now();
  out("built");
}
if (a[0] === "image" && a[1] === "inspect") { const id = st.tags[a.at(-1)]; id ? out(id) : fail(); }
if (a[0] === "tag") { const id = resolveRef(a[1]); if (!id) fail(); st.tags[a[2]] = id; if (!(a[2] in st.created)) st.created[a[2]] = now(); out(""); }
if (a[0] === "inspect") {
  const c = st.byId[a.at(-1)];
  if (!c) fail();
  a[2].includes(".Image") ? out(c.image) : out(c.running + " " + restartsOf(c) + " " + iso(c.started));
}
if (a[0] === "run") {
  const info = st.images[resolveRef(a[a.indexOf("sha256sum") + 1])];
  if (!info) fail();
  out(crypto.createHash("sha256").update(info.host).digest("hex") + "  /app/dist/agent-host.js");
}
if (a[0] === "info") out(${JSON.stringify(at("dockerroot"))});
if (a[0] === "image" && a[1] === "ls") {
  const repo = a.at(-1);
  out(Object.keys(st.tags).filter((t) => t.startsWith(repo + ":")).map((t) => t.slice(repo.length + 1) + " " + new Date((st.created[t] || 0) * 1000).toISOString().replace("T", " ").replace(/\\.\\d+Z$/, " +0000 UTC")).join("\\n"));
}
if (a[0] === "image" && a[1] === "rm") {
  const id = st.tags[a[2]];
  if (!id || Object.values(st.containers).some((c) => c && c.image === id && c.running)) fail();
  delete st.tags[a[2]];
  out("Untagged");
}
fail();
`
  );
  writeFileSync(at("bin", "notify-send"), `#!${node}\nrequire("fs").appendFileSync(${JSON.stringify(at("notify.log"))}, JSON.stringify({ a: process.argv.slice(2), bus: process.env.DBUS_SESSION_BUS_ADDRESS }) + "\\n");\n`);
  for (const name of ["date", "sleep", "curl", "docker", "notify-send"]) chmodSync(at("bin", name), 0o755);
}

/** A fresh server: origin with one commit, the checkout at it, the old app and agent host running, the fakes. */
export function setupUpdater(extra: Record<string, string> = {}): void {
  dir = makePassableTempDir("rf-updater-");
  origin = at("origin");
  checkout = at("checkout");
  stateDir = at("state");
  for (const sub of ["bin", "home", "dockerroot"]) mkdirSync(at(sub), { mode: 0o755 });
  chmodSync(dir, 0o755);
  mkdirSync(origin);
  gitIn(origin, "init", "-q", "-b", "main");
  deployedSha = commit({
    ".gitignore": ".data/\n.env\n",
    "docker-compose.yml": "services: {}\n",
    Dockerfile: "FROM scratch\n",
    "lib/mock-db.ts": schema(35),
    // Fails as many times as fail-network says.
    "scripts/check-agent-host-network.sh": `#!/bin/bash\nf=${at("fail-network")}\nif [ -s "$f" ] && [ "$(cat "$f")" -gt 0 ]; then echo $(($(cat "$f") - 1)) > "$f"; exit 1; fi\necho network ok\n`,
    "lib/feature.ts": "export const x = 1;\n",
    ...extra
  });
  const cloned = spawnSync("git", ["clone", "-q", origin, checkout], { encoding: "utf8", env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } as unknown as NodeJS.ProcessEnv });
  expect(cloned.status, cloned.stderr).toBe(0);
  gitIn(checkout, "checkout", "-q", "--detach", deployedSha);
  chmodSync(checkout, 0o755);
  // The live .env lives elsewhere; the deploy checkout has a link to it (ENV_FILE), never a copy.
  writeFileSync(at("live.env"), "SESSION_SECRET=planted-env-secret\n", { mode: 0o600 });
  symlinkSync(at("live.env"), join(checkout, ".env"));
  fakes();
  writeFileSync(at("updater.sh"), source.replace("FIXED_PATH=/usr/local/sbin", `FIXED_PATH=${at("bin")}:/usr/local/sbin`));
  chmodSync(at("updater.sh"), 0o755);
  setNow(START);
  writeFileSync(at("docker.log"), "");
  const app: Container = { id: "aaaaaaaaaaaa", image: OLD_APP, running: true, restarts: 0, started: START - 86_400 };
  const host: Container = { id: "bbbbbbbbbbbb", image: OLD_HOST, running: true, restarts: 0, started: START - 86_400 };
  const state: DockerState = {
    containers: { app, "agent-host": host },
    byId: { [app.id]: app, [host.id]: host },
    tags: { "recursive-factory:local": OLD_APP, "other-project:latest": imageId("other") },
    created: { "recursive-factory:local": START - 86_400 },
    images: { [OLD_APP]: { schema: 35, host: "h0", breaks: "" }, [OLD_HOST]: { schema: 35, host: "h0", breaks: "" }, [imageId("other")]: { schema: 0, host: "x", breaks: "" } },
    dbVersion: 35,
    deploy: "auto",
    busy: [],
    fail: {},
    backups: [],
    restores: [],
    holds: [],
    ctl: [],
    pruneKeep: [],
    held: false,
    paused: false,
    next: 1
  };
  writeFileSync(at("docker.json"), JSON.stringify(state));
  ci();
  writeConfig();
}

/**
 * The script with kill points (see the top of this file) after every saved step, state file, list of updates, request
 * to the app and checkout, for tests/host-updater-cuts.ts.
 */
export function withKillPoints(script: string): string {
  const point = `kp() {
  [[ -e ${at("killat")} ]] || return 0
  local n
  n=$(( $(cat ${at("count")} 2>/dev/null || echo 0) + 1 ))
  echo "$n" >${at("count")}
  if [[ "$n" == "$(cat ${at("killat")})" ]]; then kill -9 $$; fi
}
`;
  let changed = inject(script, "# --- Small state files, each written whole ---\n", point);
  changed = inject(changed, `  mv -f -T -- "$STATE_DIR/$1.tmp" "$STATE_DIR/$1"\n`, "  kp\n");
  changed = inject(changed, `drop() { rm -f -- "$STATE_DIR/$1"; }\n`, "");
  changed = changed.replace(`drop() { rm -f -- "$STATE_DIR/$1"; }\n`, `drop() { [[ -e "$STATE_DIR/$1" ]] || return 0; rm -f -- "$STATE_DIR/$1"; kp; }\n`);
  changed = inject(changed, `  mv -f -T -- "$STATE_DIR/phase.tmp" "$STATE_DIR/phase"\n`, "  kp\n");
  changed = inject(changed, `  mv -f -T -- "$STATE_DIR/history.json.tmp" "$STATE_DIR/history.json"\n`, "  kp\n");
  changed = inject(changed, `  mv -f -T -- "$STATUS_DIR/.quiesce.tmp" "$QUIESCE"\n`, "  kp\n");
  changed = inject(changed, `    rm -f -- "$QUIESCE"\n`, "    kp\n");
  changed = changed.replace(/^git_\(\) \{ (.*) \}$/m, (_line, body: string) => `git__() { ${body} }\ngit_() { local code=0; git__ "$@" || code=$?; if [[ "$1" == checkout ]]; then kp; fi; return $code; }`);
  expect(changed).toContain("git__()");
  return changed;
}

/** Records the running version, as the operator does once after installing. */
export function install(): void {
  const result = run(["--record-deployed", deployedSha]);
  expect(result.status, result.err).toBe(0);
}

/** A newer commit on main that passed CI, the app idle: the next pass updates. */
export function newer(files: Record<string, string> = { "lib/feature.ts": "export const x = 2;\n" }): string {
  const sha = commit(files);
  passed(sha);
  return sha;
}


/** The script with `line` added after `after`, which must occur once: a power cut at that point. */
export function inject(script: string, after: string, line: string): string {
  const parts = script.split(after);
  expect(parts).toHaveLength(2);
  return parts.join(after + line);
}

