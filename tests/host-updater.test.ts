/**
 * scripts/host-updater.sh, the unattended updater (docs/decisions/0061-unattended-updates.md). Each test runs a copy whose
 * fixed PATH starts with a folder of fakes: `docker` and `curl` are small node programs that answer from one JSON file
 * (containers, tags, images, the database's data version, failures to play) and log every call; `date` and `sleep` read
 * and move a fake clock. git is the real one, against throwaway repositories: `origin` stands in for GitHub's `main`,
 * `checkout` is the server's deploy checkout. As root (GitHub CI) the copy runs as another user, since the updater
 * refuses root, and every file is given to that user first.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UPDATE_FAILURES, UPDATER_OUTCOMES, readUpdaterHistory, readUpdaterStatus } from "@/lib/host-updater/status";

import { makePassableTempDir } from "./temp";

const root = resolve(__dirname, "..");
const source = readFileSync(resolve(root, "scripts", "host-updater.sh"), "utf8");
const which = (name: string) => spawnSync("bash", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();
const realDate = which("date");
const isRoot = process.getuid?.() === 0;
const OWNER_UID = isRoot ? 19001 : process.getuid!();
const OWNER_GID = isRoot ? 19001 : process.getgid!();
const START = Date.parse("2026-12-20T10:00:00Z") / 1000;
const LIMIT = 60_000;

let dir: string;
let origin: string;
let checkout: string;
let stateDir: string;
let deployedSha: string;

const at = (...parts: string[]) => join(dir, ...parts);
const imageId = (label: string) => `sha256:${createHash("sha256").update(label).digest("hex")}`;
const OLD_APP = imageId("old-app");
const OLD_HOST = imageId("old-host");

interface Container {
  id: string;
  image: string;
  running: boolean;
  restarts: number;
  started: number;
}
interface DockerState {
  containers: Record<string, Container | undefined>;
  byId: Record<string, Container>;
  tags: Record<string, string>;
  created: Record<string, number>;
  images: Record<string, { schema: number; host: string; breaks: string }>;
  dbVersion: number;
  deploy: "auto" | "ask";
  busy: string[];
  fail: Record<string, boolean>;
  backups: { name: string; version: number }[];
  restores: { name: string; copy: string }[];
  holds: { image: string; dbVersion: number }[];
  ctl: string[];
  pruneKeep: string[];
  next: number;
  /** What the app reports as busy once the backup was taken: work that started during the build. */
  busyAfterBackup?: string[];
  /** Every `compose up`: the service, its image and the checkout's commit at that moment. */
  ups?: { service: string; image: string; head: string }[];
}

function give(path: string): void {
  if (!isRoot) return;
  chownSync(path, OWNER_UID, OWNER_GID);
  if (lstatSync(path).isDirectory()) for (const name of readdirSync(path)) give(join(path, name));
}

function gitIn(repo: string, ...args: string[]): string {
  const env = {
    PATH: process.env.PATH,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid"
  } as unknown as NodeJS.ProcessEnv;
  const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env });
  expect(result.status, `git ${args.join(" ")}: ${result.stderr}`).toBe(0);
  return result.stdout.trim();
}
const schema = (version: number) => `export const CURRENT_DATA_SCHEMA_VERSION = "${version}";\n`;

/** A commit on origin's main that changes the given files. */
function commit(files: Record<string, string>): string {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(origin, name, ".."), { recursive: true });
    writeFileSync(join(origin, name), text);
  }
  // -f: a test may track a path that .gitignore ignores, as an agent's commit can.
  gitIn(origin, "add", "-A", "-f");
  gitIn(origin, "commit", "-q", "-m", Object.keys(files).join(" "));
  return gitIn(origin, "rev-parse", "HEAD");
}

