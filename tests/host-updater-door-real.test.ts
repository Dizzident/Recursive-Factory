/**
 * The host updater (scripts/host-updater.sh) with the real door to main: the bundled `dist/host-update-door.js` runs
 * against this test's database and a real project checkout, and what it prints and how it ends is what the updater
 * reads (the fake `docker compose exec` only hands it on). The server's GitHub is a repository the project's work is
 * published to, as the app's move of main would. Faked: docker, CI, the clock.
 */
import { join } from "node:path";
import { mkdirSync, readFileSync } from "node:fs";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { createSession, patchSession } from "@/lib/mock-db";
import { buildAgentHostBundle } from "./agent-host-build";
import { PROJECT } from "./autonomy-helpers";
import { commit, freshProject, git, shared } from "./gate-conformance/repository";
import type { Files } from "./gate-conformance/repository";
import { at, deployedRecord, deployedSha, docker, gitIn, install, logText, origin, pass, passed, setDocker, setupUpdater, writeConfig } from "./host-updater-harness";

const CAPS = "lib/autonomy/guards.ts";
const cap = (usd: number) => ({ [CAPS]: `export const DAILY_CAP_USD = ${usd};\n` });

let bundle: ReturnType<typeof buildAgentHostBundle>;
beforeAll(() => {
  bundle = buildAgentHostBundle();
}, 180_000);
afterAll(() => bundle?.remove());

/** Work on the project's rf/integration; recorded as a session's merge unless `byApp` is false. */
function work(files: Files, byApp = true): string {
  const repo = shared();
  const from = git(repo, "rev-parse", "refs/heads/rf/integration");
  git(repo, "checkout", "-q", "--detach", from);
  const made = commit(repo, files, byApp ? "work the app merged" : "a change the app did not make");
  git(repo, "update-ref", "refs/heads/rf/integration", made);
  if (byApp) {
    const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Do the task" });
    patchSession(session.id, { integrationState: { status: "merged", attempts: 0, queuedAt: "", updatedAt: "", mergedCommit: made, mergeMadeByApp: true } });
  }
  return made;
}

/** Puts rf/integration's tip on the server's GitHub main, with CI passed: the next pass looks at it. */
function publish(): string {
  const tip = git(shared(), "rev-parse", "refs/heads/rf/integration");
  gitIn(origin, "fetch", "-q", shared(), "refs/heads/rf/integration");
  gitIn(origin, "merge", "-q", "--ff-only", "FETCH_HEAD");
  expect(gitIn(origin, "rev-parse", "HEAD")).toBe(tip);
  passed(tip);
  return tip;
}

const doorRuns = () =>
  readFileSync(at("door-real.log"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { status: number; stdout: string; stderr: string });

// As root (CI), the door runs git as the project's user, which needs root; here the fake `docker compose exec` runs it
// as the updater's own account, so this stands in for a container that runs as root.
describe.skipIf(process.getuid?.() === 0)("the updater and the real door to main", () => {
  beforeEach(() => {
    setupUpdater(cap(20));
    freshProject({ owners: false });
    // The project's checkout holds the server's history: the running version is the start of rf/integration.
    const repo = shared();
    mkdirSync(join(repo, ".."), { recursive: true });
    git(join(repo, ".."), "clone", "-q", origin, repo);
    git(repo, "update-ref", "refs/heads/rf/integration", deployedSha);
    git(repo, "update-ref", "refs/remotes/origin/main", deployedSha);
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && (key.startsWith("RF_") || ["PATH", "HOME", "TMPDIR", "TZ"].includes(key))) env[key] = value;
    }
    // As in the container: not in test mode, so git runs for real, on this test's database.
    env.RF_DB_PATH = process.env.RF_TEST_DB_PATH!;
    setDocker((state) => (state.doorReal = { script: bundle.hostUpdateDoor, env }));
    writeConfig({ FACTORY_PROJECT_ID: PROJECT });
    install();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("installs work the app merged, when nothing in it waits for a person", () => {
    work({ "lib/feature.ts": "export const x = 2;\n" });
    const tip = publish();
    const outcome = pass();
    // Only the answer on stdout: the app's own log lines (it logs to the console too) go to stderr, which the updater drops.
    expect(doorRuns()).toEqual([{ status: 0, stdout: `DOOR-ALLOWED ${tip}\n`, stderr: expect.stringContaining("using database path") }]);
    expect(outcome).toBe("up_to_date");
    expect(docker().doorAsked).toEqual([[PROJECT, deployedSha, tip]]);
    expect(deployedRecord().split(" ")[0]).toBe(tip);
  }, 180_000);

  it("installs nothing while a matter on the owner's must-ask list waits for a person's yes", () => {
    work({ "lib/feature.ts": "export const x = 2;\n" });
    work(cap(2000));
    const tip = publish();
    expect(pass()).toBe("door_waiting");
    const [run] = doorRuns();
    expect(run.status).toBe(2);
    expect(run.stdout.split("\n")[0]).toBe(`DOOR-WAITS ${tip}`);
    expect(run.stdout).toMatch(/Waits for the owner's yes: A spending limit would go from \$20 to \$2000/);
    expect(logText()).toContain("the door to main holds");
    expect(docker().ups ?? []).toEqual([]);
    expect(deployedRecord().split(" ")[0]).toBe(deployedSha);
  }, 180_000);

  it("installs nothing that comes after a step the app did not make, also when the step itself is harmless", () => {
    work({ "lib/feature.ts": "export const x = 2;\n" }, false);
    work({ "lib/other.ts": "export const y = 1;\n" });
    const tip = publish();
    // No answer of a person ends this: the updater says it could not check, and sends nobody to a question.
    expect(pass()).toBe("door_unchecked");
    const [run] = doorRuns();
    expect(run.status).toBe(3);
    expect(run.stdout.split("\n")[0]).toBe(`DOOR-UNCHECKED ${tip}`);
    expect(run.stdout).toContain("A step since main is not a merge, revert or records commit the app recorded");
    expect(docker().ups ?? []).toEqual([]);
    expect(deployedRecord().split(" ")[0]).toBe(deployedSha);
  }, 180_000);
});
