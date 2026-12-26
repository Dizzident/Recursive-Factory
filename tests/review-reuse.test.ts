/**
 * An owner is not asked twice about exactly the same work (lib/playbooks/review-reuse.ts), and anything it judges by
 * that differs is a new review.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { answerDecision, requestDecision } from "@/lib/autonomy/decisions";
import { evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { LOGIN_VARIABLES } from "@/lib/claude/one-shot-isolation";
import { forgetProjectLogin, recordProjectLogin } from "@/lib/claude/one-shot-login";
import { resolveProjectClaudeOAuthTokenPath, writeProjectClaudeOAuthToken } from "@/lib/claude/oauth-token-store";
import { createSession, deleteProjectWithOptions, getProjectById, getSessionById, listAllProjects, listAutopilotAudit, listPlaybooks, ownerReviewsKey, patchSession, readMetadataValue, recordAgentTurn, saveInstructionProposal, setPlaybookBuilderInstructions, setSessionPlan, transitionSessionStatus, updatePlaybook, writeMetadataValue } from "@/lib/mock-db";
import type { ChangeSet } from "@/lib/playbooks/owner-review";
import { ensureProjectUnixIdentity } from "@/lib/project-user-runtime";
import { PROJECT, clearBusyProject, clearQueuedTasks, executingSession, fakeRunner, setPolicy, shownDiffs } from "./autonomy-helpers";
import { makePassableTempDir } from "./temp";
import { approve, changes, installOwners, ownerVerdicts } from "./workflows-helpers";
import type { Verdict } from "./workflows-helpers";

const [COMMIT, OTHER, FROM, TIP] = ["a", "b", "d", "f"].map((letter) => letter.repeat(40));
const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "r", alreadyRunning: false }));
const escalate = (): Verdict => ({ decision: "escalate", summary: "PICK-ONE" });

let turns = 0;

interface Turn {
  commit?: string;
  change?: Partial<ChangeSet>;
  verdicts?: Parameters<typeof ownerVerdicts>[0];
  lastText?: string;
  repoRoot?: string;
}

/** One more turn of the agent; returns how many owners were asked. Both owners take lib/mock-db.ts. */
async function turn(sessionId: string, options: Turn = {}) {
  turns += 1;
  recordAgentTurn(sessionId, { state: "idle", subtype: "success", endedAt: new Date(Date.UTC(2030, 0, 1, 0, 0, turns)).toISOString(), lastText: options.lastText ?? `Nothing new, turn ${turns}.` });
  const commit = options.commit ?? COMMIT;
  const files = options.change?.files ?? ["lib/mock-db.ts"];
  const seen: ClaudeOneShotInput[] = [];
  const result = await evaluateFinishedSession(sessionId, {
    runner: fakeRunner({ commit }).runner,
    hasScript: () => true,
    startAgent: startAgent as never,
    owner: {
      change: async () => ({ files, diffs: shownDiffs(files), judged: { commit, tree: "c".repeat(40), from: FROM }, baseTip: TIP, ...options.change }),
      oneShot: ownerVerdicts(options.verdicts ?? { architect: approve, security: approve }, seen) as never,
      repoRoot: options.repoRoot ?? getSessionById(sessionId)!.worktreePath
    }
  });
  return { asked: seen.length, result };
}

/** A session whose finished work waits for a person after both owners reviewed it. */
async function reviewed(verdicts?: Turn["verdicts"]) {
  const session = executingSession();
  patchSession(session.id, { worktreePath: makePassableTempDir("rf-reuse-") });
  const first = await turn(session.id, { verdicts });
  expect(first).toMatchObject({ asked: 2, result: { action: "asked" } });
  return session.id;
}

const architect = () => listPlaybooks({ projectIds: [PROJECT] }).find((playbook) => playbook.templateKey === "architect-owner")!;

/** What an ordinary Claude Code takes its model from. */
function writeSettings(folder: string, settings: object) {
  mkdirSync(join(folder, ".claude"), { recursive: true });
  writeFileSync(join(folder, ".claude", "settings.json"), JSON.stringify(settings));
}

afterEach(() => {
  vi.unstubAllEnvs();
});