const docker = (): DockerState => JSON.parse(readFileSync(at("docker.json"), "utf8")) as DockerState;
function setDocker(change: (state: DockerState) => void): void {
  const state = docker();
  change(state);
  writeFileSync(at("docker.json"), JSON.stringify(state));
}
const dockerCalls = () =>
  readFileSync(at("docker.log"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { a: string[]; app?: string; host?: string; env: string[] });
const curlCalls = () => (existsSync(at("curl.log")) ? readFileSync(at("curl.log"), "utf8").split("\n").filter(Boolean) : []);
const now = () => Number(readFileSync(at("now"), "utf8"));
const setNow = (seconds: number) => writeFileSync(at("now"), `${seconds}\n`);

/** GitHub's answer for runs of a commit: one success on rf/integration and one on main unless told otherwise. */
interface Run {
  sha: string;
  branch?: string;
  status?: string;
  conclusion?: string | null;
  path?: string;
  repo?: string;
  event?: string;
}
function ci(...runs: Run[]): void {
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
const passed = (sha: string) => ci({ sha }, { sha, branch: "main" });

function writeConfig(extra: Record<string, string> = {}): void {
  const values: Record<string, string> = {
    DEPLOY_CHECKOUT: checkout,
    COMPOSE_PROJECT: "recursive-factory",
    GITHUB_REPO: "example/factory",
    HOST_PORT: "3100",
    STATE_DIR: stateDir,
    REMOTE_URL: origin,
    WATCH_MINUTES: "3",
    SCHEDULER_WAIT_SECONDS: "120",
    ...extra
  };
  writeFileSync(at("updater.conf"), `# test\n${Object.entries(values).map(([key, value]) => `${key}=${value}`).join("\n")}\n`);
  chmodSync(at("updater.conf"), 0o600);
}

function run(args: string[] = [], env: Record<string, string> = {}) {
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
const statusFile = () => join(checkout, ".data", "updater-status", "status.json");
const outcome = () => (JSON.parse(readFileSync(statusFile(), "utf8")) as { outcome: string }).outcome;
const quiesceFile = () => join(checkout, ".data", "updater-status", "quiesce.json");
const history = () => (JSON.parse(readFileSync(join(stateDir, "history.json"), "utf8")) as { updates: Record<string, unknown>[] }).updates;
const lastUpdate = () => history().at(-1)!;
const deployedRecord = () => readFileSync(join(stateDir, "deployed"), "utf8").trim();
const logText = () => readFileSync(join(stateDir, "updater.log"), "utf8");
const pass = () => {
  const result = run();
  expect(result.status, result.err).toBe(0);
  return outcome();
};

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
process.stdout.write(fs.readFileSync(${JSON.stringify(at("runs.json"))}, "utf8"));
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
const save = () => fs.writeFileSync(S, JSON.stringify(st));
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
      out(JSON.stringify({ projectId: "p-recursive-factory", deploy: st.deploy, dataSchemaVersion: st.dbVersion, busy: st.busy, schedulerRanAt: scheduler }));
    }
    if (rest.includes("dist/agent-host-ctl.js")) {
      const sub = rest[rest.indexOf("dist/agent-host-ctl.js") + 1];
      st.ctl.push(sub);
      if (st.fail["ctl-" + sub] || (sub === "status" && st.images[c.image] && st.images[c.image].breaks === "agent-host")) fail();
      out("");
    }
    if (rest.includes("scripts/check-git-token-isolation.mjs")) st.fail.isolation ? fail() : out("ok");
    if (rest.includes("dist/hold-for-rollback.js")) { st.holds.push({ image: c.image, dbVersion: st.dbVersion }); out(""); }
    const e = rest.indexOf("-e");
    if (e >= 0) {
      const js = rest[e + 1];
      if (js.includes("pruned")) { st.pruneKeep.push(rest[e + 2] || ""); out("pruned 0"); }
      if (js.includes("backup(out)")) {
        if (st.fail.backup) fail();
        st.backups.push({ name: rest[e + 2], version: st.dbVersion });
        if (st.busyAfterBackup) st.busy = st.busyAfterBackup;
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
    st.ups = (st.ups || []).concat([{ service, image: img, head: require("child_process").execFileSync("git", ["-C", project, "rev-parse", "HEAD"], { encoding: "utf8" }).trim() }]);
    if (service === "app" && info && info.breaks !== "migrate" && info.schema > st.dbVersion) st.dbVersion = info.schema;
    out("");
  }
  if (cmd === "stop") { if (st.fail.stop) fail(); const c = st.containers[rest[0]]; if (c) { c.running = false; st.byId[c.id] = c; } out(""); }
  if (cmd === "run") {
    const e = rest.indexOf("-e");
    const js = rest[e + 1];
    if (js.includes("restored")) {
      if (st.fail.restore) fail();
      const backup = st.backups.find((b) => b.name === rest[e + 2]);
      if (!backup) fail();
      st.restores.push({ name: rest[e + 2], copy: rest[e + 3] });
      st.dbVersion = backup.version;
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
  for (const name of ["date", "sleep", "curl", "docker"]) chmodSync(at("bin", name), 0o755);
}

beforeEach(() => {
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
    "lib/feature.ts": "export const x = 1;\n"
  });
  const cloned = spawnSync("git", ["clone", "-q", origin, checkout], { encoding: "utf8", env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } as unknown as NodeJS.ProcessEnv });
  expect(cloned.status, cloned.stderr).toBe(0);
  gitIn(checkout, "checkout", "-q", "--detach", deployedSha);
  chmodSync(checkout, 0o755);
  writeFileSync(join(checkout, ".env"), "SESSION_SECRET=planted-env-secret\n");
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
    next: 1
  };
  writeFileSync(at("docker.json"), JSON.stringify(state));
  ci();
  writeConfig();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/** Records the running version, as the operator does once after installing. */
function install(): void {
  const result = run(["--record-deployed", deployedSha]);
  expect(result.status, result.err).toBe(0);
}

/** A newer commit on main that passed CI, the app idle: the next pass updates. */
function newer(files: Record<string, string> = { "lib/feature.ts": "export const x = 2;\n" }): string {
  const sha = commit(files);
  passed(sha);
  return sha;
}

describe("before an update", () => {
  it("refuses a config file others can write, an unknown key and a missing required key", () => {
    chmodSync(at("updater.conf"), 0o666);
    expect(run().err).toContain("not be writable by others");
    writeConfig({ EXTRA: "1" });
    expect(run().err).toContain("unknown key: EXTRA");
    writeConfig({ DEPLOY_CHECKOUT: "" });
    expect(run().status).toBe(1);
    writeConfig({ REMOTE_URL: "http://example.invalid/x.git" });
    expect(run().err).toContain("REMOTE_URL must be");
  });

  it("says no_record until the running version is recorded, and records only a clean checkout at that commit", () => {
    expect(pass()).toBe("no_record");
    const other = commit({ "lib/feature.ts": "export const x = 9;\n" });
    gitIn(checkout, "fetch", "-q", origin, "main");
    expect(run(["--record-deployed", other]).err).toContain("is not at");
    writeFileSync(join(checkout, "stray.txt"), "x");
    expect(run(["--record-deployed", deployedSha]).err).toContain("not clean");
    gitIn(checkout, "clean", "-qf");
    install();
    expect(deployedRecord()).toBe(`${deployedSha} ${OLD_APP} ${OLD_HOST}`);
    expect(docker().tags[`recursive-factory:id-${OLD_APP.slice(7, 19)}`]).toBe(OLD_APP);
  });

  it("is up to date when main has nothing newer, and fetches main from the configured address only", () => {
    install();
    expect(pass()).toBe("up_to_date");
    vi.stubEnv("RF_UPDATER_STATUS_DIR", join(checkout, ".data", "updater-status"));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date((START + 60) * 1000));
    expect(readUpdaterStatus()).toMatchObject({ state: "report", report: { outcome: "up_to_date", deployed: deployedSha, candidate: null } });
    expect(curlCalls()).toEqual([]);
  });

  it("reports github_unreachable when main cannot be fetched or GitHub does not answer", () => {
    install();
    writeConfig({ REMOTE_URL: at("missing") });
    expect(pass()).toBe("github_unreachable");
    writeConfig();
    newer();
    writeFileSync(at("github-down"), "");
    expect(pass()).toBe("github_unreachable");
    expect(docker().backups).toEqual([]);
  });

  it("never goes backwards or over history that main no longer has", () => {
    newer();
    gitIn(origin, "checkout", "-q", "--orphan", "rewritten");
    gitIn(origin, "commit", "-q", "-m", "rewritten");
    gitIn(origin, "branch", "-f", "main", "rewritten");
    gitIn(origin, "checkout", "-q", "main");
    passed(gitIn(origin, "rev-parse", "HEAD"));
    install();
    expect(pass()).toBe("main_rewritten");
    expect(docker().backups).toEqual([]);
  });

  it.each([
    ["docker-compose.yml", "services: {x: {}}\n"],
    ["compose.override.yaml", "x\n"],
    ["Dockerfile", "FROM busybox\n"],
    ["Dockerfile.test", "FROM busybox\n"],
    [".dockerignore", ".git\n"],
    [".env.example", "A=1\n"],
    ["config/.env.production", "A=1\n"],
    ["scripts/host-updater.sh", "#!/bin/bash\n"],
    ["scripts/host-updater-state.mjs", "x\n"],
    ["scripts/deploy-web.sh", "#!/bin/bash\n"],
    ["scripts/check-agent-host-network.sh", "#!/bin/bash\nexit 0\n"],
    [".github/workflows/ci.yml", "on: push\n"],
    [".github/CODEOWNERS", "* @x\n"],
    [".data/logs/keep", "x\n"]
  ])("waits for a person when %s changed, and goes on once a person accepted it", (file, text) => {
    install();
    const sha = newer({ [file]: text });
    expect(pass()).toBe("needs_person");
    expect(docker().backups).toEqual([]);
    expect(run(["--accept", sha.slice(0, 10)]).status).toBe(0);
    setDocker((state) => (state.fail.build = true));
    expect(pass()).toBe("rolled_back");
    expect(lastUpdate()).toMatchObject({ to: sha, result: "aborted", reason: "build_failed" });
  });

  it("never starts anything when an accepted commit makes a folder compose mounts a link", () => {
    install();
    mkdirSync(join(origin, ".data"), { recursive: true });
    symlinkSync(at("home"), join(origin, ".data", "logs"));
    const sha = newer({ "lib/feature.ts": "export const x = 9;\n" });
    expect(pass()).toBe("needs_person");
    expect(run(["--accept", sha]).status).toBe(0);
    expect(pass()).toBe("rolled_back");
    expect(lastUpdate()).toMatchObject({ to: sha, result: "aborted", reason: "unsafe_mounts" });
    expect(dockerCalls().filter((c) => c.a[0] === "build")).toEqual([]);
    expect(docker().ups ?? []).toEqual([]);
    expect(gitIn(checkout, "rev-parse", "HEAD")).toBe(deployedSha);
    expect(existsSync(join(checkout, ".data", "logs"))).toBe(false);
    expect(pass()).toBe("rolled_back");
  });

  it("ends the update with the old app untouched when a mounted folder became a link during the build", () => {
    install();
    const sha = newer();
    const script = readFileSync(at("updater.sh"), "utf8");
    writeFileSync(at("updater.sh"), inject(script, `then P_host=changed; fi\n`, `  ln -s ${at("home")} "$DATA_DIR/test-logs"\n`));
    expect(pass()).toBe("rolled_back");
    expect(lastUpdate()).toMatchObject({ to: sha, result: "aborted", reason: "unsafe_mounts" });
    const state = docker();
    expect(state.ups ?? []).toEqual([]);
    expect(state.containers.app!).toMatchObject({ image: OLD_APP, running: true });
  });

  it("starts no container while a mounted folder is a link, also after the switch", () => {
    install();
    newer({ "breaks.txt": "login" });
    const script = readFileSync(at("updater.sh"), "utf8");
    writeFileSync(at("updater.sh"), inject(script, `  P_phase=started\n  save_phase started\n`, `  ln -s ${at("home")} "$DATA_DIR/test-logs"\n`));
    expect(pass()).toBe("stopped_after_failures");
    const ups = docker().ups!;
    expect(ups).toHaveLength(1);
    expect(ups[0]!.image).not.toBe(OLD_APP);
    expect(lastUpdate()).toMatchObject({ result: "rollback_failed", reason: "login_page" });
  });

  it("counts a run whose repository name differs only in letter case", () => {
    install();
    const sha = commit({ "lib/feature.ts": "export const x = 5;\n" });
    ci({ sha, repo: "Example/Factory" }, { sha, branch: "main", repo: "EXAMPLE/factory" });
    expect(pass()).toBe("up_to_date");
    expect(lastUpdate()).toMatchObject({ to: sha, result: "deployed" });
  });

  it("does not count an acceptance for a later held change", () => {
    install();
    const first = newer({ Dockerfile: "FROM a\n" });
    expect(pass()).toBe("needs_person");
    expect(run(["--accept", first]).status).toBe(0);
    newer({ "docker-compose.yml": "services: {y: {}}\n" });
    expect(pass()).toBe("needs_person");
  });

  it.each([
    ["no run yet", [] as Run[], "ci_waiting"],
    ["a run still going", [{ status: "in_progress", conclusion: null }], "ci_waiting"],
    ["one run done and one still going", [{}, { branch: "main", status: "queued", conclusion: null }], "ci_waiting"],
    ["a failed run", [{}, { branch: "main", conclusion: "failure" }], "ci_failed"],
    ["a cancelled run", [{ conclusion: "cancelled" }], "ci_failed"],
    ["only a run of a fork", [{ repo: "someone/fork" }], "ci_waiting"],
    ["only another workflow", [{ path: ".github/workflows/other.yml" }], "ci_waiting"],
    ["only a pull request run", [{ event: "pull_request" }], "ci_waiting"],
    ["only a run on another branch", [{ branch: "rf/session-s-1" }], "ci_waiting"]
  ])("does not update with %s", (_name, runs, expected) => {
    install();
    const sha = commit({ "lib/feature.ts": "export const x = 3;\n" });
    ci(...runs.map((r) => ({ sha, ...r })));
    expect(pass()).toBe(expected);
    expect(docker().backups).toEqual([]);
  });

  it("ignores runs of another commit, and asks GitHub without any credential", () => {
    install();
    const sha = commit({ "lib/feature.ts": "export const x = 4;\n" });
    ci({ sha: deployedSha }, { sha: deployedSha, branch: "main" });
    expect(pass()).toBe("ci_waiting");
    const call = curlCalls().at(-1)!;
    expect(call).toContain(`https://api.github.com/repos/example/factory/actions/runs?head_sha=${sha}&event=push&per_page=100`);
    expect(call.toLowerCase()).not.toMatch(/authorization|token/);
  });

  it("does nothing while the Deploying rule asks a person, or the server's switch is off", () => {
    install();
    newer();
    setDocker((state) => (state.deploy = "ask"));
    expect(pass()).toBe("policy_off");
    setDocker((state) => (state.deploy = "auto"));
    expect(run(["--off"]).status).toBe(0);
    expect(pass()).toBe("switched_off");
    expect(docker().backups).toEqual([]);
    expect(run(["--on"]).status).toBe(0);
    setDocker((state) => (state.fail.build = true));
    expect(pass()).toBe("rolled_back");
  });

  it("does not guess at a deploy by hand: a running image that is not the recorded one stops it", () => {
    install();
    newer();
    setDocker((state) => (state.containers.app!.image = imageId("by-hand")));
    setDocker((state) => {
      state.images[imageId("by-hand")] = { schema: 35, host: "h0", breaks: "" };
      state.byId.aaaaaaaaaaaa.image = imageId("by-hand");
    });
    expect(pass()).toBe("hand_deploy_seen");
    expect(docker().backups).toEqual([]);
  });

  it("stops with check_failed on a checkout that is not clean or not at the recorded commit", () => {
    install();
    newer();
    writeFileSync(join(checkout, "lib", "feature.ts"), "changed\n");
    const result = run();
    expect(result.status).toBe(1);
    expect(result.err).toContain("not clean");
    expect(outcome()).toBe("check_failed");
    expect(docker().backups).toEqual([]);
  });

  it("stops with disk_low under the configured free space", () => {
    install();
    newer();
    writeConfig({ MIN_FREE_GB: "999999" });
    expect(pass()).toBe("disk_low");
    expect(docker().backups).toEqual([]);
  });

  it("does nothing while a deploy by hand or another pass holds its lock", () => {
    install();
    newer();
    mkdirSync(join(checkout, ".data"), { recursive: true });
    const held = spawnSync("flock", [join(checkout, ".data", "deploy.lock"), "bash", "-c", `bash ${at("updater.sh")} --config ${at("updater.conf")}`], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: at("home") } as unknown as NodeJS.ProcessEnv,
      ...(isRoot ? { uid: OWNER_UID, gid: OWNER_GID } : {})
    });
    expect(held.status).toBe(0);
    expect(held.stdout).toContain("a deploy by hand holds the deploy lock");
    expect(docker().backups).toEqual([]);
    const again = spawnSync("flock", [join(stateDir, "lock"), "bash", at("updater.sh"), "--config", at("updater.conf")], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: at("home") } as unknown as NodeJS.ProcessEnv,
      ...(isRoot ? { uid: OWNER_UID, gid: OWNER_GID } : {})
    });
    expect(again.stdout).toContain("another pass holds the lock");
    expect(docker().backups).toEqual([]);
  });
});

