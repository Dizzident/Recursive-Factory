/**
 * The app's move of the default branch (lib/auto-update/main-move.ts). GitHub is faked twice over: the GitHub
 * connection and the parent repository are stand-ins, and `inspect`, `push` and `runs` are fakes, so that each refusal
 * is shown without a network. The git side (lib/git-network.ts) is tested with real git against a local bare
 * repository further down.
 */
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => {
  vi.resetModules();
  return { connected: true, parent: true };
});

vi.mock("@/lib/mock-db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/mock-db")>();
  return {
    ...actual,
    getParentRepositoryByProjectId: (projectId: string) =>
      fake.parent ? { ...(actual.getParentRepositoryByProjectId(projectId) ?? {}), projectId, githubOrg: "acme", githubRepoName: "factory", defaultBranch: "main" } : undefined,
    autopilotActorUserId: () => "u-admin",
    getGithubAuthorization: () => (fake.connected ? { userId: "u-admin", githubOrg: "acme", accessToken: "tok-main-move-4711", scopes: [] } : undefined)
  };
});
const { COULD_NOT_JUDGE, HOLDS_REFUSED, OWNERS_WAIT_DAYS, UNREAD_CHANGE } = await import("@/lib/must-ask/main-door");

const { applyPolicyChange } = await import("@/lib/autonomy/policy-store");
const { autoUpdateDigestLines } = await import("@/lib/auto-update/digest");
const { ciStateOf, inspectFailure, LONG_WAIT_MS, MAIN_MOVE_INTERVAL_MS, MAX_WHOLE_TRIES, moveMainIfReady, openMustAskQuestions, pushFailure, readMainMoveRecord, UNASKED_WAIT, UNCHECKED_WAIT } = await import("@/lib/auto-update/main-move");
const { GATE_CODE_FILES } = await import("@/lib/autonomy/policy");
const { diffHardStopPaths } = await import("@/lib/playbooks/owner-review");
const { createAttentionItem, createProject, resolveAttentionItem, createSession, deleteProjectWithOptions, listAttentionItems, listAutopilotAudit, mainMoveKey, mainMoveRecordedKey, patchSession, readMetadataValue, writeMetadataValue } = await import("@/lib/mock-db");
const { fastForwardMain, inspectMainMove } = await import("@/lib/git-runtime");
const { setGitRemoteUrlForTests } = await import("@/lib/git-network");
const { makeTempDir, removeTempDirs } = await import("./temp");

type Deps = NonNullable<Parameters<typeof moveMainIfReady>[1]>;
type Run = Awaited<ReturnType<NonNullable<Deps["runs"]>>>;

const sha = (n: number) => n.toString(16).padStart(40, "a");
const MAIN = sha(1);
const C1 = sha(2);
const C2 = sha(3);
const C3 = sha(4);
const NOW = Date.parse("2026-12-20T10:00:00Z");

let projectId: string;
let pushes: Parameters<NonNullable<Deps["push"]>>[0][];
let chain: string[];
let passing: Set<string>;
/** The commits the fake door allows, those it holds for a reason no answer clears (a step the app did not make), and what it was asked. */
let doorAllows: Set<string>;
let doorStrange: Set<string>;
/** The commits it holds because they hold work a person said no to, which the app takes out by itself. */
let doorRefused = new Set<string>();
/** The commits whose change it could not read as a whole, or could not judge. */
let doorUnread = new Map<string, string[]>();
let doorAsked: { kind: "newest" | "check"; commit?: string; main: string }[];
/** What the CI fake was asked: a commit, or `branch:<name>` for the list of the branch's newest runs. */
let ciAsked: string[];

const verdict = (commit: string, allowed: boolean) =>
  allowed
    ? { allowed, reasons: [], open: [], commit, main: MAIN }
    : doorUnread.has(commit)
      ? { allowed, reasons: doorUnread.get(commit)!, open: [], commit, main: MAIN }
    : doorRefused.has(commit)
      ? { allowed, reasons: [HOLDS_REFUSED], open: [], commit, main: MAIN }
      : doorStrange.has(commit)
      ? { allowed, reasons: ["A step since main is not a merge, revert or records commit the app recorded: x."], open: [], commit, main: MAIN }
      : { allowed, reasons: ["Waits for the owner's yes: a test effect"], open: [{ key: "limit:x", what: "a test effect", fingerprint: "f" }] as never[], commit, main: MAIN };
/** Like the real door: the newest commit of the chain it allows, then a verdict on exactly the one asked about. */
const fakeDoor: NonNullable<Deps["door"]> = {
  newest: async (_projectId, main) => {
    doorAsked.push({ kind: "newest", main });
    const commit = [...chain].reverse().find((each) => doorAllows.has(each));
    return commit ? verdict(commit, true) : undefined;
  },
  check: async ({ commit, main }) => {
    doorAsked.push({ kind: "check", commit, main });
    return verdict(commit, doorAllows.has(commit));
  }
};

function merged(commit: string): string {
  const session = createSession({ projectId, userId: "u-admin", initialPrompt: "work" });
  patchSession(session.id, { integrationState: { status: "merged", mergedCommit: commit, updatedAt: new Date().toISOString() } as never });
  return session.id;
}

function run(commit: string, extra: Partial<{ path: string; branch: string; status: string; conclusion: string | null; headRepository: string; event: string }> = {}) {
  return { id: 1, workflowId: 1, name: "CI", status: "completed", conclusion: "success", branch: "rf/integration", headSha: commit, headRepository: "acme/factory", event: "push", createdAt: "", url: "", attempt: 1, path: ".github/workflows/ci.yml", ...extra };
}

function deps(extra: Partial<Deps> = {}): Deps {
  return {
    now: () => NOW,
    inspect: () => ({ ok: true, value: { defaultTip: MAIN, sourceTip: chain.at(-1) ?? MAIN, chain } }),
    push: (input) => {
      pushes.push(input);
      return { ok: true, value: null };
    },
    // By commit, or the branch's newest runs in one list, as GitHub answers both.
    runs: async ({ headSha, branch }) => {
      ciAsked.push(headSha ?? `branch:${branch}`);
      return { ok: true, runs: headSha ? (passing.has(headSha) ? [run(headSha), run(headSha, { branch: "main" })] : []) : [...passing].map((commit) => run(commit)) } as Run;
    },
    door: fakeDoor,
    ...extra
  };
}

beforeEach(() => {
  fake.connected = true;
  fake.parent = true;
  projectId = createProject({ name: "Main move", description: "x", githubOrg: "acme", createdByUserId: "u-admin" }).id;
  applyPolicyChange(projectId, { preset: "autonomous", overrides: {} }, "u-admin");
  pushes = [];
  chain = [C1, C2, C3];
  passing = new Set([C1, C2, C3]);
  doorAllows = new Set([C1, C2, C3]);
  doorStrange = new Set();
  doorAsked = [];
  ciAsked = [];
});