const token = (name: string) => `sk-ant-oat01-${name.padEnd(30, "0")}`;
const user = () => ensureProjectUnixIdentity(PROJECT);
/** A login of the project's own, as the login page saves it. */
const signIn = (name: string) => {
  writeProjectClaudeOAuthToken({ ...user(), token: token(name) });
  recordProjectLogin(PROJECT, token(name));
};

beforeEach(() => {
  vi.stubEnv("RF_USER_HOME_ROOT", makePassableTempDir("rf-reuse-home-"));
  for (const name of LOGIN_VARIABLES) vi.stubEnv(name, undefined);
  // Made up. Without any login no call can run, and nothing is used again.
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", token("deployment"));
  clearBusyProject();
  clearQueuedTasks();
  setPolicy("guided");
  installOwners();
  startAgent.mockClear();
});

describe("the same work again", () => {
  it.each<[string, Turn["verdicts"]]>([
    ["approvals", undefined],
    ["an escalation", { architect: escalate, security: approve }]
  ])("is not reviewed twice, and the question rests on the same answers: %s", async (_case, verdicts) => {
    const id = await reviewed(verdicts);
    const record = getSessionById(id)!.reviewRecord;
    // An owner asked now would say something else.
    const again = await turn(id, { verdicts: { architect: () => changes("ASKED-AGAIN"), security: () => changes("ASKED-AGAIN") } });
    expect(again).toMatchObject({ asked: 0, result: { action: "asked" } });
    expect(getSessionById(id)!.reviewRecord).toEqual(record);
    expect(record?.ownersApproved).toBe(!verdicts);
    expect(listAutopilotAudit(PROJECT).filter((event) => event.outcome.startsWith("Not reviewed again"))).toHaveLength(2);
  });

  it("is not reviewed twice for what no call of the app reads: settings files, and the deployment's variables on the project's own login", async () => {
    signIn("own");
    const id = await reviewed();
    writeSettings(getSessionById(id)!.worktreePath!, { model: "other" });
    writeSettings(user().homeDir, { model: "other" });
    vi.stubEnv("ANTHROPIC_MODEL", "other");
    expect((await turn(id)).asked).toBe(0);
  });

  it("keeps no login where the answers are stored", async () => {
    signIn("own");
    const id = await reviewed();
    const stored = readMetadataValue(ownerReviewsKey(id))!;
    for (const secret of [token("own"), token("deployment")]) expect(stored).not.toContain(secret);
  });

  it("reads the checks again all the same", async () => {
    const id = await reviewed();
    const { runner, calls } = fakeRunner({ commit: COMMIT, tests: 1 });
    recordAgentTurn(id, { state: "idle", subtype: "success", endedAt: new Date(Date.UTC(2031, 0, 1)).toISOString(), lastText: "Nothing new." });
    expect(await evaluateFinishedSession(id, { runner, hasScript: () => true, startAgent: startAgent as never })).toMatchObject({ action: "unfinished_handed_back" });
    expect(calls).toContain("npm test");
  });
});