describe("waiting for the app to be idle", () => {
  it("waits while busy, asks the app to start nothing new after an hour, and updates once it is idle", () => {
    install();
    const sha = newer();
    setDocker((state) => (state.busy = ["agent_turn"]));
    expect(pass()).toBe("busy");
    expect(existsSync(quiesceFile())).toBe(false);
    setNow(START + 59 * 60);
    expect(pass()).toBe("busy");
    setNow(START + 61 * 60);
    expect(pass()).toBe("quiescing");
    const asked = JSON.parse(readFileSync(quiesceFile(), "utf8")) as { since: string; until: string };
    expect(Date.parse(asked.until) - Date.parse(asked.since)).toBe(90 * 60_000);
    setNow(START + 70 * 60);
    expect(pass()).toBe("quiescing");
    const stateCall = dockerCalls().filter((call) => call.a.includes("scripts/host-updater-state.mjs")).at(-1)!;
    expect(stateCall.a).toContain("--quiet-since");
    setDocker((state) => (state.busy = []));
    expect(pass()).toBe("up_to_date");
    expect(lastUpdate()).toMatchObject({ to: sha, result: "deployed" });
    expect(existsSync(quiesceFile())).toBe(false);
  });

  it("gives up after the limit, lets the app work again, and does not ask again during the cooldown", () => {
    install();
    newer();
    setDocker((state) => (state.busy = ["merging"]));
    pass();
    setNow(START + 61 * 60);
    expect(pass()).toBe("quiescing");
    setNow(START + (61 + 91) * 60);
    expect(pass()).toBe("gave_up_waiting");
    expect(existsSync(quiesceFile())).toBe(false);
    setNow(START + (61 + 91 + 120) * 60);
    expect(pass()).toBe("busy");
    expect(existsSync(quiesceFile())).toBe(false);
    setNow(START + (61 + 91 + 181) * 60);
    expect(pass()).toBe("quiescing");
  });

  it("releases the app at once when the clock went back", () => {
    install();
    newer();
    setDocker((state) => (state.busy = ["merging"]));
    pass();
    setNow(START + 61 * 60);
    expect(pass()).toBe("quiescing");
    setNow(START - 3600);
    expect(pass()).toBe("gave_up_waiting");
    expect(existsSync(quiesceFile())).toBe(false);
  });

  it("looks once more right before the switch, counting turns that ended meanwhile, and waits for what started during the build", () => {
    install();
    const sha = newer();
    setDocker((state) => (state.busyAfterBackup = ["merging"]));
    expect(pass()).toBe("quiescing");
    const calls = dockerCalls();
    const backupAt = calls.findIndex((call) => call.a.some((arg) => arg.includes("backup(out)")));
    const look = calls.slice(backupAt).find((call) => call.a.includes("scripts/host-updater-state.mjs"))!;
    expect(look.a).not.toContain("--quiet-since");
    const state = docker();
    expect(state.ups ?? []).toEqual([]);
    expect(state.containers.app!.image).toBe(OLD_APP);
    expect(gitIn(checkout, "rev-parse", "HEAD")).toBe(deployedSha);
    expect(existsSync(join(stateDir, "phase"))).toBe(false);
    expect(existsSync(join(stateDir, "history.json")) ? history() : []).toEqual([]);
    setDocker((s) => {
      s.busy = [];
      delete s.busyAfterBackup;
    });
    expect(pass()).toBe("up_to_date");
    expect(lastUpdate()).toMatchObject({ to: sha, result: "deployed" });
  });

  it("gives up when the app is busy at every switch for longer than the limit", () => {
    install();
    newer();
    setDocker((state) => (state.busyAfterBackup = ["merging"]));
    expect(pass()).toBe("quiescing");
    setNow(START + 151 * 60);
    setDocker((state) => (state.busy = []));
    expect(pass()).toBe("gave_up_waiting");
    expect(existsSync(quiesceFile())).toBe(false);
    expect(docker().ups ?? []).toEqual([]);
  });

  it("looks again after asking, and waits for what started in between", () => {
    install();
    newer();
    // The state helper reports busy only from the second call on: what started between the first look and the request.
    const script = readFileSync(at("bin", "docker"), "utf8");
    writeFileSync(
      at("bin", "docker"),
      script.replace('if (st.fail.state) fail();', 'if (st.fail.state) fail(); st.looks = (st.looks || 0) + 1; if (st.looks === 2) st.busy = ["agent_turn"];')
    );
    expect(pass()).toBe("quiescing");
    expect(existsSync(quiesceFile())).toBe(true);
    expect(docker().backups).toEqual([]);
  });
});

