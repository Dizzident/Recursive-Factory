/**
 * scripts/host-updater.sh when `main` moves on: between two passes, while the updater waits for an idle app, and during
 * a pass (docs/decisions/0061-unattended-updates.md). The updater takes the newest commit of main that is ready (CI
 * passed, never rolled back, nothing a person must accept), not only the tip, and a move does not restart its wait.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  START,
  at,
  ci,
  commit,
  curlCalls,
  deployedSha,
  docker,
  gitIn,
  history,
  inject,
  install,
  lastUpdate,
  listedRuns,
  logText,
  newer,
  origin,
  pass,
  quiesceFile,
  run,
  setDocker,
  setNow,
  setupUpdater,
  stateDir
} from "./host-updater-harness";

beforeEach(() => {
  setupUpdater();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const ok = (sha: string) => [{ sha }, { sha, branch: "main" }];
const deployedTo = () => (existsSync(join(stateDir, "history.json")) ? history().filter((u) => u.result === "deployed").map((u) => u.to) : []);

describe("main moved on: the newest ready commit", () => {
  it("takes the earlier commit that passed CI while the tip's CI still runs, then the tip once it passed", () => {
    install();
    const first = commit({ "lib/feature.ts": "export const x = 2;\n" });
    const tip = commit({ "lib/feature.ts": "export const x = 3;\n" });
    ci(...ok(first), { sha: tip, status: "in_progress", conclusion: null });
    expect(pass()).toBe("up_to_date");
    expect(lastUpdate()).toMatchObject({ from: deployedSha, to: first, result: "deployed" });
    expect(logText()).toContain(`taking ${first.slice(0, 12)}`);
    // One request for the tip, one list of recent runs, and one request for the commit taken: not one per commit.
    expect(curlCalls().filter((call) => call.includes("actions/runs"))).toHaveLength(3);
    ci(...ok(first), ...ok(tip));
    expect(pass()).toBe("up_to_date");
    expect(deployedTo()).toEqual([first, tip]);
  });

  it("waits when no earlier commit passed CI either, and names the tip", () => {
    install();
    const first = commit({ "lib/feature.ts": "export const x = 2;\n" });
    const tip = commit({ "lib/feature.ts": "export const x = 3;\n" });
    ci({ sha: first, conclusion: "failure" }, { sha: tip, status: "queued", conclusion: null });
    expect(pass()).toBe("ci_waiting");
    expect(deployedTo()).toEqual([]);
    expect((JSON.parse(readFileSync(join(at("checkout"), ".data", "updater-status", "status.json"), "utf8")) as { candidate: string }).candidate).toBe(tip);
  });

  it("never takes an earlier commit whose CI ran only on a fork or another workflow", () => {
    install();
    const first = commit({ "lib/feature.ts": "export const x = 2;\n" });
    const tip = commit({ "lib/feature.ts": "export const x = 3;\n" });
    ci({ sha: first, repo: "someone/fork" }, { sha: first, path: ".github/workflows/other.yml" }, { sha: tip, conclusion: "failure" });
    expect(pass()).toBe("ci_failed");
    expect(deployedTo()).toEqual([]);
  });

  it("takes an earlier commit when the tip changes a held file, and still waits for a person for the tip", () => {
    install();
    const first = commit({ "lib/feature.ts": "export const x = 2;\n" });
    const tip = commit({ "docker-compose.yml": "services: { app: {} }\n" });
    ci(...ok(first), ...ok(tip));
    expect(pass()).toBe("up_to_date");
    expect(lastUpdate()).toMatchObject({ to: first });
    expect(pass()).toBe("needs_person");
    expect(deployedTo()).toEqual([first]);
    expect(tip).toMatch(/^[0-9a-f]{40}$/);
  });

  it("never takes an earlier commit that itself brings a held change or a link", () => {
    install();
    commit({ "docker-compose.yml": "services: { app: {} }\n" });
    const linkFirst = gitIn(origin, "rev-parse", "HEAD");
    const tip = commit({ "lib/feature.ts": "export const x = 3;\n" });
    ci(...ok(linkFirst), { sha: tip, status: "in_progress", conclusion: null });
    expect(pass()).toBe("needs_person");
    expect(deployedTo()).toEqual([]);
    expect(docker().ups ?? []).toEqual([]);
  });

  it("never takes again an earlier commit that was rolled back", () => {
    install();
    const first = commit({ "lib/feature.ts": "export const x = 2;\n" });
    const tip = commit({ "lib/feature.ts": "export const x = 3;\n" });
    writeFileSync(join(stateDir, "failed"), `${first}\n`);
    ci(...ok(first), { sha: tip, status: "in_progress", conclusion: null });
    expect(pass()).toBe("ci_waiting");
    expect(deployedTo()).toEqual([]);
  });

  it("takes an earlier ready commit when the tip was rolled back", () => {
    install();
    const first = commit({ "lib/feature.ts": "export const x = 2;\n" });
    const tip = commit({ "lib/feature.ts": "export const x = 3;\n" });
    writeFileSync(join(stateDir, "failed"), `${tip}\n`);
    ci(...ok(first), ...ok(tip));
    expect(pass()).toBe("up_to_date");
    expect(deployedTo()).toEqual([first]);
    expect(pass()).toBe("rolled_back");
  });

  it("keeps the commit it fetched when main moves on during the pass, and takes the newer one on the next pass", () => {
    install();
    const first = newer();
    const script = readFileSync(at("updater.sh"), "utf8");
    // Right after the fetch, someone (the app) moves main again on GitHub.
    const moved = inject(
      script,
      '|| die "the fetched branch could not be read"',
      `\nenv GIT_DIR=${JSON.stringify(join(origin, ".git"))} GIT_WORK_TREE=${JSON.stringify(origin)} git -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m moved\n`
    );
    writeFileSync(at("updater.sh"), moved);
    expect(pass()).toBe("up_to_date");
    expect(lastUpdate()).toMatchObject({ to: first, result: "deployed" });
    writeFileSync(at("updater.sh"), script);
    const second = gitIn(origin, "rev-parse", "HEAD");
    expect(second).not.toBe(first);
    ci(...ok(first), ...ok(second));
    expect(pass()).toBe("up_to_date");
    expect(deployedTo()).toEqual([first, second]);
  });
});

describe("main moved on: never backwards", () => {
  it("never takes a commit of main's first-parent line that does not contain the deployed one", () => {
    // main = A-REC (deployed); rf/integration = A-B and merges main (M, first parent B); main moves to M by hand.
    const a = gitIn(origin, "rev-parse", "HEAD~0");
    gitIn(origin, "checkout", "-q", "-b", "integ");
    const b = commit({ "lib/other.ts": "export const y = 1;\n" });
    gitIn(origin, "checkout", "-q", "main");
    const rec = commit({ "lib/feature.ts": "export const x = 5;\n" });
    gitIn(at("checkout"), "fetch", "-q", origin, "main");
    gitIn(at("checkout"), "checkout", "-q", "--detach", rec);
    const recorded = run(["--record-deployed", rec]);
    expect(recorded.status, recorded.err).toBe(0);
    gitIn(origin, "checkout", "-q", "integ");
    gitIn(origin, "merge", "-q", "--no-ff", "--no-edit", "main");
    const m = gitIn(origin, "rev-parse", "HEAD");
    gitIn(origin, "checkout", "-q", "main");
    gitIn(origin, "merge", "-q", "--ff-only", m);
    expect(a).not.toBe(b);
    // B passed CI on rf/integration; M's runs on main still go.
    ci(...ok(b), { sha: m, status: "in_progress", conclusion: null });
    listedRuns(...ok(b), { sha: m, status: "in_progress", conclusion: null });
    expect(pass()).toBe("ci_waiting");
    expect(deployedTo()).toEqual([]);
    expect(docker().ups ?? []).toEqual([]);
  });

  it("asks GitHub about a commit found in the list of recent runs by itself before taking it", () => {
    install();
    const first = commit({ "lib/feature.ts": "export const x = 2;\n" });
    const tip = commit({ "lib/feature.ts": "export const x = 3;\n" });
    // The list shows only a newer success; the commit's own query also shows an earlier failed attempt.
    ci({ sha: first }, { sha: first, branch: "main", conclusion: "failure" }, { sha: tip, status: "in_progress", conclusion: null });
    listedRuns(...ok(first), { sha: tip, status: "in_progress", conclusion: null });
    expect(pass()).toBe("ci_waiting");
    expect(deployedTo()).toEqual([]);
    expect(curlCalls().some((call) => call.includes(`head_sha=${first}`))).toBe(true);
  });
});

describe("main moved on while the updater waits for an idle app", () => {
  it("keeps counting the wait from the first candidate, so a move every half hour does not keep the app from being asked", () => {
    install();
    const first = newer();
    setDocker((state) => (state.busy = ["agent_turn"]));
    expect(pass()).toBe("busy");
    setNow(START + 30 * 60);
    const second = commit({ "lib/feature.ts": "export const x = 3;\n" });
    ci(...ok(first), ...ok(second));
    expect(pass()).toBe("busy");
    setNow(START + 61 * 60);
    expect(pass()).toBe("quiescing");
    expect(existsSync(quiesceFile())).toBe(true);
    setDocker((state) => (state.busy = []));
    expect(pass()).toBe("up_to_date");
    expect(deployedTo()).toEqual([second]);
  });

  it("starts the wait again for a candidate that does not contain the earlier one", () => {
    install();
    newer();
    setDocker((state) => (state.busy = ["agent_turn"]));
    expect(pass()).toBe("busy");
    // A waiting record for a commit that is not on this line (main rewritten elsewhere and back): not counted.
    writeFileSync(join(stateDir, "waiting"), `${"f".repeat(40)} ${START - 3 * 3600}\n`);
    setNow(START + 10 * 60);
    expect(pass()).toBe("busy");
    expect(existsSync(quiesceFile())).toBe(false);
  });

  it("forgets an earlier wait once an outcome ends it, such as Deploying set to Ask me", () => {
    install();
    newer();
    setDocker((state) => (state.busy = ["agent_turn"]));
    expect(pass()).toBe("busy");
    setDocker((state) => (state.deploy = "ask"));
    setNow(START + 7 * 24 * 3600);
    expect(pass()).toBe("policy_off");
    expect(existsSync(join(stateDir, "waiting"))).toBe(false);
    setDocker((state) => (state.deploy = "auto"));
    setNow(START + 7 * 24 * 3600 + 300);
    expect(pass()).toBe("busy");
    expect(existsSync(quiesceFile())).toBe(false);
  });
});