describe("when the app moves the default branch", () => {
  it("moves it to the newest recorded commit that passed CI, from the tip it checked, and records it", async () => {
    const sessions = [merged(C1), merged(C2), merged(C3)];
    expect(await moveMainIfReady(projectId, deps())).toEqual({ state: "moved", from: MAIN, to: C3 });
    expect(pushes).toEqual([expect.objectContaining({ projectId, githubOrg: "acme", githubRepoName: "factory", defaultBranch: "main", target: C3, expectedTip: MAIN })]);
    expect(readMainMoveRecord(projectId)).toMatchObject({ phase: "moved", from: MAIN, to: C3, moves: [{ from: MAIN, to: C3 }] });
    const event = listAutopilotAudit(projectId).find((entry) => entry.ruleId === "merge_to_default_branch");
    expect(event).toMatchObject({ kind: "automatic" });
    for (const id of sessions) expect(event!.outcome).toContain(id);
  });

  it("does nothing while the rule asks a person", async () => {
    applyPolicyChange(projectId, { preset: "balanced", overrides: {} }, "u-admin");
    merged(C1);
    expect(await moveMainIfReady(projectId, deps())).toMatchObject({ state: "skipped" });
    expect(pushes).toEqual([]);
  });

  it("tries at most once an hour, and starts the hour again when the clock went back", async () => {
    merged(C1);
    passing.clear();
    expect(await moveMainIfReady(projectId, deps())).toMatchObject({ state: "waiting" });
    passing.add(C1);
    expect(await moveMainIfReady(projectId, deps({ now: () => NOW + MAIN_MOVE_INTERVAL_MS - 1 }))).toMatchObject({ state: "skipped", reason: "tried less than an hour ago" });
    expect(await moveMainIfReady(projectId, deps({ now: () => NOW - 5 * MAIN_MOVE_INTERVAL_MS }))).toMatchObject({ state: "skipped", reason: "the clock went back" });
    expect(await moveMainIfReady(projectId, deps({ now: () => NOW - 4.5 * MAIN_MOVE_INTERVAL_MS }))).toMatchObject({ state: "skipped" });
    expect(await moveMainIfReady(projectId, deps({ now: () => NOW - 3.9 * MAIN_MOVE_INTERVAL_MS }))).toMatchObject({ state: "moved", to: C1 });
    expect(pushes).toHaveLength(1);
  });

  it("waits without a GitHub connection, when GitHub cannot be read, or when nothing is new", async () => {
    merged(C1);
    fake.connected = false;
    expect(await moveMainIfReady(projectId, deps())).toMatchObject({ state: "waiting", reason: expect.stringContaining("no GitHub connection") });
    fake.connected = true;
    const later = (hours: number) => () => NOW + hours * MAIN_MOVE_INTERVAL_MS;
    expect(await moveMainIfReady(projectId, deps({ now: later(1), inspect: () => ({ ok: false, error: "git_failure", errorDescription: "offline" }) }))).toMatchObject({ state: "waiting" });
    chain = [];
    expect(await moveMainIfReady(projectId, deps({ now: later(2) }))).toMatchObject({ state: "waiting", reason: "rf/integration holds nothing new" });
    chain = [C1];
    expect(await moveMainIfReady(projectId, deps({ now: later(3), runs: async () => ({ ok: false, reason: "down" }) as Run }))).toMatchObject({ state: "waiting" });
    expect(pushes).toEqual([]);
  });

  it("waits, with no notice that says the work holds a change the app did not make, when the newest work holds work a person said no to", async () => {
    merged(C3);
    doorAllows = new Set();
    doorRefused = new Set([C1, C2, C3]);
    try {
      expect(await moveMainIfReady(projectId, deps({ door: { ...fakeDoor, refusalOpen: () => true } }))).toMatchObject({ state: "waiting", reason: expect.stringContaining("work a person said no to, which is being taken out or waits for a person's answer about it") });
      expect(pushes).toEqual([]);
      expect(listAttentionItems({ projectIds: [projectId], status: "open" }).filter((item) => item.key === "main-move/refused")).toEqual([]);
    } finally {
      doorRefused = new Set();
    }
  });

  it("never waits silently once nothing takes the refused work out any more: the usual notice says so, with its true reason", async () => {
    merged(C3);
    doorAllows = new Set();
    doorRefused = new Set([C1, C2, C3]);
    try {
      expect(await moveMainIfReady(projectId, deps({ door: { ...fakeDoor, refusalOpen: () => false } }))).toMatchObject({ state: "refused", reason: expect.stringContaining("work a person said no to, and nothing is under way to take it out") });
      expect(pushes).toEqual([]);
      expect(listAttentionItems({ projectIds: [projectId], status: "open" }).filter((item) => item.key === "main-move/refused")).toHaveLength(1);
    } finally {
      doorRefused = new Set();
    }
  });

  it("waits, and says nowhere that nothing after it goes, where the door could only not read or judge the newest work", async () => {
    merged(C3);
    doorAllows = new Set();
    try {
      for (const reasons of [[UNREAD_CHANGE], [COULD_NOT_JUDGE], [UNREAD_CHANGE, COULD_NOT_JUDGE]]) {
        doorUnread = new Map([C1, C2, C3].map((commit) => [commit, reasons]));
        const result = await moveMainIfReady(projectId, deps({ now: () => NOW + MAIN_MOVE_INTERVAL_MS * doorAsked.length }));
        expect(result).toEqual({ state: "waiting", reason: "the app could not read or check all of the newest finished work, so it cannot tell yet whether a person must look at it; it tries again at its next run" });
        expect(listAttentionItems({ projectIds: [projectId], status: "open" }).filter((item) => item.key === "main-move/refused")).toEqual([]);
      }
      // With a step the app did not make as well, it is the refusal as before.
      doorUnread = new Map([C1, C2, C3].map((commit) => [commit, ["A step since main is not a merge, revert or records commit the app recorded: x.", UNREAD_CHANGE]]));
      expect(await moveMainIfReady(projectId, deps({ now: () => NOW + MAIN_MOVE_INTERVAL_MS * 10 }))).toMatchObject({ state: "refused", reason: expect.stringContaining("did not make itself") });
    } finally {
      doorUnread = new Map();
    }
    expect(pushes).toEqual([]);
  });

  it("tells a person once when the door could not read or judge the newest work for a day, and closes it once main moved", async () => {
    merged(C3);
    doorAllows = new Set();
    const told = () => listAttentionItems({ projectIds: [projectId] }).filter((item) => item.key === "main-move/unchecked-long");
    try {
      doorUnread = new Map([C1, C2, C3].map((commit) => [commit, [COULD_NOT_JUDGE]]));
      const hours = Math.ceil(LONG_WAIT_MS / MAIN_MOVE_INTERVAL_MS);
      for (let hour = 0; hour < hours; hour += 1) {
        expect(await moveMainIfReady(projectId, deps({ now: () => NOW + hour * MAIN_MOVE_INTERVAL_MS }))).toEqual({ state: "waiting", reason: UNCHECKED_WAIT });
        expect(told()).toEqual([]);
      }
      expect(await moveMainIfReady(projectId, deps({ now: () => NOW + hours * MAIN_MOVE_INTERVAL_MS }))).toEqual({ state: "waiting", reason: UNCHECKED_WAIT });
      expect(told()).toEqual([expect.objectContaining({ status: "open", title: "Finished work has waited a day because the app could not check it", link: `/projects/${projectId}/autonomy` })]);
      expect(told()[0]!.detail).not.toMatch(/commit|git|branch rf/);
      // Once only, however long it goes on.
      expect(await moveMainIfReady(projectId, deps({ now: () => NOW + (hours + 1) * MAIN_MOVE_INTERVAL_MS }))).toEqual({ state: "waiting", reason: UNCHECKED_WAIT });
      expect(told()).toHaveLength(1);
      doorUnread = new Map();
      doorAllows = new Set([C1, C2, C3]);
      expect(await moveMainIfReady(projectId, deps({ now: () => NOW + (hours + 2) * MAIN_MOVE_INTERVAL_MS }))).toMatchObject({ state: "moved" });
      expect(told()).toEqual([expect.objectContaining({ status: "cleared" })]);
    } finally {
      doorUnread = new Map();
    }
  });

  it("says that no question is open where the door waits for a yes and none of its questions is, and tells a person once that lasted longer than the owners may take", async () => {
    merged(C3);
    doorAllows = new Set();
    const told = () => listAttentionItems({ projectIds: [projectId] }).filter((item) => item.key === "main-move/unasked-long");
    const after = (OWNERS_WAIT_DAYS + 1) * LONG_WAIT_MS;
    const at = (ms: number) => deps({ now: () => NOW + ms });
    expect(await moveMainIfReady(projectId, at(0))).toEqual({ state: "waiting", reason: UNASKED_WAIT });
    expect(await moveMainIfReady(projectId, at(after - MAIN_MOVE_INTERVAL_MS))).toEqual({ state: "waiting", reason: UNASKED_WAIT });
    expect(told()).toEqual([]);
    expect(await moveMainIfReady(projectId, at(after))).toEqual({ state: "waiting", reason: UNASKED_WAIT });
    expect(told()).toEqual([expect.objectContaining({ status: "open", title: "Finished work waits for an answer that no question asks" })]);
    // A notice that is not the door's own question does not count as one.
    createAttentionItem({ projectId, severity: "warning", title: "Something else", detail: "Not the door's question." });
    expect(await moveMainIfReady(projectId, at(after + MAIN_MOVE_INTERVAL_MS))).toEqual({ state: "waiting", reason: UNASKED_WAIT });
    expect(told()).toEqual([expect.objectContaining({ status: "open" })]);
    // A question of the door comes: the move waits for its answer, and the notice is over.
    openDoorQuestion();
    expect(await moveMainIfReady(projectId, at(after + 2 * MAIN_MOVE_INTERVAL_MS))).toEqual({ state: "waiting", reason: expect.stringContaining("needs your answer to the daily question") });
    expect(told()).toEqual([expect.objectContaining({ status: "cleared" })]);
    expect(pushes).toEqual([]);
  });

  it("tells a person once, in plain words, when the door holds the newest work for a reason no answer clears", async () => {
    merged(C3);
    doorAllows = new Set();
    doorStrange = new Set([C1, C2, C3]);
    expect(await moveMainIfReady(projectId, deps())).toMatchObject({ state: "refused", reason: expect.stringContaining("did not make itself") });
    expect(pushes).toEqual([]);
    expect(await moveMainIfReady(projectId, deps({ now: () => NOW + MAIN_MOVE_INTERVAL_MS }))).toMatchObject({ state: "refused" });
    const items = listAttentionItems({ projectIds: [projectId], status: "open" }).filter((item) => item.key === "main-move/refused");
    expect(items).toHaveLength(1);
    expect(items[0]!.title).toBe("Finished work did not go to the main branch");
    // Plain words for a person who does not program: no commit id, git term or command.
    expect(`${items[0]!.title} ${items[0]!.detail} ${items[0]!.recommendation}`).not.toMatch(/[0-9a-f]{12}|commit|git |rf\/integration|terminal|docker|CI\b/i);
  });

  it.each([
    ["borrowed objects", "The project's checkout borrows objects from another store, which the app did not write.", "takes part of its history from somewhere else"],
    ["a main commit missing from the checkout", "The commit main is at could not be read in the project's checkout.", "do not fit together as the app expects"],
    ["a commit not on the shared branch", "The commit is not on rf/integration.", "do not fit together as the app expects"]
  ])("says what is true where the door holds the newest work for a reason no answer clears other than a step the app did not make: %s (the last look at 68f567bb)", async (_name, reason, said) => {
    merged(C3);
    doorAllows = new Set();
    doorUnread = new Map([C1, C2, C3].map((commit) => [commit, [reason]]));
    try {
      const result = await moveMainIfReady(projectId, deps());
      expect(result).toMatchObject({ state: "refused", reason: expect.stringContaining(said) });
      expect(result).not.toMatchObject({ reason: expect.stringContaining("did not make itself") });
      const [item] = listAttentionItems({ projectIds: [projectId], status: "open" }).filter((entry) => entry.key === "main-move/refused");
      expect(`${item!.title} ${item!.detail} ${item!.recommendation}`).not.toMatch(/[0-9a-f]{12}|commit|git |rf\/integration|terminal|docker|CI\b/i);
    } finally {
      doorUnread = new Map();
    }
    expect(pushes).toEqual([]);
  });

  it("tells a person too when older work could go but waits for its tests, while the newest is held for good", async () => {
    doorAllows = new Set([C1]);
    doorStrange = new Set([C2, C3]);
    passing = new Set([C3]);
    expect(await moveMainIfReady(projectId, deps())).toMatchObject({ state: "refused" });
    expect(listAttentionItems({ projectIds: [projectId], status: "open" }).filter((item) => item.key === "main-move/refused")).toHaveLength(1);
  });

  it("says nothing to anyone while it only waits for the tests on GitHub, or for an answer to the door's daily question", async () => {
    passing = new Set();
    expect(await moveMainIfReady(projectId, deps())).toEqual({ state: "waiting", reason: "none of the finished work waiting for the main branch has passed the tests on GitHub yet, among the results the app could read" });
    doorAllows = new Set();
    openDoorQuestion();
    expect(await moveMainIfReady(projectId, deps({ now: () => NOW + MAIN_MOVE_INTERVAL_MS }))).toEqual({ state: "waiting", reason: expect.stringContaining("needs your answer") });
    expect(listAttentionItems({ projectIds: [projectId], status: "open" }).filter((item) => item.key?.startsWith("main-move/"))).toEqual([]);
    expect(pushes).toEqual([]);
  });

  it("moves only as far as the door allows, whatever the app's records say about the sessions", async () => {
    // No session is recorded as merged here: which commit is the app's own is the door's to say, and it allows C1 only.
    doorAllows = new Set([C1]);
    expect(await moveMainIfReady(projectId, deps())).toEqual({ state: "moved", from: MAIN, to: C1 });
  });

  it.each([
    ["no run", []],
    ["a run still going", [{ status: "in_progress", conclusion: null }]],
    ["a failed run", [{ conclusion: "failure" }]],
    ["one passed and one still going", [{}, { status: "queued", conclusion: null }]],
    ["one passed and one failed", [{}, { conclusion: "failure" }]],
    ["only a run of a fork", [{ headRepository: "someone/factory" }]],
    ["only another workflow", [{ path: ".github/workflows/other.yml" }]],
    ["only a run on main", [{ branch: "main" }]],
    ["only a pull request run", [{ event: "pull_request" }]]
  ])("does not count CI with %s", async (_name, runs) => {
    expect(ciStateOf(runs.map((extra) => run(C1, extra)), C1, "acme/factory")).not.toBe("success");
    merged(C1);
    expect(await moveMainIfReady(projectId, deps({ runs: async () => ({ ok: true, runs: runs.map((extra) => run(C1, extra)) }) as Run }))).toMatchObject({ state: "waiting" });
    expect(pushes).toEqual([]);
  });

  it("does not count a run of another commit", () => {
    expect(ciStateOf([run(C2)], C1, "acme/factory")).toBe("pending");
    expect(ciStateOf([run(C1)], C1, "ACME/Factory")).toBe("success");
  });

  it("falls back to an older recorded commit when the newest has not passed CI yet", async () => {
    merged(C1);
    merged(C2);
    merged(C3);
    passing.delete(C3);
    expect(await moveMainIfReady(projectId, deps())).toEqual({ state: "moved", from: MAIN, to: C2 });
  });

  it("finds the newest commit whose tests passed in one list of the branch's runs, however far back it is", async () => {
    chain = Array.from({ length: 40 }, (_, index) => sha(100 + index));
    doorAllows = new Set(chain);
    // Only one pushed tip, far back, ran the tests; none of the commits after it did.
    passing = new Set([chain[3]!]);
    const listed = (await moveMainIfReady(projectId, deps({ runs: async ({ headSha, branch }) => (ciAsked.push(headSha ?? `branch:${branch}`), { ok: true, runs: headSha ? [] : [run(chain[3]!)] }) as Run })));
    expect(listed).toEqual({ state: "moved", from: MAIN, to: chain[3] });
    expect(ciAsked[0]).toBe("branch:rf/integration");
    expect(ciAsked.length).toBeLessThanOrEqual(6);
  });

  it("goes further back each attempt for commits the list does not show, never asking again about one that failed or never ran", async () => {
    chain = Array.from({ length: 12 }, (_, index) => sha(200 + index));
    doorAllows = new Set(chain);
    const pending = chain[9]!;
    // The list of the branch's newest runs shows none of them: each is looked up by itself, five an attempt.
    const runs: Deps["runs"] = async ({ headSha, branch }) => {
      ciAsked.push(headSha ?? `branch:${branch}`);
      if (!headSha) return { ok: true, runs: [] } as Run;
      if (headSha === chain[1]) return { ok: true, runs: [run(headSha)] } as Run;
      if (headSha === chain[8]) return { ok: true, runs: [run(headSha, { conclusion: "failure" })] } as Run;
      if (headSha === pending) return { ok: true, runs: [run(headSha, { status: "in_progress", conclusion: null })] } as Run;
      return { ok: true, runs: [] } as Run;
    };
    const asked = () => ciAsked.filter((one) => !one.startsWith("branch:"));
    expect(await moveMainIfReady(projectId, deps({ runs }))).toMatchObject({ state: "waiting" });
    expect(asked()).toEqual([chain[11], chain[10], chain[9], chain[8], chain[7]]);
    ciAsked = [];
    // The tip may only not have started yet, and a run still going is asked about again; the rest are not.
    expect(await moveMainIfReady(projectId, deps({ runs, now: () => NOW + MAIN_MOVE_INTERVAL_MS }))).toMatchObject({ state: "waiting" });
    expect(asked()).toEqual([chain[11], pending, chain[6], chain[5], chain[4]]);
    ciAsked = [];
    expect(await moveMainIfReady(projectId, deps({ runs, now: () => NOW + 2 * MAIN_MOVE_INTERVAL_MS }))).toEqual({ state: "moved", from: MAIN, to: chain[1] });
    expect(asked()).toEqual([chain[11], pending, chain[3], chain[2], chain[1]]);
    expect(pushes).toEqual([expect.objectContaining({ target: chain[1] })]);
  });

  it("names the open question that holds the newest work, wherever it is", async () => {
    merged(C3);
    doorAllows = new Set();
    openDoorQuestion();
    expect(await moveMainIfReady(projectId, deps())).toEqual({ state: "waiting", reason: "the waiting work needs your answer to the daily question about it first (what it asks: a test effect)" });
    expect(listAttentionItems({ projectIds: [projectId], status: "open" }).filter((item) => item.key?.startsWith("main-move/"))).toEqual([]);
  });

  it("tells a person once, in plain words, when a push of main has waited for GitHub for a day, and closes it once main moved", async () => {
    merged(C3);
    let down = true;
    const push: Deps["push"] = (input) => {
      if (down) return { ok: false, error: "git_failure", errorDescription: "fatal: unable to access 'https://github.com/acme/factory.git/': Could not resolve host: github.com" };
      pushes.push(input);
      return { ok: true, value: null };
    };
    const longWaits = () => listAttentionItems({ projectIds: [projectId] }).filter((item) => item.key === "main-move/waiting-long");
    const hours = Math.ceil(LONG_WAIT_MS / MAIN_MOVE_INTERVAL_MS);
    for (let hour = 0; hour < hours; hour += 1) {
      expect(await moveMainIfReady(projectId, deps({ push, now: () => NOW + hour * MAIN_MOVE_INTERVAL_MS }))).toMatchObject({ state: "waiting", reason: expect.stringContaining("could not be reached") });
      expect(longWaits()).toEqual([]);
    }
    expect(readMainMoveRecord(projectId)).toMatchObject({ phase: "waiting", waitingSince: new Date(NOW).toISOString() });
    // A day after the first try: told once.
    for (let hour = hours; hour < hours + 3; hour += 1) {
      expect(await moveMainIfReady(projectId, deps({ push, now: () => NOW + hour * MAIN_MOVE_INTERVAL_MS }))).toMatchObject({ state: "waiting" });
    }
    const [told] = longWaits();
    expect(longWaits()).toHaveLength(1);
    expect(told!.detail).toContain("Nothing is lost");
    expect(told!.recommendation).toContain("Nothing to do for you now");
    // Plain words for a person who does not program.
    expect(`${told!.title} ${told!.detail} ${told!.recommendation}`).not.toMatch(/[0-9a-f]{12}|commit|git |rf\/integration|terminal|docker|CI\b|resolve host/i);
    // Dismissed, it does not come back while the same wait goes on.
    resolveAttentionItem(told!.id, "dismissed", "u-admin");
    expect(await moveMainIfReady(projectId, deps({ push, now: () => NOW + (hours + 3) * MAIN_MOVE_INTERVAL_MS }))).toMatchObject({ state: "waiting" });
    expect(longWaits().filter((item) => item.status === "open")).toEqual([]);
    down = false;
    expect(await moveMainIfReady(projectId, deps({ push, now: () => NOW + (hours + 4) * MAIN_MOVE_INTERVAL_MS }))).toMatchObject({ state: "moved", to: C3 });
    expect(longWaits().filter((item) => item.status === "open")).toEqual([]);
  });

  it("starts the day again when the reason for waiting changes", async () => {
    merged(C3);
    passing = new Set();
    // Waiting for the tests first, then for GitHub: the day counts from the first wait for GitHub.
    expect(await moveMainIfReady(projectId, deps())).toMatchObject({ state: "waiting", reason: expect.stringContaining("tests on GitHub") });
    passing = new Set([C3]);
    const push: Deps["push"] = () => ({ ok: false, error: "git_failure", errorDescription: "fatal: unable to access 'x': Failed to connect to github.com" });
    expect(await moveMainIfReady(projectId, deps({ push, now: () => NOW + MAIN_MOVE_INTERVAL_MS }))).toMatchObject({ state: "waiting" });
    expect(readMainMoveRecord(projectId).waitingSince).toBe(new Date(NOW + MAIN_MOVE_INTERVAL_MS).toISOString());
    expect(await moveMainIfReady(projectId, deps({ push, now: () => NOW + LONG_WAIT_MS }))).toMatchObject({ state: "waiting" });
    expect(listAttentionItems({ projectIds: [projectId], status: "open" }).filter((item) => item.key === "main-move/waiting-long")).toEqual([]);
  });

  it("closes the day's notice about GitHub once the move waits for something else", async () => {
    merged(C3);
    const push: Deps["push"] = () => ({ ok: false, error: "git_failure", errorDescription: "fatal: unable to access 'x': Could not resolve host: github.com" });
    const hours = Math.ceil(LONG_WAIT_MS / MAIN_MOVE_INTERVAL_MS);
    for (let hour = 0; hour <= hours; hour += 1) await moveMainIfReady(projectId, deps({ push, now: () => NOW + hour * MAIN_MOVE_INTERVAL_MS }));
    const open = () => listAttentionItems({ projectIds: [projectId], status: "open" }).filter((item) => item.key === "main-move/waiting-long");
    expect(open()).toHaveLength(1);
    // GitHub answers again, and the tests on GitHub now fail: a wait, but no longer on GitHub.
    passing = new Set();
    expect(await moveMainIfReady(projectId, deps({ push, now: () => NOW + (hours + 1) * MAIN_MOVE_INTERVAL_MS }))).toMatchObject({ state: "waiting", reason: expect.stringContaining("tests on GitHub") });
    expect(open()).toEqual([]);
  });

  it("asks about a commit after the newest one the door allows in parts, whose tests passed, since the whole way from main may let it go", async () => {
    merged(C1);
    merged(C2);
    merged(C3);
    // The door's walk in parts stops at C1 (a change at an early step that later work took out again); the whole way
    // from main allows C3.
    doorAllows = new Set([C1, C3]);
    const door = { ...fakeDoor, newest: async (_projectId: string, main: string) => (doorAsked.push({ kind: "newest", main }), verdict(C1, true)) };
    expect(await moveMainIfReady(projectId, deps({ door }))).toEqual({ state: "moved", from: MAIN, to: C3 });
  });

  it("asks about at most MAX_WHOLE_TRIES commits after the newest one the door found, each with tests that passed in the listed runs", async () => {
    expect(MAX_WHOLE_TRIES).toBe(10);
    chain = Array.from({ length: MAX_WHOLE_TRIES + 3 }, (_, index) => sha(index + 2));
    for (const commit of chain) merged(commit);
    passing = new Set(chain);
    doorAllows = new Set([chain[0]!, chain[1]!]);
    const door = { ...fakeDoor, newest: async (_projectId: string, main: string) => (doorAsked.push({ kind: "newest", main }), verdict(chain[0]!, true)) };
    expect(await moveMainIfReady(projectId, deps({ door }))).toEqual({ state: "moved", from: MAIN, to: chain[0] });
    expect(doorAsked.filter(({ kind }) => kind === "check").map(({ commit }) => commit)).toEqual([...chain.slice(3).reverse(), chain[0]]);
    // Not looked up one by one there: only the listed runs count.
    doorAsked = [];
    ciAsked = [];
    pushes = [];
    // The list holds the oldest commit's run only; a lookup by commit would find every one passed.
    const listedNone: Deps["runs"] = async ({ headSha, branch }) => {
      ciAsked.push(headSha ?? `branch:${branch}`);
      return { ok: true, runs: [run(headSha ?? chain[0]!)] } as Run;
    };
    doorAllows = new Set([chain[0]!, chain.at(-1)!]);
    expect(await moveMainIfReady(projectId, deps({ door, runs: listedNone, now: () => NOW + MAIN_MOVE_INTERVAL_MS }))).toEqual({ state: "moved", from: MAIN, to: chain[0] });
    expect(ciAsked).toEqual([`branch:rf/integration`]);
  });

  it("says that the main branch waits for tests on a newer version when an older one whose tests passed may not go, but the newest work may", async () => {
    merged(C1);
    merged(C2);
    merged(C3);
    passing = new Set([C2]);
    doorAllows = new Set([C3]);
    expect(await moveMainIfReady(projectId, deps())).toEqual({ state: "waiting", reason: expect.stringMatching(/^an older version whose tests passed may not go yet, but the newest work may, .* waits until the tests on GitHub pass for a newer version$/) });
    expect(listAttentionItems({ projectIds: [projectId], status: "open" }).filter((item) => item.key?.startsWith("main-move/"))).toEqual([]);
  });

  it("tells a person at once when main on GitHub moved to where the finished work is no plain step forward from it", async () => {
    merged(C3);
    const inspect: Deps["inspect"] = () => ({ ok: false, error: "git_failure", errorDescription: "main is not on the first-parent history of rf/integration." });
    expect(await moveMainIfReady(projectId, deps({ inspect }))).toEqual({ state: "refused", reason: expect.stringContaining("changed outside the app") });
    expect(listAttentionItems({ projectIds: [projectId], status: "open" }).filter((item) => item.key === "main-move/refused")).toHaveLength(1);
    // GitHub out of reach while comparing is a wait, in the same words each time.
    for (const text of ["fatal: unable to access 'x': Could not resolve host: github.com", "fatal: unable to access 'y': Could not resolve host: github.com"]) {
      expect(inspectFailure(text)).toEqual({ state: "waiting", reason: "GitHub could not be reached; the app tries again within the hour" });
    }
    expect(inspectFailure("GitHub has no main branch to compare.")).toEqual({ state: "waiting", reason: "GitHub could not be read; the app tries again within the hour" });
  });

  it("refuses on any finding of a must-ask guard, and when a guard fails", async () => {
    merged(C1);
    chain = [C1];
    const seen: unknown[] = [];
    const guard = (input: unknown) => {
      seen.push(input);
      return [{ guard: "test", reason: "a money question is open" }];
    };
    expect(await moveMainIfReady(projectId, deps({ guards: [guard] }))).toMatchObject({ state: "refused", reason: "a money question is open" });
    expect(seen).toEqual([expect.objectContaining({ projectId, from: MAIN, to: C1, chain: [C1], sessionIds: [expect.stringMatching(/^s-/)] })]);
    const failing = () => {
      throw new Error("boom");
    };
    expect(await moveMainIfReady(projectId, deps({ now: () => NOW + MAIN_MOVE_INTERVAL_MS, guards: [failing] }))).toMatchObject({ state: "refused", reason: "the app could not check the open questions that only a person decides" });
    expect(pushes).toEqual([]);
  });

  it("refuses when GitHub refuses the push, and leaves no move recorded", async () => {
    merged(C1);
    expect(await moveMainIfReady(projectId, deps({ push: () => ({ ok: false, error: "git_failure", errorDescription: "To https://github.com/o/r.git\n ! [remote rejected] refs/rf-push/main -> main (protected branch hook declined)" }) }))).toMatchObject({
      state: "refused",
      reason: "GitHub did not accept the change"
    });
    expect(readMainMoveRecord(projectId).moves ?? []).toEqual([]);
    expect(listAttentionItems({ projectIds: [projectId], status: "open" }).filter((item) => item.key === "main-move/refused")).toHaveLength(1);
  });

  it("says truly why a push did not happen: the app's own refusal, a branch that moved, GitHub out of reach", async () => {
    const said = (errorDescription: string) => pushFailure(errorDescription);
    // The app's own checks before the push: never "GitHub did not accept".
    expect(said("Refusing to move main: it would change files under .github or CODEOWNERS, which a person must apply.")).toEqual({ state: "refused", reason: expect.stringContaining("settings on GitHub") });
    expect(said("Refusing to move main: 0123456789ab does not contain its tip.")).toEqual({ state: "refused", reason: expect.stringContaining("the app's own last check") });
    expect(said("Refusing to move main: the mirror does not hold 0123456789ab.")).toMatchObject({ state: "refused" });
    // Waits, tried again without a notice.
    expect(said("Refusing to move main: it moved on GitHub since it was checked.")).toMatchObject({ state: "waiting" });
    expect(said("fatal: unable to access 'https://github.com/o/r.git/': Could not resolve host: github.com")).toEqual({ state: "waiting", reason: expect.stringContaining("could not be reached") });
    // Anything else stays a refusal by GitHub.
    expect(said("")).toEqual({ state: "refused", reason: "GitHub did not accept the change" });
    expect(said("x Refusing to move main: it moved on GitHub since it was checked.")).toEqual({ state: "refused", reason: "GitHub did not accept the change" });

    merged(C1);
    expect(await moveMainIfReady(projectId, deps({ push: () => ({ ok: false, error: "git_failure", errorDescription: "Refusing to move main: it moved on GitHub since it was checked." }) }))).toMatchObject({ state: "waiting" });
    expect(readMainMoveRecord(projectId)).toMatchObject({ phase: "waiting" });
    expect(listAttentionItems({ projectIds: [projectId], status: "open" }).filter((item) => item.key === "main-move/refused")).toEqual([]);
  });

  it("refuses at once, with what to do and none of git's text, when GitHub refuses the app's rights, and waits only without an answer or for GitHub's own trouble", async () => {
    // git's real words, from a local server that answers as GitHub does; git runs as the app runs it (no credential
    // helper, no prompt, the key in a header).
    const dir = makeTempDir("rf-main-move-http-");
    const env = { PATH: process.env.PATH ?? "", HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" } as unknown as NodeJS.ProcessEnv;
    execFileSync("git", ["init", "-q", "-b", "main", dir], { env });
    execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "x"], { env });
    let status = 403;
    const server = createServer((_request, response) => {
      response.writeHead(status, { "Content-Type": "text/plain" });
      // The server's text never decides: a 403 that says "connection refused", a 502 that says "denied".
      response.end(status === 403 ? "Permission to acme/factory.git denied to someone. Connection refused.\n" : status === 404 ? "Repository not found.\n" : "Permission to acme/factory.git denied.\n");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const push = (url: string) =>
      new Promise<string>((resolve) => {
        const child = spawn("git", ["-C", dir, "-c", "credential.helper=", "-c", `http.${url.split("/acme")[0]}/.extraheader=AUTHORIZATION: basic bm90LWEta2V5`, "push", url, "HEAD:refs/heads/main"], { env });
        let text = "";
        child.stderr.on("data", (chunk) => (text += chunk));
        child.on("close", () => resolve(text.trim()));
      });
    const http = `http://127.0.0.1:${port}/acme/factory.git`;
    const said: Record<string, string> = {};
    try {
      for (const answer of [401, 403, 404, 429, 500, 502, 503]) {
        status = answer;
        said[answer] = await push(http);
      }
      said.tls = await push(`https://127.0.0.1:${port}/acme/factory.git`);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    said.refused = await push(http);
    expect(said[403]).toMatch(/The requested URL returned error: 403/);
    expect(said[401]).toMatch(/could not read Username/);
    expect(said[404]).toMatch(/repository '.*' not found/);
    for (const answer of ["401", "403", "404"]) {
      expect(pushFailure(said[answer]!)).toEqual({ state: "refused", reason: expect.stringContaining("GitHub does not let the app write to the project"), todo: expect.stringContaining("GitHub connection") });
      expect(inspectFailure(said[answer]!)).toMatchObject({ state: "refused", reason: expect.stringContaining("GitHub does not let the app read the project") });
    }
    for (const answer of ["429", "500", "502", "503", "tls", "refused"]) {
      expect(pushFailure(said[answer]!)).toEqual({ state: "waiting", reason: "GitHub could not be reached; the app tries again within the hour" });
      expect(inspectFailure(said[answer]!)).toEqual({ state: "waiting", reason: "GitHub could not be reached; the app tries again within the hour" });
    }
    // git's words where it had a login to send and GitHub refused it (remote-curl.c, "Authentication failed for '%s'").
    expect(pushFailure("fatal: Authentication failed for 'https://github.com/acme/factory.git/'")).toMatchObject({ state: "refused", todo: expect.stringContaining("GitHub connection") });
    // Another answer is no wait either: GitHub did not accept the change.
    expect(pushFailure(said[403]!.replace("error: 403", "error: 400"))).toEqual({ state: "refused", reason: "GitHub did not accept the change" });

    // The notice, when reading and when writing: at once, with what to do, and nothing of git's text (no address, no login).
    merged(C1);
    const notices = () => listAttentionItems({ projectIds: [projectId], status: "open" }).filter((item) => item.key === "main-move/refused");
    const plain = (notice: ReturnType<typeof listAttentionItems>[number]) => {
      expect(notice.recommendation).toContain("GitHub connection");
      expect(`${notice.title} ${notice.detail} ${notice.recommendation}`).not.toMatch(/127\.0\.0\.1|acme|someone|Username|40[134]|requested URL|fatal|http/i);
    };
    expect(await moveMainIfReady(projectId, deps({ inspect: () => ({ ok: false, error: "git_failure", errorDescription: said[404]! }) }))).toMatchObject({ state: "refused", reason: expect.stringContaining("read the project") });
    plain(notices()[0]!);
    resolveAttentionItem(notices()[0]!.id, "dismissed", "u-admin");
    expect(await moveMainIfReady(projectId, deps({ now: () => NOW + MAIN_MOVE_INTERVAL_MS, push: () => ({ ok: false, error: "git_failure", errorDescription: said[403]! }) }))).toMatchObject({ state: "refused", reason: expect.stringContaining("write to the project") });
    plain(notices()[0]!);
    removeTempDirs();
  }, 120_000);

  it("writes its intent before the push", async () => {
    merged(C1);
    chain = [C1];
    let during: unknown;
    await moveMainIfReady(projectId, deps({ push: () => ((during = readMainMoveRecord(projectId)), { ok: true, value: null }) }));
    expect(during).toMatchObject({ phase: "pushing", from: MAIN, to: C1 });
  });

  it("puts one line in the daily digest", async () => {
    merged(C1);
    await moveMainIfReady(projectId, deps());
    expect(autoUpdateDigestLines(projectId, new Date(NOW + 3600_000))).toEqual(["Automatic updates in the last day: finished work went to the main branch once."]);
    expect(autoUpdateDigestLines(projectId, new Date(NOW + 2 * 86_400_000))).toEqual([]);
  });

  it("forgets its records with the project", async () => {
    merged(C1);
    // Written by earlier versions (the operator's record of its own commits), no longer read; still deleted.
    writeMetadataValue(mainMoveRecordedKey(projectId), "[]");
    await moveMainIfReady(projectId, deps());
    expect(readMetadataValue(mainMoveKey(projectId))).toBeTruthy();
    expect(await deleteProjectWithOptions({ projectId, actorUserId: "u-admin", projectNameConfirmation: "Main move", deleteRepositories: false, gitMode: "mock" })).toMatchObject({ ok: true });
    expect(readMetadataValue(mainMoveKey(projectId))).toBeUndefined();
    expect(readMetadataValue(mainMoveRecordedKey(projectId))).toBeUndefined();
  });

  it("is code that needs a person to change", () => {
    expect(GATE_CODE_FILES).toContain("lib/auto-update/main-move.ts");
    expect(diffHardStopPaths(["lib/auto-update/main-move.ts", "lib/git-network.ts"])).toEqual(["lib/auto-update/main-move.ts", "lib/git-network.ts"]);
  });
});

describe("the open must-ask questions guard", () => {
  const ask = (title: string, detail: string) =>
    createAttentionItem({ projectId, severity: "warning", title, detail }).item;

  it("asks the door to main with the tip read from GitHub, and moves only as far as it allows", async () => {
    merged(C1);
    merged(C2);
    merged(C3);
    // An open effect in C3: the door allows only up to C2.
    doorAllows = new Set([C1, C2]);
    expect(await moveMainIfReady(projectId, deps())).toEqual({ state: "moved", from: MAIN, to: C2 });
    // C3, after the newest commit the door allows, is asked about too: only the whole way from main could let it go.
    expect(doorAsked).toEqual([
      { kind: "newest", main: MAIN },
      { kind: "check", commit: C3, main: MAIN },
      { kind: "check", commit: C2, main: MAIN }
    ]);
    expect(pushes).toEqual([expect.objectContaining({ target: C2, expectedTip: MAIN })]);
  });

  it("moves nothing while the door allows nothing, and says it waits for the owner's answer", async () => {
    merged(C1);
    doorAllows = new Set();
    openDoorQuestion();
    expect(await moveMainIfReady(projectId, deps())).toEqual({ state: "waiting", reason: expect.stringContaining("needs your answer") });
    expect(pushes).toEqual([]);
  });

  it("moves nothing when the door refuses the very commit chosen, although it allowed a later one", async () => {
    merged(C1);
    merged(C2);
    passing = new Set([C1]);
    // The door allows C2 (a later commit undid what C1 brought), but C1 alone still brings an open effect.
    doorAllows = new Set([C2]);
    openDoorQuestion();
    expect(await moveMainIfReady(projectId, deps())).toEqual({ state: "waiting", reason: expect.stringContaining("needs your answer") });
    expect(doorAsked).toContainEqual({ kind: "check", commit: C1, main: MAIN });
    expect(pushes).toEqual([]);
  });

  it("moves nothing when the door cannot answer, and tells the person in plain words", async () => {
    merged(C1);
    const failing = { newest: async () => { throw new Error("the checkout is gone"); }, check: fakeDoor.check };
    expect(await moveMainIfReady(projectId, deps({ door: failing }))).toEqual({ state: "waiting", reason: expect.stringContaining("could not check") });
    expect(listAttentionItems({ projectIds: [projectId], status: "open" }).filter((item) => item.key === "main-move/door-unavailable")).toHaveLength(1);
    const failingCheck = { newest: fakeDoor.newest, check: async () => { throw new Error("git failed"); } };
    expect(await moveMainIfReady(projectId, deps({ now: () => NOW + MAIN_MOVE_INTERVAL_MS, door: failingCheck }))).toEqual({ state: "waiting", reason: expect.stringContaining("could not check") });
    expect(pushes).toEqual([]);
    const items = listAttentionItems({ projectIds: [projectId], status: "open" }).filter((item) => item.key === "main-move/door-unavailable");
    expect(items).toHaveLength(1);
    expect(`${items[0]!.title} ${items[0]!.detail} ${items[0]!.recommendation}`).not.toMatch(/commit|git|rf\/integration|terminal|docker/i);
  });

  it("moves nothing when the door's answer is about another commit", async () => {
    merged(C1);
    chain = [C1];
    const confused = { newest: fakeDoor.newest, check: async ({ main }: { main: string }) => verdict(C2, true) && { ...verdict(C2, true), main } };
    expect(await moveMainIfReady(projectId, deps({ door: confused }))).toMatchObject({ state: "waiting" });
    expect(pushes).toEqual([]);
  });

  it("finds an open question only a person decides about work that would reach main", () => {
    const session = merged(C1);
    const input = { projectId, from: MAIN, to: C1, chain: [C1], sessionIds: [session] };
    const item = ask(`Work from ${session} raises the budget`, "It asks to raise the daily budget to $50.");
    // Only decisions count: mark it as one, as the decision code does.
    expect(openMustAskQuestions(input)).toEqual([]);
    patchDecision(item.id);
    expect(openMustAskQuestions(input)).toEqual([expect.objectContaining({ guard: "open_must_ask_question" })]);
  });

  it("ignores a question without must-ask words", () => {
    const session = merged(C1);
    const input = { projectId, from: MAIN, to: C1, chain: [C1], sessionIds: [session] };
    patchDecision(ask(`Work from ${session} renames a heading`, "It renames a heading on the page."));
    expect(openMustAskQuestions(input)).toEqual([]);
  });

  /** The door's own daily question, stored as the door writes it, with `change` applied to its decision. */
  const doorQuestion = (change: (decision: Record<string, unknown>) => void = () => {}) => {
    const item = ask("Your yes is needed: a change waits before going live", "A change does something only you may allow: a spending limit would go from $20 to $2000. It stores a deploy key.");
    const { getDb } = requireDb();
    const row = getDb().prepare("SELECT json FROM records WHERE type = ? AND id = ?").get(ATTENTION, item.id) as { json: string };
    const value = JSON.parse(row.json) as Record<string, unknown>;
    const decision: Record<string, unknown> = {
      question: "Should it go ahead?",
      options: [],
      ruleId: "must_ask:money",
      dedupeKey: "main-door:x",
      batchId: "b",
      action: { type: "record_only", topic: "main_door", main: MAIN, tip: C3, files: ["lib/autonomy/guards.ts"], culprits: [C3], groups: [{ files: ["lib/autonomy/guards.ts"], culprits: [C3], fingerprints: ["f-a"] }] },
      mustAsk: [{ item: "limit", key: "limit:x", what: "A spending limit would go from $20 to $2000", fingerprint: "f-a" }]
    };
    change(decision);
    getDb().prepare("UPDATE records SET json = ? WHERE type = ? AND id = ?").run(JSON.stringify({ ...value, kind: "decision", decision }), ATTENTION, item.id);
    return item.id;
  };
  const action = (decision: Record<string, unknown>) => decision.action as Record<string, unknown>;

  it("does not count the door's own daily question, which the door judges for every commit, though its words are must-ask words", () => {
    const input = { projectId, from: MAIN, to: C1, chain: [C1], sessionIds: [] };
    doorQuestion();
    expect(openMustAskQuestions(input)).toEqual([]);
    // Of an older version, without groups: still the door's question.
    doorQuestion((decision) => delete action(decision).groups);
    expect(openMustAskQuestions(input)).toEqual([]);
  });

  // Widened once the door refuses held work brought in another way by itself (tests/main-move-real.test.ts, "keeps a
  // session's held work out of main"); before, such a question stopped the move.
  it("counts the door's own question as the door's also while one of its groups is about a held merge, whatever its words", () => {
    const input = { projectId, from: MAIN, to: C1, chain: [C1], sessionIds: [] };
    const id = doorQuestion((decision) => void (action(decision).groups as Array<Record<string, unknown>>).push({ files: [], culprits: [], fingerprints: ["f-a"], held: { sessionId: "s-held", tree: "t", commit: C2 } }));
    requireDb().getDb().prepare("UPDATE records SET json = json_set(json, '$.title', 'Heading', '$.detail', 'A heading.') WHERE type = ? AND id = ?").run(ATTENTION, id);
    expect(openMustAskQuestions(input)).toEqual([]);
  });

  it("still counts any other must-ask question beside the door's own", () => {
    const input = { projectId, from: MAIN, to: C1, chain: [C1], sessionIds: [] };
    doorQuestion();
    patchDecision(ask("Task it-1234 adds a deploy key", "It stores a deploy key in the repository."));
    expect(openMustAskQuestions(input)).toEqual([expect.objectContaining({ guard: "open_must_ask_question", reason: expect.stringContaining("Task it-1234 adds a deploy key") })]);
  });

  it.each<[string, (decision: Record<string, unknown>) => void]>([
    ["a group asking about a change the question does not hold", (decision) => void ((action(decision).groups as Array<Record<string, unknown>>)[0]!.fingerprints = ["f-b"])],
    ["fingerprints that are not text", (decision) => void ((action(decision).groups as Array<Record<string, unknown>>)[0]!.fingerprints = [7])],
    ["no changes", (decision) => void (decision.mustAsk = [])],
    ["no changes, in a question without groups", (decision) => void ((decision.mustAsk = []), delete action(decision).groups)],
    ["no list of changes, in a question without groups", (decision) => void (delete decision.mustAsk, delete action(decision).groups)],
    ["a change without a fingerprint, in a question without groups", (decision) => void ((decision.mustAsk = [{ item: "limit", key: "k", what: "w" }]), delete action(decision).groups)],
    ["groups that are a record with a length", (decision) => void (action(decision).groups = { length: 1, 0: { files: [], culprits: [], fingerprints: ["f-a"] } })],
    ["a change without a fingerprint", (decision) => void (decision.mustAsk = [{ item: "limit", key: "k", what: "w" }])],
    ["no groups in a list", (decision) => void (action(decision).groups = [])],
    ["a commit that is not a full id", (decision) => void (action(decision).tip = C3.slice(0, 12))],
    ["files that are not a list", (decision) => void (action(decision).files = "lib/autonomy/guards.ts")],
    ["culprits that are not a list", (decision) => void (action(decision).culprits = C3)],
    ["groups that are not a list", (decision) => void (action(decision).groups = { files: [], culprits: [], fingerprints: ["f-a"] })],
    ["a group's files that are not a list", (decision) => void ((action(decision).groups as Array<Record<string, unknown>>)[0]!.files = "x")],
    ["a group's culprits that are not a list", (decision) => void ((action(decision).groups as Array<Record<string, unknown>>)[0]!.culprits = C3)],
    ["another type of action with its topic", (decision) => void (action(decision).type = "accept_work")]
  ])("counts a question that says it is the door's but cannot be read as one, whatever its words: %s", (_what, damage) => {
    const input = { projectId, from: MAIN, to: C1, chain: [C1], sessionIds: [] };
    const id = doorQuestion(damage);
    const { getDb } = requireDb();
    // Words that are no must-ask words: the finding comes from the damage alone.
    getDb().prepare("UPDATE records SET json = json_set(json, '$.title', 'Heading', '$.detail', 'A heading.') WHERE type = ? AND id = ?").run(ATTENTION, id);
    expect(openMustAskQuestions(input)).toEqual([expect.objectContaining({ guard: "open_must_ask_question", reason: expect.stringContaining("could not be read") })]);
  });

  it("finds a must-ask question that names neither a session nor a commit of the move, such as one about a task", () => {
    const input = { projectId, from: MAIN, to: C1, chain: [C1], sessionIds: [] };
    patchDecision(ask("Task it-1234 adds a deploy key", "It stores a deploy key in the repository."));
    expect(openMustAskQuestions(input)).toHaveLength(1);
  });
});

/** The guard reads decisions: `kind: "decision"` on the stored item. */
function patchDecision(item: { id: string } | string): void {
  const id = typeof item === "string" ? item : item.id;
  const { getDb } = requireDb();
  const row = getDb().prepare("SELECT json FROM records WHERE type = ? AND id = ?").get(ATTENTION, id) as { json: string };
  const value = JSON.parse(row.json) as Record<string, unknown>;
  getDb().prepare("UPDATE records SET json = ? WHERE type = ? AND id = ?").run(JSON.stringify({ ...value, kind: "decision" }), ATTENTION, id);
}
/** The door's own daily question, open and as the door writes it: a wait for a yes then waits for its answer. */
function openDoorQuestion(): string {
  const id = createAttentionItem({ projectId, severity: "warning", title: "Your yes is needed: a change waits before going live", detail: "A change does something only you may allow." }).item.id;
  const { getDb } = requireDb();
  const row = getDb().prepare("SELECT json FROM records WHERE type = ? AND id = ?").get(ATTENTION, id) as { json: string };
  const decision = {
    question: "Should it go ahead?",
    options: [],
    ruleId: "must_ask:money",
    dedupeKey: "main-door:x",
    batchId: "b",
    action: { type: "record_only", topic: "main_door", main: MAIN, tip: C3, files: ["lib/a.ts"], culprits: [C3], groups: [{ files: ["lib/a.ts"], culprits: [C3], fingerprints: ["f-a"] }] },
    mustAsk: [{ item: "rules", key: "rules:x", what: "A test effect", fingerprint: "f-a" }]
  };
  getDb().prepare("UPDATE records SET json = ? WHERE type = ? AND id = ?").run(JSON.stringify({ ...(JSON.parse(row.json) as object), kind: "decision", decision }), ATTENTION, id);
  return id;
}
const dbModule = await import("@/lib/db/connection");
const ATTENTION = "attention_item";
const requireDb = () => dbModule;

// Real git against a local bare repository: the mirror and its checks, without a network.
describe.skipIf(process.getuid?.() === 0)("the git side", () => {
  let root: string;
  let seed: string;
  const remote = () => join(root, "remote.git");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
  const commit = (files: Record<string, string>, message = "change") => {
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(dirname(join(seed, file)), { recursive: true });
      writeFileSync(join(seed, file), text);
    }
    git(seed, "add", "-A");
    git(seed, "commit", "-q", "-m", message);
    return git(seed, "rev-parse", "HEAD");
  };
  const connection = { projectId: "p-main-move-git", githubOrg: "o", githubRepoName: "r", accessToken: "tok-main-move-4711", defaultBranch: "main", mode: "real" as const };

  beforeEach(() => {
    root = makeTempDir("rf-main-move-");
    vi.stubEnv("RF_GIT_MIRROR_ROOT", join(root, "mirrors-root"));
    vi.stubEnv("RF_STRICT_PROJECT_USERS", "0");
    setGitRemoteUrlForTests(() => remote());
    git(root, "init", "--bare", "-q", "-b", "main", remote());
    seed = join(root, "seed");
    git(root, "init", "-q", "-b", "main", seed);
    commit({ "README.md": "x\n", ".github/workflows/ci.yml": "ci\n" }, "first");
    git(seed, "push", "-q", remote(), "main");
    git(seed, "checkout", "-q", "-b", "rf/integration");
  });

  afterEach(() => {
    setGitRemoteUrlForTests(undefined);
    vi.unstubAllEnvs();
    removeTempDirs();
  });

  const pushIntegration = () => git(seed, "push", "-q", "-f", remote(), "rf/integration");
  const remoteMain = () => git(remote(), "rev-parse", "refs/heads/main");

  it("reads the first-parent commits after main and fast-forwards main to one of them, never forced", () => {
    const base = remoteMain();
    git(seed, "checkout", "-q", "-b", "rf/session-s-1", "main");
    commit({ "a.txt": "a\n" }, "session work");
    git(seed, "checkout", "-q", "rf/integration");
    git(seed, "merge", "-q", "--no-ff", "--no-edit", "rf/session-s-1");
    const m1 = git(seed, "rev-parse", "HEAD");
    const m2 = commit({ "b.txt": "b\n" }, "second");
    pushIntegration();
    const inspected = inspectMainMove({ ...connection, source: "rf/integration" });
    expect(inspected).toEqual({ ok: true, value: { defaultTip: base, sourceTip: m2, chain: [m1, m2] } });
    expect(fastForwardMain({ ...connection, source: "rf/integration", target: m1, expectedTip: base })).toEqual({ ok: true, value: null });
    expect(remoteMain()).toBe(m1);
  });

  it("refuses when main moved since it was checked", () => {
    const base = remoteMain();
    const c = commit({ "a.txt": "a\n" });
    pushIntegration();
    git(seed, "push", "-q", remote(), `${c}:refs/heads/main`);
    const result = fastForwardMain({ ...connection, source: "rf/integration", target: c, expectedTip: base });
    expect(result).toMatchObject({ ok: false, errorDescription: expect.stringContaining("moved on GitHub") });
  });

  it("refuses a commit that does not contain main's tip", () => {
    git(seed, "checkout", "-q", "--orphan", "other");
    const other = commit({ "z.txt": "z\n" });
    git(seed, "push", "-q", remote(), "other");
    const result = fastForwardMain({ ...connection, source: "other", target: other, expectedTip: remoteMain() });
    expect(result).toMatchObject({ ok: false, errorDescription: expect.stringContaining("does not contain its tip") });
    expect(remoteMain()).not.toBe(other);
  });

  it("refuses a change to protected files", () => {
    const base = remoteMain();
    const c = commit({ ".github/workflows/ci.yml": "ci changed\n" });
    pushIntegration();
    const result = fastForwardMain({ ...connection, source: "rf/integration", target: c, expectedTip: base });
    expect(result).toMatchObject({ ok: false, errorDescription: expect.stringContaining(".github") });
    expect(remoteMain()).toBe(base);
  });

  it("refuses when main is not on rf/integration's first-parent line", () => {
    git(seed, "checkout", "-q", "main");
    const onMain = commit({ "m.txt": "m\n" }, "on main");
    git(seed, "push", "-q", remote(), "main");
    git(seed, "checkout", "-q", "rf/integration");
    commit({ "i.txt": "i\n" }, "on integration");
    // main enters only through the second parent.
    git(seed, "merge", "-q", "--no-ff", "--no-edit", onMain);
    pushIntegration();
    const inspected = inspectMainMove({ ...connection, source: "rf/integration" });
    expect(inspected).toMatchObject({ ok: false, errorDescription: expect.stringContaining("first-parent") });
    // In the move's words: refused at once, since such a main branch never becomes a plain step back by itself.
    expect(inspectFailure((inspected as { errorDescription: string }).errorDescription)).toEqual({ state: "refused", reason: expect.stringContaining("changed outside the app") });
  });
});