describe("an update", () => {
  it("backs up, builds under its own tag, switches, checks, watches, and only then records it as deployed", () => {
    install();
    const sha = newer();
    expect(pass()).toBe("up_to_date");
    const state = docker();
    const newApp = state.containers.app!;
    expect(newApp.image).not.toBe(OLD_APP);
    expect(state.tags[`recursive-factory:build-${sha.slice(0, 12)}`]).toBe(newApp.image);
    expect(state.tags["recursive-factory:local"]).toBe(newApp.image);
    expect(state.containers["agent-host"]!.image).toBe(OLD_HOST);
    expect(state.backups).toHaveLength(1);
    expect(state.backups[0]!.name).toMatch(/^auto-update-\d{8}T\d{6}Z-[0-9a-f]{12}\.sqlite$/);
    expect(deployedRecord()).toBe(`${sha} ${newApp.image} ${OLD_HOST}`);
    expect(gitIn(checkout, "rev-parse", "HEAD")).toBe(sha);
    expect(lastUpdate()).toMatchObject({ from: deployedSha, to: sha, result: "deployed", reason: null, hostUpdated: false, dataRestored: false });
    vi.stubEnv("RF_UPDATER_STATUS_DIR", join(checkout, ".data", "updater-status"));
    expect(readUpdaterHistory()).toMatchObject({ state: "history", updates: [{ to: sha, result: "deployed" }] });
    expect(state.holds).toEqual([]);
    expect(state.ctl).toEqual(["status"]);
    // Order: disk, backup, build... the backup is taken after the build, right before the switch, and the app is replaced
    // once, with the new tag.
    const calls = dockerCalls();
    const index = (match: (call: { a: string[] }) => boolean) => calls.findIndex(match);
    const info = index((c) => c.a[0] === "info");
    const build = index((c) => c.a[0] === "build");
    const backup = index((c) => c.a.includes("-e") && c.a.some((x) => x.includes("backup(out)")));
    const up = index((c) => c.a.includes("up"));
    expect(info).toBeGreaterThanOrEqual(0);
    expect(info).toBeLessThan(build);
    expect(build).toBeLessThan(backup);
    expect(backup).toBeLessThan(up);
    expect(calls[up]!.app).toBe(`recursive-factory:id-${newApp.image.slice(7, 19)}`);
    expect(calls.filter((c) => c.a.includes("up"))).toHaveLength(1);
    expect(existsSync(quiesceFile())).toBe(false);
  });

  it("gives every child an empty environment: nothing of the caller's docker or git settings reaches it", () => {
    install();
    newer();
    pass();
    for (const call of dockerCalls()) {
      expect(call.env).not.toContain("DOCKER_HOST");
      expect(call.env).not.toContain("GIT_DIR");
    }
    expect(logText()).not.toContain("planted");
  });

  it("replaces the agent host only when its code changed: drain, replace, wait, resume", () => {
    install();
    const sha = newer({ "agent-host.txt": "h1" });
    expect(pass()).toBe("up_to_date");
    const state = docker();
    expect(state.containers["agent-host"]!.image).toBe(state.containers.app!.image);
    expect(state.ctl).toEqual(["status", "drain", "wait-ready", "resume-all"]);
    const drain = dockerCalls().find((c) => c.a.includes("drain"))!;
    expect(drain.a.slice(-2)).toEqual(["drain", "43200"]);
    expect(lastUpdate()).toMatchObject({ to: sha, result: "deployed", hostUpdated: true });
    expect(deployedRecord()).toBe(`${sha} ${state.containers.app!.image} ${state.containers.app!.image}`);
  });

  it("prunes only its own tags, keeping the running, the previous and the newest three, and the last good backup", () => {
    install();
    for (let i = 0; i < 5; i++) {
      newer({ "lib/feature.ts": `export const x = ${10 + i};\n` });
      setNow(now() + 3600);
      expect(pass()).toBe("up_to_date");
    }
    const tags = Object.keys(docker().tags);
    expect(tags).toContain("other-project:latest");
    expect(tags.filter((t) => t.startsWith("recursive-factory:id-")).length).toBeLessThanOrEqual(4);
    expect(tags.filter((t) => t.startsWith("recursive-factory:build-")).length).toBeLessThanOrEqual(3);
    const record = deployedRecord().split(" ");
    expect(docker().tags[`recursive-factory:id-${record[1]!.slice(7, 19)}`]).toBe(record[1]);
    const previous = readFileSync(join(stateDir, "previous"), "utf8").trim().split(" ");
    expect(docker().tags[`recursive-factory:id-${previous[1]!.slice(7, 19)}`]).toBe(previous[1]);
    expect(docker().pruneKeep.at(-1)).toBe(docker().backups.at(-1)!.name);
  });

  it("changes nothing when the backup cannot be made or does not check out, and holds off for an hour", () => {
    install();
    newer();
    setDocker((state) => (state.fail.backup = true));
    expect(run().status).toBe(1);
    expect(outcome()).toBe("check_failed");
    expect(docker().containers.app!.image).toBe(OLD_APP);
    expect(gitIn(checkout, "rev-parse", "HEAD")).toBe(deployedSha);
    expect(existsSync(join(stateDir, "phase"))).toBe(false);
    setDocker((state) => {
      state.fail.backup = false;
      state.fail.backupVersion = true;
    });
    expect(pass()).toBe("busy");
    setNow(START + 3601);
    expect(run().status).toBe(1);
    expect(docker().containers.app!.image).toBe(OLD_APP);
  });

  it("does not start a build that failed, never tries that commit again, and goes on with the next one", () => {
    install();
    const bad = newer();
    setDocker((state) => (state.fail.build = true));
    expect(pass()).toBe("rolled_back");
    expect(lastUpdate()).toMatchObject({ to: bad, result: "aborted", reason: "build_failed" });
    expect(docker().containers.app!.image).toBe(OLD_APP);
    expect(docker().backups).toEqual([]);
    setDocker((state) => (state.fail.build = false));
    expect(pass()).toBe("rolled_back");
    expect(dockerCalls().filter((c) => c.a[0] === "build")).toHaveLength(1);
    const good = newer({ "lib/feature.ts": "export const x = 5;\n" });
    expect(pass()).toBe("up_to_date");
    expect(lastUpdate()).toMatchObject({ from: deployedSha, to: good, result: "deployed" });
  });
});

