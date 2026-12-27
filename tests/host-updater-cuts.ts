/**
 * The cuts for tests/host-updater-crash.test.ts (forward) and tests/host-updater-crash-back.test.ts.
 *
 * scripts/host-updater.sh cut off at every single step (decision 0061, "A crash at any step"): the pass is killed with
 * SIGKILL right after one event (every docker call that changed the fakes' state, every saved step, state file, list of
 * updates, request to the app and checkout; tests/host-updater-harness.ts), once for each event of a whole update, in
 * both directions: an update that goes through (a data version and agent host change), and one that goes back after
 * the new agent host was in place. Then passes run until no update is in progress, and the end state is compared with
 * what docker shows: one version runs, it is the recorded one at the checkout's commit, the database has its data
 * version, no conversation stays paused, the app may start work again, the update is recorded once and counted once,
 * and an earlier version that came back started with new tasks already held in its database.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect } from "vitest";

import {
  OLD_APP,
  OLD_HOST,
  at,
  checkout,
  deployedRecord,
  deployedSha,
  docker,
  gitIn,
  history,
  install,
  newer,
  quiesceFile,
  run,
  schema,
  setupUpdater,
  stateDir,
  withKillPoints,
  writeConfig
} from "./host-updater-harness";

const SCENARIOS = {
  /** A new data version and a new agent host, and every check passes. */
  forward: { "lib/mock-db.ts": schema(36), "agent-host.txt": "h1", "lib/feature.ts": "export const x = 2;\n" },
  /** The same, but the new app restarts once it ran two minutes: after the new agent host was in place. */
  back: { "lib/mock-db.ts": schema(36), "agent-host.txt": "h1", "breaks.txt": "later" }
} as const;
export type Scenario = keyof typeof SCENARIOS;

/** One server with the update waiting and kill points in the script; returns the candidate commit. */
function prepare(scenario: Scenario): string {
  setupUpdater();
  writeConfig({ WATCH_MINUTES: "3", SCHEDULER_WAIT_SECONDS: "60" });
  writeFileSync(at("updater.sh"), withKillPoints(readFileSync(at("updater.sh"), "utf8")));
  install();
  return newer({ ...SCENARIOS[scenario] });
}

/** How many events a whole uncut update of this scenario has (counted once per file). */
const totals: Partial<Record<Scenario, number>> = {};
function eventsOf(scenario: Scenario): number {
  if (totals[scenario]) return totals[scenario];
  prepare(scenario);
  writeFileSync(at("count"), "0");
  writeFileSync(at("killat"), "0");
  const result = run();
  expect(result.status, result.err).toBe(0);
  totals[scenario] = Number(readFileSync(at("count"), "utf8"));
  return totals[scenario];
}

/** Cut at event `point`, then passes until no update is in progress; returns the outcomes of those passes. */
function cutAndRecover(point: number): { killed: boolean; outcomes: string[] } {
  writeFileSync(at("count"), "0");
  writeFileSync(at("killat"), String(point));
  // A pass killed by a signal has no exit status.
  const killed = run().status === null;
  writeFileSync(at("killat"), "0");
  const outcomes: string[] = [];
  for (let i = 0; i < 6; i++) {
    const result = run();
    expect(result.status, `pass ${i} after a cut at ${point}: ${result.err}`).toBe(0);
    const outcome = (JSON.parse(readFileSync(join(checkout, ".data", "updater-status", "status.json"), "utf8")) as { outcome: string }).outcome;
    outcomes.push(outcome);
    if (!existsSync(join(stateDir, "phase")) && ["up_to_date", "rolled_back"].includes(outcome)) break;
  }
  return { killed, outcomes };
}

/** The end state, compared with what docker shows. */
function expectSettled(scenario: Scenario, candidate: string, point: number): void {
  const why = `cut at event ${point}`;
  const state = docker();
  const app = state.containers.app!;
  const host = state.containers["agent-host"]!;
  expect(existsSync(join(stateDir, "phase")), why).toBe(false);
  expect(app.running, why).toBe(true);
  expect(host.running, why).toBe(true);
  expect(state.paused, `${why}: conversations stay paused`).toBe(false);
  const head = gitIn(checkout, "rev-parse", "HEAD");
  expect(deployedRecord(), why).toBe(`${head} ${app.image} ${host.image}`);
  expect(gitIn(checkout, "status", "--porcelain"), why).toBe("");
  expect(existsSync(quiesceFile()), `${why}: the app is still asked to start nothing new`).toBe(false);
  expect(state.dbVersion, `${why}: data version`).toBe(state.images[app.image]!.schema);
  expect(state.restores.length, `${why}: the database was put back more than once`).toBeLessThanOrEqual(1);
  const updates = history();
  expect(updates, why).toHaveLength(1);
  const failures = readFileSync(join(stateDir, "failures"), "utf8").trim();
  if (scenario === "forward") {
    expect(head, why).toBe(candidate);
    expect(app.image, why).not.toBe(OLD_APP);
    expect(host.image, why).toBe(app.image);
    expect(updates[0], why).toMatchObject({ to: candidate, result: "deployed", hostUpdated: true });
    expect(failures, why).toBe("0");
  } else {
    expect(head, why).toBe(deployedSha);
    expect(app.image, why).toBe(OLD_APP);
    expect(host.image, why).toBe(OLD_HOST);
    expect(updates[0], why).toMatchObject({ to: candidate, result: "rolled_back", dataRestored: true });
    expect(updates[0]!.savedCopy, why).toBe(state.restores[0]!.copy);
    expect(failures, why).toBe(`1 ${updates[0]!.id as string}`);
    // The earlier version started with new tasks already held in its database, and they still are.
    expect(state.ups!.filter((up) => up.service === "app").at(-1), why).toMatchObject({ image: OLD_APP, heldAtStart: true });
    expect(state.held, why).toBe(true);
  }
}

/** Every `groups`-th kill point from `group`, each on a fresh server: cut, recover, compare. */
export function cutEveryStep(scenario: Scenario, group: number, groups: number): void {
  const total = eventsOf(scenario);
  expect(total).toBeGreaterThan(20);
  for (let point = 1 + group; point <= total; point += groups) {
    const candidate = prepare(scenario);
    const { killed, outcomes } = cutAndRecover(point);
    expect(killed, `the pass was not cut at event ${point} of ${total}`).toBe(true);
    expect(outcomes.length, `cut at ${point}`).toBeGreaterThan(0);
    expectSettled(scenario, candidate, point);
  }
}