describe("anything else is a new review", () => {
  const cases: Array<[string, Turn | ((id: string) => void | Promise<void>)]> = [
    ["a new commit", { commit: OTHER }],
    ["a new commit with the same tree and diff", { commit: OTHER, change: { judged: { commit: OTHER, tree: "c".repeat(40), from: FROM } } }],
    ["a base that moved into the session's files, so the change is measured from another commit", { change: { judged: { commit: COMMIT, tree: "c".repeat(40), from: OTHER } } }],
    ["a base that moved elsewhere, an owner's area included", { change: { baseTip: OTHER } }],
    ["a base that could not be read", { change: { baseTip: undefined } }],
    ["a diff that reads differently", { change: { diffs: { "lib/mock-db.ts": "+other" } } }],
    ["another reading folder", { repoRoot: "/nonexistent" }],
    ["changed owner instructions", () => void updatePlaybook(architect().id, { ...architect(), instructions: "Look at names only." })],
    [
      "another plan",
      (id) => {
        setSessionPlan(id, "Steps:\n1. Something else");
        transitionSessionStatus(id, "executing");
      }
    ],
    ["statuses that read differently", { change: { statuses: { "lib/mock-db.ts": "added" } } }],
    ["a final report that names another loosening", (id) => void patchSession(id, { reportedLoosenings: { turnEndedAt: "t2", built: ["x"], loosenings: ["the cap is 5"] } })],
    ["a final report that lists another thing built", (id) => void patchSession(id, { reportedLoosenings: { turnEndedAt: "t2", built: ["y"], loosenings: [] } })],
    [
      "requests of a merge review that nothing was done about",
      (id) => void patchSession(id, { integrationState: { status: "queued", attempts: 1, queuedAt: "", updatedAt: "", reviewRequests: ["Security: MERGE-REQUEST."] } })
    ],
    ["another default model in the environment of a call on the deployment's login", () => void vi.stubEnv("ANTHROPIC_MODEL", "other")],
    ["another login of the deployment", () => void vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", token("deployment-2"))],
    ["a sign-in with a login of the project's own", () => signIn("own")],
    ["the deployment's login going away", () => void vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", undefined)],
    [
      "a person's answer about this session",
      async (id) => {
        const { item } = requestDecision({ projectId: PROJECT, dedupeKey: `t:${id}`, title: "Merge?", question: "Q", context: "C", options: [{ id: "noted", label: "Noted", description: "" }], ruleId: "deploy", action: { type: "record_only", topic: "merge", sessionId: id } });
        expect(await answerDecision({ itemId: item.id, user: { id: "u-admin", role: "admin" }, optionId: "noted" })).toMatchObject({ ok: true });
      }
    ]
  ];

  it.each(cases)("after %s", async (_case, next) => {
    const id = await reviewed();
    if (typeof next === "function") await next(id);
    // A change of one owner's instructions concerns that owner alone.
    expect((await turn(id, typeof next === "function" ? {} : next)).asked).toBe(_case === "changed owner instructions" ? 1 : 2);
  });

  it("after the agent asked for a person, which a later review shows", async () => {
    const id = await reviewed();
    patchSession(id, { integrationState: { status: "queued", attempts: 1, queuedAt: "", updatedAt: "", reviewRequests: ["Security: MERGE-REQUEST."] } });
    expect((await turn(id)).asked).toBe(2);
    expect((await turn(id)).asked).toBe(0);
    patchSession(id, { carriedEscalations: [{ id: "esc-1", at: "2030-01-01T00:00:00.000Z", ownerId: "agent", ownerName: "The agent", kind: "escalate", text: "MY-WORDS", needsPerson: true }] });
    expect((await turn(id)).asked).toBe(2);
  });

  it("after a request for changes, even when the agent changed nothing", async () => {
    const session = executingSession();
    patchSession(session.id, { worktreePath: makePassableTempDir("rf-reuse-") });
    expect(await turn(session.id, { verdicts: { architect: approve, security: () => changes("Fix it.") } })).toMatchObject({ asked: 2, result: { action: "owner_changes_requested" } });
    expect((await turn(session.id)).asked).toBe(2);
  });

  it("after the owner's accepted or proposed rules changed, which are in its prompt", async () => {
    const owner = () => listPlaybooks().find((playbook) => playbook.projectId === PROJECT && playbook.templateKey === "architect-owner")!;
    const id = await reviewed();
    setPlaybookBuilderInstructions(owner().id, { path: "docs/architecture/builder-instructions.md", blobId: "9".repeat(40), acceptedAt: "x", firstAcceptedAt: "x", sessionId: "s-other" });
    expect((await turn(id)).asked).toBe(1);
    expect((await turn(id)).asked).toBe(0);
    saveInstructionProposal({ projectId: PROJECT, ownerPlaybookId: owner().id, rule: "NEW-RULE", when: "always", why: "w", occurrences: [], status: "open", createdAt: "x", updatedAt: "x" });
    expect((await turn(id)).asked).toBe(1);
  });

  it("while no login can be used, although nothing else changes", async () => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", undefined);
    const id = await reviewed();
    expect((await turn(id)).asked).toBe(2);
  });

  it("while the project's own login is replaced or gone, so that no call may run, and after a sign-in with another one", async () => {
    signIn("own");
    const id = await reviewed();
    expect((await turn(id)).asked).toBe(0);
    writeProjectClaudeOAuthToken({ ...user(), token: token("planted") });
    expect((await turn(id)).asked).toBe(2);
    rmSync(resolveProjectClaudeOAuthTokenPath(user().homeDir));
    expect((await turn(id)).asked).toBe(2);
    signIn("other");
    expect((await turn(id)).asked).toBe(2);
  });

  it("after a review during which the login changed", async () => {
    const session = executingSession();
    patchSession(session.id, { worktreePath: makePassableTempDir("rf-reuse-") });
    const verdict = () => (signIn("meanwhile"), approve());
    await turn(session.id, { verdicts: { architect: verdict, security: verdict } });
    // Back to what it was before the review.
    forgetProjectLogin(PROJECT);
    rmSync(resolveProjectClaudeOAuthTokenPath(user().homeDir));
    expect((await turn(session.id)).asked).toBe(2);
  });

  it("after a restart of the app, which may bring other rules", async () => {
    const id = await reviewed();
    (globalThis as { __rfReviewProcess?: string }).__rfReviewProcess = undefined;
    expect((await turn(id)).asked).toBe(2);
  });

  it("while the commit of the base branch cannot be read", async () => {
    const session = executingSession();
    patchSession(session.id, { worktreePath: makePassableTempDir("rf-reuse-") });
    const change = { baseTip: undefined };
    for (let i = 0; i < 2; i += 1) expect((await turn(session.id, { change })).asked).toBe(2);
  });

  it("after a review that could not run", async () => {
    const id = await reviewed({ architect: undefined, security: approve });
    expect((await turn(id)).asked).toBe(1);
  });

  it("for builder instructions, whose review also decides which rules apply", async () => {
    const session = executingSession();
    patchSession(session.id, { worktreePath: makePassableTempDir("rf-reuse-") });
    const change = { files: ["docs/architecture/builder-instructions.md"] };
    const first = await turn(session.id, { change });
    expect(first.asked).toBeGreaterThan(0);
    expect((await turn(session.id, { change })).asked).toBe(first.asked);
  });

  it("when the stored answer is about another commit, was given in a folder that could not be verified, or cannot be read", async () => {
    const id = await reviewed();
    for (const wrong of [{ judgedCommit: OTHER }, { folderUnverified: true }]) {
      const stored = JSON.parse(readMetadataValue(ownerReviewsKey(id))!) as Record<string, { decision: object }>;
      for (const entry of Object.values(stored)) Object.assign(entry.decision, wrong);
      writeMetadataValue(ownerReviewsKey(id), JSON.stringify(stored));
      expect((await turn(id)).asked).toBe(2);
    }
    writeMetadataValue(ownerReviewsKey(id), "{");
    expect((await turn(id)).asked).toBe(2);
  });
});

/** A session of a project that is not deleted. */
function projectOfAnother(): string {
  const other = listAllProjects().find((project) => project.id !== PROJECT)!;
  return createSession({ projectId: other.id, userId: "u-admin", initialPrompt: "Other work" }).id;
}

it("deletes the stored reviews with the project, those of an earlier deleted one included, and no others", async () => {
  const id = await reviewed();
  // An older version of the app left these behind; the last two are not such rows.
  const kept = projectOfAnother();
  for (const key of [ownerReviewsKey("s-gone"), ownerReviewsKey(kept), "owner_reviews_other:s-gone"]) writeMetadataValue(key, "{}");
  expect(readMetadataValue(ownerReviewsKey(id))).toBeTruthy();
  const project = getProjectById(PROJECT)!;
  expect((await deleteProjectWithOptions({ projectId: PROJECT, actorUserId: "u-admin", projectNameConfirmation: project.name, deleteRepositories: false })).ok).toBe(true);
  for (const session of [id, "s-gone"]) expect(readMetadataValue(ownerReviewsKey(session))).toBeFalsy();
  for (const key of [ownerReviewsKey(kept), "owner_reviews_other:s-gone"]) expect(readMetadataValue(key)).toBe("{}");
});