describe("going back after a failed check", () => {
  it.each([
    ["start", "start_failed"],
    ["login", "login_page"],
    ["migrate", "data_version"],
    ["scheduler", "scheduler"],
    ["agent-host", "agent_host"],
    ["later", "crashed_after_start"]
  ])("goes back to the earlier version when the new one breaks (%s)", (breaks, reason) => {
    install();
    const sha = newer({ "breaks.txt": breaks, "lib/mock-db.ts": schema(36) });
    expect(pass()).toBe("rolled_back");
    const state = docker();
    expect(state.containers.app!.image).toBe(OLD_APP);
    expect(state.containers.app!.running).toBe(true);
    expect(lastUpdate()).toMatchObject({ from: deployedSha, to: sha, result: "rolled_back", reason });
    expect(deployedRecord()).toBe(`${deployedSha} ${OLD_APP} ${OLD_HOST}`);
    expect(gitIn(checkout, "rev-parse", "HEAD")).toBe(deployedSha);
    expect(state.holds.at(-1)).toMatchObject({ image: OLD_APP });
    expect(existsSync(quiesceFile())).toBe(false);
    // Never by itself again.
    expect(pass()).toBe("rolled_back");
    expect(dockerCalls().filter((c) => c.a[0] === "build")).toHaveLength(1);
  });

  it("puts the database back only when the data version changed, and keeps what the new version wrote", () => {
    install();
    const sha = newer({ "breaks.txt": "later", "lib/mock-db.ts": schema(36) });
    expect(pass()).toBe("rolled_back");
    const state = docker();
    expect(state.dbVersion).toBe(35);
    expect(state.restores).toHaveLength(1);
    expect(state.restores[0]!.name).toBe(state.backups[0]!.name);
    expect(state.restores[0]!.copy).toMatch(new RegExp(`^failed-\\d{8}T\\d{6}Z-${sha.slice(0, 12)}\\.sqlite$`));
    expect(lastUpdate()).toMatchObject({ dataRestored: true, savedCopy: state.restores[0]!.copy });
    // The newer version wrote the holds while it still ran, on its own data, then the earlier one on the restored data.
    expect(state.holds).toEqual([
      { image: expect.not.stringMatching(OLD_APP) as unknown as string, dbVersion: 36 },
      { image: OLD_APP, dbVersion: 35 }
    ]);
  });

  it("keeps the database when the data version did not change", () => {
    install();
    newer({ "breaks.txt": "later" });
    expect(pass()).toBe("rolled_back");
    expect(docker().restores).toEqual([]);
    expect(lastUpdate()).toMatchObject({ dataRestored: false, savedCopy: null });
  });

  it.each([
    ["isolation", "isolation_check"],
    ["network", "network_check"]
  ])("goes back when the %s check fails", (check, reason) => {
    install();
    newer();
    if (check === "network") writeFileSync(at("fail-network"), "1");
    else setDocker((state) => (state.fail.isolation = true));
    expect(pass()).toBe("rolled_back");
    expect(lastUpdate()).toMatchObject({ result: "rolled_back", reason });
    expect(docker().containers.app!.image).toBe(OLD_APP);
  });

  it("goes back, agent host included, when replacing the agent host fails", () => {
    install();
    newer({ "agent-host.txt": "h2" });
    setDocker((state) => (state.fail["ctl-wait-ready"] = true));
    expect(pass()).toBe("stopped_after_failures");
    expect(lastUpdate()).toMatchObject({ result: "rollback_failed", reason: "host_update_failed" });
  });

  it("puts the earlier agent host back when the new one failed after it was replaced", () => {
    install();
    newer({ "agent-host.txt": "h3", "breaks.txt": "later" });
    expect(pass()).toBe("rolled_back");
    const state = docker();
    expect(state.containers["agent-host"]!.image).toBe(OLD_HOST);
    expect(state.ctl).toEqual(["status", "drain", "wait-ready", "resume-all", "drain", "wait-ready", "resume-all"]);
    expect(lastUpdate()).toMatchObject({ hostUpdated: true, result: "rolled_back", reason: "crashed_after_start" });
  });

  it("does not start the earlier version on newer data when the database cannot be put back, but the newer one on hold", () => {
    install();
    newer({ "breaks.txt": "later", "lib/mock-db.ts": schema(36) });
    setDocker((state) => (state.fail.restore = true));
    expect(pass()).toBe("stopped_after_failures");
    const state = docker();
    expect(state.containers.app!.running).toBe(true);
    expect(state.containers.app!.image).not.toBe(OLD_APP);
    expect(state.ups!.filter((up) => up.service === "app" && up.image === OLD_APP)).toEqual([]);
    expect(state.holds.at(-1)).toMatchObject({ image: state.containers.app!.image, dbVersion: 36 });
    expect(lastUpdate()).toMatchObject({ result: "rollback_failed" });
    expect(pass()).toBe("hand_deploy_seen");
  });

  it("starts the newer version again, on hold, when the earlier one does not start", () => {
    install();
    newer({ "breaks.txt": "login" });
    // The earlier image is gone from Docker: its start fails.
    const original = readFileSync(at("updater.sh"), "utf8");
    writeFileSync(at("updater.sh"), inject(original, 'APP_IMAGE="$(tag_of "$P_oldapp")"\n', 'APP_IMAGE="missing:tag"\n'));
    expect(pass()).toBe("stopped_after_failures");
    const state = docker();
    expect(state.containers.app!.running).toBe(true);
    expect(state.containers.app!.image).not.toBe(OLD_APP);
    expect(state.holds.at(-1)).toMatchObject({ image: state.containers.app!.image });
    expect(lastUpdate()).toMatchObject({ result: "rollback_failed", reason: "login_page" });
  });

  it("leaves the database alone when the newer app cannot be stopped", () => {
    install();
    newer({ "breaks.txt": "later", "lib/mock-db.ts": schema(36) });
    setDocker((state) => (state.fail.stop = true));
    expect(pass()).toBe("stopped_after_failures");
    const state = docker();
    expect(state.restores).toEqual([]);
    expect(state.dbVersion).toBe(36);
    expect(lastUpdate()).toMatchObject({ result: "rollback_failed" });
  });

  it("goes back to the earlier commit before it starts the earlier app, so that the earlier compose file is used", () => {
    install();
    const sha = newer({ "breaks.txt": "login" });
    expect(pass()).toBe("rolled_back");
    const ups = docker().ups!.filter((up) => up.service === "app");
    expect(ups.map((up) => [up.image === OLD_APP, up.head])).toEqual([
      [false, sha],
      [true, deployedSha]
    ]);
  });

  it("stops when the network check fails after going back", () => {
    install();
    newer();
    writeFileSync(at("fail-network"), "2");
    expect(pass()).toBe("stopped_after_failures");
    expect(lastUpdate()).toMatchObject({ result: "rollback_failed", reason: "network_check" });
    expect(docker().containers.app!.image).toBe(OLD_APP);
  });

  it("stops after three failed updates in a row until a person clears them", () => {
    install();
    for (let i = 0; i < 3; i++) {
      newer({ "breaks.txt": "login", "lib/feature.ts": `export const x = ${20 + i};\n` });
      pass();
    }
    expect(outcome()).toBe("stopped_after_failures");
    newer({ "breaks.txt": "", "lib/feature.ts": "export const x = 30;\n" });
    expect(pass()).toBe("stopped_after_failures");
    expect(dockerCalls().filter((c) => c.a[0] === "build")).toHaveLength(3);
    expect(run(["--clear-failures"]).status).toBe(0);
    expect(pass()).toBe("up_to_date");
  });
});

