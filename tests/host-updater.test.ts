/**
 * scripts/host-updater.sh, the unattended updater (docs/decisions/0061-unattended-updates.md), against the fakes of
 * tests/host-updater-harness.ts. What a cut at every single step leaves is in tests/host-updater-cuts.ts.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UPDATE_FAILURES, UPDATER_OUTCOMES, readUpdaterHistory, readUpdaterStatus } from "@/lib/host-updater/status";

import { makeTempDir } from "./temp";

import {
  OLD_APP,
  OLD_HOST,
  START,
  at,
  checkout,
  ci,
  commit,
  curlCalls,
  deployedRecord,
  deployedSha,
  docker,
  dockerCalls,
  gitIn,
  history,
  imageId,
  inject,
  install,
  isRoot,
  lastUpdate,
  logText,
  newer,
  notices,
  now,
  origin,
  outcome,
  pass,
  passed,
  quiesceFile,
  run,
  schema,
  setDocker,
  setNow,
  setupUpdater,
  source,
  stateDir,
  writeConfig
} from "./host-updater-harness";
import type { Run } from "./host-updater-harness";

const OWNER = isRoot ? { uid: 19001, gid: 19001 } : {};

beforeEach(() => {
  setupUpdater();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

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
    [".github", "a file in place of the folder\n"],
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
    writeFileSync(at("updater.sh"), inject(script, `then P_host=changed; fi\n`, `  ln -s ${at("home")} "$DATA_DIR/logs"\n`));
    expect(pass()).toBe("rolled_back");
    expect(lastUpdate()).toMatchObject({ to: sha, result: "aborted", reason: "unsafe_mounts" });
    const state = docker();
    expect(state.ups ?? []).toEqual([]);
    expect(state.containers.app!).toMatchObject({ image: OLD_APP, running: true });
  });

  it("starts no container while a mounted folder is a link, also after the switch, and says that nothing runs", () => {
    install();
    newer({ "breaks.txt": "login" });
    const script = readFileSync(at("updater.sh"), "utf8");
    writeFileSync(at("updater.sh"), inject(script, `  save_phase started\n`, `  ln -s ${at("home")} "$DATA_DIR/logs"\n`));
    const result = run();
    expect(result.status).toBe(3);
    expect(result.err).toContain("no version of the app is running");
    expect(outcome()).toBe("nothing_running");
    const ups = docker().ups!;
    expect(ups).toHaveLength(1);
    expect(ups[0]!.image).not.toBe(OLD_APP);
    expect(dockerCalls().filter((call) => call.a[0] === "compose" && call.a.includes("run"))).toEqual([]);
    expect(lastUpdate()).toMatchObject({ result: "rollback_failed", reason: "login_page" });
    // The next pass says the same, and starts nothing.
    expect(run().status).toBe(3);
    expect(docker().ups).toHaveLength(1);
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
    const calls = curlCalls();
    expect(calls.some((call) => call.includes(`https://api.github.com/repos/example/factory/actions/runs?head_sha=${sha}&event=push&per_page=100`))).toBe(true);
    for (const call of calls) expect(call.toLowerCase()).not.toMatch(/authorization|token/);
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

  it("asks the app's door to main about the whole change from the running version, and installs only what it allows", () => {
    install();
    const sha = newer();
    expect(pass()).toBe("up_to_date");
    expect(docker().doorAsked).toEqual([["p-recursive-factory", deployedSha, sha]]);
    expect(lastUpdate()).toMatchObject({ to: sha, result: "deployed" });
  });

  it("installs nothing while the door says the new version waits for a person, and starts nothing new meanwhile", () => {
    install();
    newer();
    setDocker((state) => (state.door = "wait"));
    expect(pass()).toBe("door_waiting");
    const state = docker();
    expect(state.backups).toEqual([]);
    expect(state.ups ?? []).toEqual([]);
    expect(existsSync(quiesceFile())).toBe(false);
    expect(logText()).toContain("the door to main holds");
    setDocker((s) => (s.door = "allow"));
    expect(pass()).toBe("up_to_date");
  });

  it("installs nothing when the door could not check all of the new version, and says so without sending the person to a question", () => {
    install();
    newer();
    setDocker((state) => (state.door = "unchecked"));
    expect(pass()).toBe("door_unchecked");
    const state = docker();
    expect(state.backups).toEqual([]);
    expect(state.ups ?? []).toEqual([]);
    expect(existsSync(quiesceFile())).toBe(false);
    expect(logText()).toContain("the door to main could not check all of");
    expect(deployedRecord().split(" ")[0]).toBe(deployedSha);
  });

  it.each([
    ["fails", "fail"],
    ["says it could not check, but ends with the code of a wait", "unchecked-as-two"],
    ["is an older app without the door", "old"],
    ["answers about another commit", "other"],
    ["says allowed but ends with an error", "allowed-but-failed"],
    ["ends with 0 but does not say allowed", "silent"],
    ["says allowed but prints more than 8 KB", "big"]
  ] as const)("installs nothing when the door %s, and says it could not ask", (_name, door) => {
    install();
    newer();
    setDocker((state) => (state.door = door));
    expect(pass()).toBe("door_unavailable");
    const state = docker();
    expect(state.backups).toEqual([]);
    expect(state.ups ?? []).toEqual([]);
    expect(existsSync(quiesceFile())).toBe(false);
    expect(deployedRecord().split(" ")[0]).toBe(deployedSha);
  });

  it("installs nothing when the door does not answer in time (DOOR_TIMEOUT_SECONDS, 120 by default)", () => {
    writeConfig({ DOOR_TIMEOUT_SECONDS: "2" });
    install();
    newer();
    setDocker((state) => (state.door = "hang"));
    const started = Date.now();
    expect(pass()).toBe("door_unavailable");
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(docker().ups ?? []).toEqual([]);
    expect(deployedRecord().split(" ")[0]).toBe(deployedSha);
    expect(logText()).toMatch(/the door to main could not answer about [0-9a-f]{40} \(exit=124\)/);
  });

  it("refuses a door time limit of 0 or above 600 seconds", () => {
    for (const value of ["0", "601"]) {
      writeConfig({ DOOR_TIMEOUT_SECONDS: value });
      const result = run();
      expect(result.status).not.toBe(0);
      expect(result.err + result.out).toContain("DOOR_TIMEOUT_SECONDS must be from 1 to 600");
    }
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
      ...OWNER
    });
    expect(held.status).toBe(0);
    expect(held.stdout).toContain("a deploy by hand holds the deploy lock");
    expect(docker().backups).toEqual([]);
    // The page shows that a deploy by hand runs, not the last outcome from before it.
    expect(outcome()).toBe("hand_deploy_running");
    const again = spawnSync("flock", [join(stateDir, "lock"), "bash", at("updater.sh"), "--config", at("updater.conf")], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: at("home") } as unknown as NodeJS.ProcessEnv,
      ...OWNER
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
    // The attempt's backup does not pile up: the old backups are pruned when it yields.
    expect(state.pruneKeep).toHaveLength(1);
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
    // The next wait starts afresh after the cooldown.
    expect(readFileSync(join(stateDir, "waiting"), "utf8").trim()).toMatch(new RegExp(` ${START + 151 * 60}$`));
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
    // The way forward states the step of every switch where the operator reads it.
    expect(logText()).toContain(`went forward from ${deployedSha.slice(0, 12)} to ${sha.slice(0, 12)}: step of every switch: main must equal rf/integration in every project`);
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
  }, 120_000);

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
    // So does the way back, once.
    expect(logText().split(`going back from ${sha.slice(0, 12)} to ${deployedSha.slice(0, 12)}: step of every switch: main must equal rf/integration in every project`)).toHaveLength(2);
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

  it("stops after going back when the agent host does not come back ready, and resumes its conversations anyway", () => {
    install();
    newer({ "agent-host.txt": "h2" });
    setDocker((state) => (state.fail["ctl-wait-ready"] = true));
    expect(pass()).toBe("stopped_after_failures");
    expect(lastUpdate()).toMatchObject({ result: "rollback_failed", reason: "host_update_failed" });
    expect(docker().ctl.at(-1)).toBe("resume-all");
    expect(docker().paused).toBe(false);
  });

  it("writes the holds before the newer version starts again, also when it could not write them while it ran", () => {
    install();
    newer({ "breaks.txt": "later", "lib/mock-db.ts": schema(36) });
    // The newer version's own hold fails (it no longer answers), and the database cannot be put back.
    const script = readFileSync(at("bin", "docker"), "utf8");
    const anchor = `    if (rest.includes("dist/hold-for-rollback.js")) { st.holds`;
    expect(script.split(anchor)).toHaveLength(2);
    writeFileSync(at("bin", "docker"), script.replace(anchor, `    if (rest.includes("dist/hold-for-rollback.js") && st.fail.execHold) fail();\n${anchor}`));
    setDocker((state) => {
      state.fail.restore = true;
      state.fail.execHold = true;
    });
    expect(pass()).toBe("stopped_after_failures");
    const state = docker();
    const app = state.containers.app!;
    expect(app.image).not.toBe(OLD_APP);
    expect(state.ups!.filter((up) => up.service === "app").at(-1)).toMatchObject({ image: app.image, heldAtStart: true });
  });

  it("never starts the earlier version when its own script cannot hold new tasks, but the newer one on hold", () => {
    install();
    newer({ "breaks.txt": "later" });
    setDocker((state) => (state.failHoldImage = OLD_APP));
    expect(pass()).toBe("stopped_after_failures");
    const state = docker();
    expect(state.ups!.filter((up) => up.service === "app" && up.image === OLD_APP)).toEqual([]);
    expect(state.containers.app!.running).toBe(true);
    expect(state.containers.app!.image).not.toBe(OLD_APP);
    expect(state.ups!.filter((up) => up.service === "app").at(-1)).toMatchObject({ heldAtStart: true });
    expect(lastUpdate()).toMatchObject({ result: "rollback_failed" });
    expect(logText()).toContain("could not hold new tasks in its database");
    // Tried twice with the earlier image, then once with the newer one.
    expect(state.holdRuns).toBe(3);
    // The next pass says that updates stopped, not that someone deployed by hand.
    expect(pass()).toBe("stopped_after_failures");
  });

  it("never starts an earlier version whose script does not know --hold-all, although it ends with 0", () => {
    install();
    newer({ "breaks.txt": "later" });
    setDocker((state) => (state.oldHoldImage = OLD_APP));
    expect(pass()).toBe("stopped_after_failures");
    const state = docker();
    expect(state.ups!.filter((up) => up.service === "app" && up.image === OLD_APP)).toEqual([]);
    expect(state.containers.app!.image).not.toBe(OLD_APP);
  });

  it("counts a plan still being written (exit 2) for the newer version, whose projects hold new tasks, but not for the earlier one, and does not ask twice", () => {
    install();
    newer({ "breaks.txt": "later" });
    setDocker((state) => (state.planOpen = true));
    expect(pass()).toBe("stopped_after_failures");
    const state = docker();
    expect(state.ups!.filter((up) => up.service === "app" && up.image === OLD_APP)).toEqual([]);
    expect(state.containers.app!.running).toBe(true);
    expect(state.ups!.filter((up) => up.service === "app").at(-1)).toMatchObject({ heldAtStart: true });
    expect(state.holdRuns).toBe(2);
  });

  it("starts neither version when no version can hold new tasks, and says that none runs", () => {
    install();
    newer({ "breaks.txt": "later" });
    setDocker((state) => (state.fail.hold = true));
    const result = run();
    expect(result.status).toBe(3);
    expect(outcome()).toBe("nothing_running");
    expect(docker().containers.app!.running).toBe(false);
  });

  it("counts the copies of failed versions after a failed rollback too, deleting nothing", () => {
    install();
    newer({ "breaks.txt": "later" });
    setDocker((state) => {
      state.failHoldImage = OLD_APP;
      state.savedCopies = [2, 3_000_000];
    });
    expect(pass()).toBe("stopped_after_failures");
    expect(JSON.parse(readFileSync(join(checkout, ".data", "updater-status", "status.json"), "utf8"))).toMatchObject({ savedCopies: 2, savedCopiesMb: 3 });
    expect(docker().pruneKeep.at(-1)).toBe("");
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
    // The copy may have been made before the restore failed: it is named, so that it is kept and counted.
    expect(lastUpdate()).toMatchObject({ result: "rollback_failed", savedCopy: expect.stringMatching(/^failed-/) });
    // Not "changed by hand": the newer version runs because going back failed, and updates stay stopped.
    expect(pass()).toBe("stopped_after_failures");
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

  it("stops after three failed updates in a row until a person clears them", { timeout: 120_000 }, () => {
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
    let changed = inject(script, `  id="$(container_of app)" || return 1\n`, `  sleep 5400\n`);
    changed = inject(changed, `  renew_quiesce\n`, `  if [[ "$1" == watch ]]; then kill -9 $$; fi\n`);
    writeFileSync(at("updater.sh"), changed);
    run();
    writeFileSync(at("updater.sh"), script);
    const asked = JSON.parse(readFileSync(quiesceFile(), "utf8")) as { since: string; until: string };
    const now = Number(readFileSync(at("now"), "utf8")) * 1000;
    expect(Date.parse(asked.until)).toBeGreaterThan(now);
    expect(Date.parse(asked.until) - Date.parse(asked.since)).toBeLessThanOrEqual(3 * 3600_000);
  });

  it("keeps the version before as `previous` when a pass is cut right after recording the new one", () => {
    install();
    const sha = newer();
    const script = readFileSync(at("updater.sh"), "utf8");
    writeFileSync(at("updater.sh"), inject(script, `  put deployed "$P_to $P_new $host"\n`, `  kill -9 $$\n`));
    run();
    writeFileSync(at("updater.sh"), script);
    expect(pass()).toBe("up_to_date");
    expect(lastUpdate()).toMatchObject({ to: sha, result: "deployed" });
    expect(readFileSync(join(stateDir, "previous"), "utf8").trim()).toBe(`${deployedSha} ${OLD_APP} ${OLD_HOST}`);
  });

  it("finishes a rollback that was cut, without putting the data back twice", () => {
    install();
    newer({ "breaks.txt": "later", "lib/mock-db.ts": schema(36) });
    const script = readFileSync(at("updater.sh"), "utf8");
    writeFileSync(at("updater.sh"), inject(script, `          P_restored=1\n`, `          kill -9 $$\n`));
    run();
    writeFileSync(at("updater.sh"), script);
    expect(docker().restores).toHaveLength(1);
    expect(pass()).toBe("rolled_back");
    expect(docker().restores).toHaveLength(1);
    expect(docker().containers.app!.image).toBe(OLD_APP);
    expect(lastUpdate()).toMatchObject({ result: "rolled_back", reason: "crashed_after_start", dataRestored: true, savedCopy: docker().restores[0]!.copy });
  });
});

describe("the folders the containers reach on the host", () => {
  it("takes them from DATA_DIR in its config, not from the checkout, with the status and the deploy lock there", () => {
    const data = at("server-data");
    mkdirSync(data, { mode: 0o755 });
    writeConfig({ DATA_DIR: data });
    install();
    newer();
    expect(run().status).toBe(0);
    expect(JSON.parse(readFileSync(join(data, "updater-status", "status.json"), "utf8"))).toMatchObject({ outcome: "up_to_date" });
    expect(existsSync(join(data, "deploy.lock"))).toBe(true);
    expect(existsSync(join(checkout, ".data"))).toBe(false);
    const ups = dockerCalls().filter((call) => call.a[0] === "compose" && call.a.includes("up"));
    expect(ups.length).toBeGreaterThan(0);
    for (const call of ups) expect(call.env).toEqual(expect.arrayContaining(["RF_HOST_LOGS_DIR", "RF_HOST_UPDATER_STATUS_DIR"]));
  });

  it("refuses a DATA_DIR that does not exist, or that others can write", () => {
    writeConfig({ DATA_DIR: at("missing-data") });
    expect(run().err).toContain("DATA_DIR and its updater-status folder must be");
    mkdirSync(at("open-data"), { mode: 0o777 });
    chmodSync(at("open-data"), 0o777);
    writeConfig({ DATA_DIR: at("open-data") });
    expect(run().err).toContain("DATA_DIR and its updater-status folder must be");
    writeConfig({ DATA_DIR: "relative/path" });
    expect(run().err).toContain("DATA_DIR must be an absolute path");
    writeConfig({ DATA_DIR: `${at("x")}/../y` });
    expect(run().err).toContain("DATA_DIR must be an absolute path");
  });

  it.each<[string, () => string]>([
    ["a link to a host folder", () => (symlinkSync("/etc", join(origin, "lib", "etc-link")), newer({ "lib/feature.ts": "export const x = 11;\n" }))],
    ["a link that replaces a file", () => (symlinkSync("feature.ts", join(origin, "lib", "other.ts")), newer({ "lib/feature.ts": "export const x = 12;\n" }))],
    ["a link whose name starts with a colon", () => (symlinkSync("/", join(origin, ":x")), newer({ "lib/feature.ts": "export const x = 13;\n" }))],
    [
      "a submodule whose name starts with a colon",
      () => {
        gitIn(origin, "update-index", "--add", "--cacheinfo", `160000,${deployedSha},:sub`);
        gitIn(origin, "commit", "-q", "-m", "submodule");
        const sha = gitIn(origin, "rev-parse", "HEAD");
        passed(sha);
        return sha;
      }
    ],
    [
      "a submodule",
      () => {
        gitIn(origin, "update-index", "--add", "--cacheinfo", `160000,${deployedSha},vendor/sub`);
        gitIn(origin, "commit", "-q", "-m", "submodule");
        const sha = gitIn(origin, "rev-parse", "HEAD");
        passed(sha);
        return sha;
      }
    ]
  ])("waits for a person when a commit adds %s anywhere", (_name, make) => {
    install();
    const sha = make();
    expect(pass()).toBe("needs_person");
    expect(docker().backups).toEqual([]);
    expect(dockerCalls().filter((call) => call.a[0] === "build")).toEqual([]);
    expect(run(["--accept", sha]).status).toBe(0);
    expect(pass()).not.toBe("needs_person");
  });
});

describe("every way a pass ends leaves a report", () => {
  it("reports check_failed with a log line when the candidate's data version cannot be read", () => {
    install();
    const sha = newer({ "lib/mock-db.ts": "export const CURRENT_DATA_SCHEMA_VERSION = 36;\n" });
    const result = run();
    expect(result.status).toBe(1);
    expect(outcome()).toBe("check_failed");
    expect(logText()).toContain(`the data version of ${sha} could not be read`);
    expect(logText()).not.toContain("the pass stopped early");
    expect(docker().backups).toEqual([]);
    expect(docker().containers.app!.image).toBe(OLD_APP);
  });

  it("reports check_failed when a step fails that nothing else catches", () => {
    install();
    newer();
    const script = readFileSync(at("updater.sh"), "utf8");
    writeFileSync(at("updater.sh"), inject(script, "# --- One pass ---\nREPORTING=1\n", "trap_test() { false; }\n").replace("\nupdate\n", "\ntrap_test\nupdate\n"));
    const result = run();
    expect(result.status).toBe(1);
    expect(outcome()).toBe("check_failed");
    expect(logText()).toContain("the pass stopped early (exit 1)");
  });

  it("reports nothing_running and fails the unit when no app runs, and starts nothing by guess", () => {
    install();
    newer();
    setDocker((state) => {
      state.containers.app!.running = false;
      state.byId[state.containers.app!.id]!.running = false;
    });
    const result = run();
    expect(result.status).toBe(3);
    expect(result.err).toContain("no version of the app is running");
    expect(outcome()).toBe("nothing_running");
    expect(docker().ups ?? []).toEqual([]);
    expect(docker().backups).toEqual([]);
    // The person learns it outside the app: a desktop notice, at most one an hour.
    expect(notices()).toEqual([{ a: expect.arrayContaining(["--urgency=critical", "Recursive Factory is not running"]), bus: expect.stringMatching(/^unix:path=\/run\/user\/\d+\/bus$/) }]);
    setNow(START + 30 * 60);
    expect(run().status).toBe(3);
    expect(notices()).toHaveLength(1);
    setNow(START + 61 * 60);
    expect(run().status).toBe(3);
    expect(notices()).toHaveLength(2);
  });

  it("refuses a copy of .env in the deploy checkout, or a link to another file than ENV_FILE", () => {
    install();
    newer();
    const env = join(checkout, ".env");
    renameSync(env, at("moved-link"));
    writeFileSync(env, "SESSION_SECRET=copy\n", { mode: 0o600 });
    expect(run().status).toBe(1);
    expect(outcome()).toBe("check_failed");
    expect(logText()).toContain("never a copy");
    expect(run(["--record-deployed", deployedSha]).err).toContain("never a copy");
    renameSync(env, at("copy.env"));
    symlinkSync(at("copy.env"), env);
    expect(run().status).toBe(1);
    expect(docker().backups).toEqual([]);
    // ENV_FILE itself must be a file of this account that others cannot write, in such a folder.
    renameSync(env, at("other-link"));
    symlinkSync(at("live.env"), env);
    chmodSync(at("live.env"), 0o620);
    expect(run().status).toBe(1);
    chmodSync(at("live.env"), 0o600);
    renameSync(at("live.env"), at("real.env"));
    symlinkSync(at("real.env"), at("live.env"));
    expect(run().status).toBe(1);
    renameSync(at("real.env"), at("live.env"));
    // ... nor in a folder that others can write.
    mkdirSync(at("open"), { mode: 0o777 });
    chmodSync(at("open"), 0o777);
    writeFileSync(at("open", "live.env"), "SESSION_SECRET=x\n", { mode: 0o600 });
    renameSync(env, at("other-link2"));
    symlinkSync(at("open", "live.env"), env);
    writeConfig({ ENV_FILE: at("open", "live.env") });
    expect(run().status).toBe(1);
    renameSync(env, at("other-link3"));
    symlinkSync(at("live.env"), env);
    // Without ENV_FILE there may be no .env at all: not even a link.
    writeConfig({ ENV_FILE: undefined });
    expect(run().status).toBe(1);
    renameSync(env, at("unused-link"));
    expect(pass()).toBe("up_to_date");
  });

  it("starts nothing when the .env link is replaced by a copy during an update, and keeps the earlier app", () => {
    install();
    newer();
    setDocker((state) => (state.copyEnvAfterBackup = true));
    pass();
    const state = docker();
    expect(state.ups ?? []).toEqual([]);
    expect(state.containers.app!.image).toBe(OLD_APP);
    expect(state.containers.app!.running).toBe(true);
    expect(logText()).toContain("is not the checked link to ENV_FILE");
  });
});

describe("the switches and the saved copies", () => {
  it("switches off and on while a pass holds the locks", () => {
    install();
    const held = spawnSync("flock", [join(stateDir, "lock"), "bash", at("updater.sh"), "--config", at("updater.conf"), "--off"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: at("home") } as unknown as NodeJS.ProcessEnv,
      ...OWNER
    });
    expect(held.status, held.stderr).toBe(0);
    expect(existsSync(join(stateDir, "off"))).toBe(true);
    const on = spawnSync("flock", [join(stateDir, "lock"), "bash", at("updater.sh"), "--config", at("updater.conf"), "--on"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: at("home") } as unknown as NodeJS.ProcessEnv,
      ...OWNER
    });
    expect(on.status, on.stderr).toBe(0);
    expect(existsSync(join(stateDir, "off"))).toBe(false);
  });

  it("reports how many copies of failed versions the backups folder keeps, and how large they are", () => {
    install();
    newer();
    setDocker((state) => (state.savedCopies = [2, 340_000_001]));
    expect(pass()).toBe("up_to_date");
    expect(JSON.parse(readFileSync(join(checkout, ".data", "updater-status", "status.json"), "utf8"))).toMatchObject({ savedCopies: 2, savedCopiesMb: 341 });
    expect(logText()).toContain("copies of failed versions kept=2 bytes=340000001");
  });

  it("asks again and looks again when an earlier request has ended", () => {
    install();
    newer();
    const ended = `${START - 4 * 3600} ${START - 3600}`;
    writeFileSync(join(stateDir, "quiesce"), `${ended}\n`);
    const script = readFileSync(at("bin", "docker"), "utf8");
    writeFileSync(
      at("bin", "docker"),
      script.replace('if (st.fail.state) fail();', 'if (st.fail.state) fail(); st.looks = (st.looks || 0) + 1; if (st.looks === 2) st.busy = ["agent_turn"];')
    );
    expect(pass()).toBe("quiescing");
    expect(docker().backups).toEqual([]);
    const asked = JSON.parse(readFileSync(quiesceFile(), "utf8")) as { since: string };
    expect(Date.parse(asked.since) / 1000).toBe(START);
  });
});

describe("the prune in the app container (PRUNE_JS)", () => {
  const prune = (dir: string, keep: string) => {
    const js = /^PRUNE_JS='(.*)'$/m.exec(source)![1]!;
    return spawnSync(process.execPath, ["-e", js, keep], { encoding: "utf8", env: { PATH: process.env.PATH, RF_DB_PATH: join(dir, "app.sqlite") } as unknown as NodeJS.ProcessEnv, cwd: root });
  };
  const root = join(__dirname, "..");

  it("keeps the newest three backups and the last good one, never deletes a copy of a failed version, and counts those", () => {
    const dir = makeTempDir("rf-prune-");
    const backups = join(dir, "backups");
    mkdirSync(backups);
    const names = [1, 2, 3, 4, 5].map((day) => `auto-update-2026120${day}T100000Z-aaaaaaaaaaaa.sqlite`);
    for (const name of names) writeFileSync(join(backups, name), "x");
    const failed = ["failed-20261201T100000Z-bbbbbbbbbbbb.sqlite", "failed-20261202T100000Z-cccccccccccc.sqlite", "failed-20261203T100000Z-dddddddddddd.sqlite", "failed-20261204T100000Z-eeeeeeeeeeee.sqlite"];
    for (const name of failed) writeFileSync(join(backups, name), "y".repeat(1000));
    writeFileSync(join(backups, "other.sqlite"), "z");
    const result = prune(dir, names[0]!);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("pruned 1 copies 4 bytes 4000");
    expect(readdirSync(backups).sort()).toEqual([names[0], names[2], names[3], names[4], ...failed, "other.sqlite"].sort());
    expect(statSync(join(backups, failed[0]!)).size).toBe(1000);
  });

  it("deletes nothing when asked only to count", () => {
    const dir = makeTempDir("rf-prune-");
    const backups = join(dir, "backups");
    mkdirSync(backups);
    const names = [1, 2, 3, 4, 5].map((day) => `auto-update-2026120${day}T100000Z-aaaaaaaaaaaa.sqlite`);
    for (const name of names) writeFileSync(join(backups, name), "x");
    writeFileSync(join(backups, "failed-20261201T100000Z-bbbbbbbbbbbb.sqlite"), "y".repeat(10));
    const js = /^PRUNE_JS='(.*)'$/m.exec(source)![1]!;
    const result = spawnSync(process.execPath, ["-e", js, "", "count"], { encoding: "utf8", env: { PATH: process.env.PATH, RF_DB_PATH: join(dir, "app.sqlite") } as unknown as NodeJS.ProcessEnv });
    expect(result.stdout.trim()).toBe("pruned 0 copies 1 bytes 10");
    expect(readdirSync(backups)).toHaveLength(6);
  });

  it("counts nothing in a missing folder", () => {
    const dir = makeTempDir("rf-prune-");
    expect(prune(dir, "").stdout.trim()).toBe("pruned 0 copies 0 bytes 0");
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