/** The script with `line` added after `after`, which must occur once: a power cut at that point. */
function inject(script: string, after: string, line: string): string {
  const parts = script.split(after);
  expect(parts).toHaveLength(2);
  return parts.join(after + line);
}

describe("after a crash or power cut", () => {
  function interruptAt(phase: string, files: Record<string, string> = { "lib/feature.ts": "export const x = 7;\n" }): string {
    install();
    const sha = newer(files);
    // The update is stopped at this step: the next docker call after it fails the pass, as a power cut would.
    const script = readFileSync(at("updater.sh"), "utf8");
    writeFileSync(at("updater.sh"), inject(script, `  log "phase=$1 id=$P_id"\n`, `  if [[ "$1" == ${phase} && ! -e ${at("cut")} ]]; then : >${at("cut")}; kill -9 $$; fi\n`));
    run();
    writeFileSync(at("updater.sh"), script);
    expect(existsSync(join(stateDir, "phase")), logText()).toBe(true);
    return sha;
  }

  it("undoes an update cut before the switch, tries once more, and gives up after a second cut", () => {
    const sha = interruptAt("build");
    expect(pass()).toBe("busy");
    expect(gitIn(checkout, "rev-parse", "HEAD")).toBe(deployedSha);
    expect(docker().containers.app!.image).toBe(OLD_APP);
    const script = readFileSync(at("updater.sh"), "utf8");
    writeFileSync(at("updater.sh"), inject(script, `  log "phase=$1 id=$P_id"\n`, `  if [[ "$1" == backup ]]; then kill -9 $$; fi\n`));
    run();
    writeFileSync(at("updater.sh"), script);
    expect(pass()).toBe("rolled_back");
    expect(lastUpdate()).toMatchObject({ to: sha, result: "aborted", reason: "interrupted" });
  });

  it("finishes an update cut after the new version started", () => {
    const sha = interruptAt("started");
    expect(pass()).toBe("up_to_date");
    expect(lastUpdate()).toMatchObject({ to: sha, result: "deployed" });
  });

  it("goes back when the new version is not running after a cut, and puts the data back if its version changed", () => {
    interruptAt("watch", { "lib/mock-db.ts": schema(36) });
    setDocker((state) => {
      state.containers.app!.running = false;
      state.byId[state.containers.app!.id]!.running = false;
    });
    expect(pass()).toBe("rolled_back");
    expect(lastUpdate()).toMatchObject({ result: "rolled_back", reason: "interrupted", dataRestored: true });
    expect(docker().containers.app!.image).toBe(OLD_APP);
  });

  it("puts the earlier agent host back after a cut right after the new one replaced it", () => {
    install();
    newer({ "agent-host.txt": "h4" });
    const script = readFileSync(at("updater.sh"), "utf8");
    writeFileSync(at("updater.sh"), inject(script, `  compose_up agent-host || return 1\n`, `  kill -9 $$\n`));
    run();
    writeFileSync(at("updater.sh"), script);
    expect(docker().containers["agent-host"]!.image).not.toBe(OLD_HOST);
    setDocker((state) => {
      state.containers.app!.running = false;
      state.byId[state.containers.app!.id]!.running = false;
    });
    expect(pass()).toBe("rolled_back");
    expect(docker().containers["agent-host"]!.image).toBe(OLD_HOST);
  });

  it("finishes the agent host's update after a cut right after it was replaced, and records the new one", () => {
    install();
    const sha = newer({ "agent-host.txt": "h5" });
    const script = readFileSync(at("updater.sh"), "utf8");
    writeFileSync(at("updater.sh"), inject(script, `  compose_up agent-host || return 1\n`, `  kill -9 $$\n`));
    run();
    writeFileSync(at("updater.sh"), script);
    expect(pass()).toBe("up_to_date");
    const state = docker();
    expect(deployedRecord()).toBe(`${sha} ${state.containers.app!.image} ${state.containers["agent-host"]!.image}`);
    expect(pass()).toBe("up_to_date");
  });

  it("keeps the request to start nothing new alive while a long update goes on", () => {
    install();
    newer();
    const script = readFileSync(at("updater.sh"), "utf8");
    // Ninety minutes pass before the watch (fake time), then a cut once its step is saved.
    let changed = inject(script, `  P_phase=watch\n`, `  sleep 5400\n`);
    changed = inject(changed, `  renew_quiesce\n`, `  if [[ "$1" == watch ]]; then kill -9 $$; fi\n`);
    writeFileSync(at("updater.sh"), changed);
    run();
    writeFileSync(at("updater.sh"), script);
    const asked = JSON.parse(readFileSync(quiesceFile(), "utf8")) as { since: string; until: string };
    const now = Number(readFileSync(at("now"), "utf8")) * 1000;
    expect(Date.parse(asked.until)).toBeGreaterThan(now);
    expect(Date.parse(asked.until) - Date.parse(asked.since)).toBeLessThanOrEqual(3 * 3600_000);
  });

  it("finishes a rollback that was cut, without putting the data back twice", () => {
    install();
    newer({ "breaks.txt": "later", "lib/mock-db.ts": schema(36) });
    const script = readFileSync(at("updater.sh"), "utf8");
    writeFileSync(at("updater.sh"), inject(script, `      restored=1\n`, `      kill -9 $$\n`));
    run();
    writeFileSync(at("updater.sh"), script);
    expect(docker().restores).toHaveLength(1);
    expect(pass()).toBe("rolled_back");
    expect(docker().restores).toHaveLength(1);
    expect(docker().containers.app!.image).toBe(OLD_APP);
    expect(lastUpdate()).toMatchObject({ result: "rolled_back", reason: "crashed_after_start" });
  });
});

describe("what the script may write", () => {
  it("writes only outcomes the app knows", () => {
    const written = new Set([...source.matchAll(/\breport "?([a-z_]+)\b/g)].map((match) => match[1]));
    expect(written).toEqual(new Set(UPDATER_OUTCOMES));
  });

  it("gives only reasons the app knows", () => {
    const reasons = new Set([
      ...[...source.matchAll(/^\s*rollback ([a-z_]+)$/gm)].map((match) => match[1]),
      ...[...source.matchAll(/^\s*FAIL=([a-z_]+)$/gm)].map((match) => match[1]),
      ...[...source.matchAll(/^\s*end_update [a-z_]+ ([a-z_]+) /gm)].map((match) => match[1])
    ]);
    reasons.delete("interrupted");
    expect(reasons).toEqual(new Set(UPDATE_FAILURES.filter((reason) => reason !== "interrupted")));
    expect(source).toContain('rollback interrupted');
  });

  it("refuses to run as root", () => {
    expect(source).toMatch(/if \[\[ "\$\(id -u\)" == 0 \]\]; then\n {2}echo "host-updater: run it as the operator's account, not as root" >&2\n {2}exit 64/);
  });
});
