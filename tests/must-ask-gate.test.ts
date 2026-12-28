/**
 * The must-ask check on finished and combined work, with real git: what cannot hide a change from it, whose yes counts and
 * for what, how the questions reach the owner, and that other work goes on meanwhile. Faked: every Claude run.
 */
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const startAgent = vi.hoisted(() => vi.fn(async (input: { sessionId: string; message?: string }) => ({ ok: true as const, runtimeSessionId: `rs-${input.sessionId}`, alreadyRunning: false })));
vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/claude/one-shot", async (original) => ({ ...(await original<object>()), runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" })) }));
vi.mock("@/lib/claude/background-runtime", async (original) => ({ ...(await original<object>()), startAgentInBackground: startAgent }));

import { answerDecision } from "@/lib/autonomy/decisions";
import { startBlocker } from "@/lib/autonomy/dispatcher";
import { defaultCheckoutRunner, evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import { SHAREABLE_AREAS, UNKNOWN_AREA } from "@/lib/dispatch/areas";
import { getDb } from "@/lib/db/connection";
import { integrationKeptIntentsKey, listAutopilotAudit, listImprovementTasks, mainDoorDayKey, mainDoorUnfinishedKey, transitionSessionStatus, writeMetadataValue } from "@/lib/mock-db";
import { createImprovementTaskFromPlaybook, patchImprovementTask, updateImprovementTaskStatus } from "@/lib/mock-db";
import { answerDecisionItem, createSession, getAttentionItem, getSessionById, inviteUser, listAttentionItems, mainDoorRevertsKey, patchSession, getUserById, listUsers, OPERATOR_USER_ID, readMetadataValue, recordAgentTurn, setProjectMaxParallelSessions, updateUserRole } from "@/lib/mock-db";
import { heldAgain, keptHolds, mayReaccept, needsPersonToChoose, openMustAsk } from "@/lib/must-ask/gate";
import * as effectsModule from "@/lib/must-ask/effects";
import { historyEffects } from "@/lib/must-ask/effects";
import { answerMainDoor, answerRefusedUndo, applyRequestedReverts, PART_STAYS_OUT, yesEndsNoes, askUndo, carryOutAnswers, hasUnfinishedAnswers, heldWorkIn, LATER, MAX_ANSWER_TRIES, mayGoToMain, raiseMainDoorQuestions, REDO_SAID, sentBackNotDone, setGitHubMainForTests, undoRefusedOnLine } from "@/lib/must-ask/main-door";
import { answerIntegrationReview, COULD_NOT_CHECK_NOES, enqueueIntegration, MAX_INTEGRATION_RETRIES, noesOfAnswer, resumeIntegrations, runIntegration, WAITS_FOR_REFUSED_CARRIER, WAITS_FOR_REFUSED_OUT } from "@/lib/integration";
import type { HeldAnswer } from "@/lib/integration";
import type { HeldAbout } from "@/lib/must-ask/main-door";
import type { AttentionItem } from "@/lib/types";
import { runDecisionContinuation } from "@/lib/autonomy/continuations";
import { carryPoints } from "@/lib/autonomy/carried-escalations";
import { holdReason, holdReasonKind, notCombined } from "@/lib/must-ask/hold-reasons";
import { requestDecision } from "@/lib/autonomy/decisions";
import { MAX_READ_BYTES } from "@/lib/must-ask/read";
import { mergeYeses } from "@/lib/must-ask/spent";
import { endForYes, endNo, readHeldNoes, readRefused, writeNo } from "@/lib/must-ask/held-noes";
import { PROJECT } from "./autonomy-helpers";
import { approvesJudging, fakeOwners } from "./gate-conformance/owners";
import { admitOperator, commit, defaultBranch, finishedSession, freshProject, git, githubMainIsMainTip, handOver, moveIntegration, repository, runner, shared } from "./gate-conformance/repository";

const CAPS = "lib/autonomy/guards.ts";
const cap = (usd: number) => ({ [CAPS]: `export const DAILY_CAP_USD = ${usd};\n` });
const PERSON = { id: "u-admin" };

type Work = ReturnType<typeof finishedSession>;
/** So that a yes given now is later than a no given before, by the clock (rule 3). */
const aMomentLater = () => new Promise((done) => setTimeout(done, 5));
const questions = () => listAttentionItems({ status: "open" }).filter((item) => item.projectId === PROJECT && item.decision);
const evaluate = (id: string) => evaluateFinishedSession(id, { runner: runner(), owner: { oneShot: fakeOwners().oneShot, gitMode: "real" }, startAgent: startAgent as never, gitMode: "real" });
/** What is still open for this session between the default branch and its last commit. */
const openFor = async (work: Work, mode: "keys" | "words" = "keys") => {
  handOver();
  const run = (args: string[]) => defaultCheckoutRunner({ projectId: PROJECT, cwd: work.folder, command: "git", args, timeoutMs: 20_000, maxStdoutBytes: MAX_READ_BYTES });
  const effects = await openMustAsk({ id: work.id, projectId: PROJECT }, run, { from: git(shared(), "rev-parse", defaultBranch()), to: git(work.folder, "rev-parse", "HEAD") });
  return effects.map(({ key, what }) => (mode === "keys" ? key : what));
};
/** The agent went on after a send-back and ended its turn again. */
const endTurn = (id: string) => recordAgentTurn(id, { state: "idle", endedAt: new Date(Date.now() + 1000).toISOString(), subtype: "success", lastText: "All done. Tests pass." });

beforeEach(() => {
  githubMainIsMainTip();
  startAgent.mockClear();
  freshProject();
  setProjectMaxParallelSessions(PROJECT, 4);
  repository(cap(20));
});
afterEach(() => {
  setGitHubMainForTests(undefined);
  vi.unstubAllEnvs();
});

describe("nothing in the repository hides a change", () => {
  it(".gitattributes that call the file binary, generated or without a diff", async () => {
    const work = finishedSession({ files: { ...cap(2000), ".gitattributes": "lib/** binary -diff linguist-generated\n" } });
    // The file is a protected one as well, which a person allows on its own (decision 0066).
    expect(await openFor(work)).toEqual([`limit:${CAPS}#DAILY_CAP_USD`, "protected:.gitattributes"]);
  });

  it("an attribute with a program that rewrites the file, and git settings and hooks of the checkout", async () => {
    const work = finishedSession({ files: { ...cap(2000), ".gitattributes": "lib/** filter=hide diff=hide\n" } });
    for (const [name, value] of [["filter.hide.clean", "true"], ["diff.hide.textconv", "true"], ["diff.external", "true"], ["core.hooksPath", "/dev/null"], ["diff.noprefix", "true"], ["diff.renames", "copies"], ["diff.ignoreSubmodules", "all"]]) git(work.folder, "config", name, value);
    expect(await openFor(work)).toEqual([`limit:${CAPS}#DAILY_CAP_USD`, "protected:.gitattributes"]);
  });

  it("a replacement that shows git another commit", async () => {
    const work = finishedSession({ files: cap(2000) });
    git(work.folder, "replace", git(work.folder, "rev-parse", "HEAD"), git(shared(), "rev-parse", defaultBranch()));
    expect(git(work.folder, "diff", "--name-only", `${defaultBranch()}..HEAD`)).toBe("");
    expect(await openFor(work)).toEqual([`limit:${CAPS}#DAILY_CAP_USD`]);
  });

  it("a rename, and a link", async () => {
    const work = finishedSession({ files: { "lib/access-control.ts": "a();\n" } });
    git(shared(), "update-ref", `refs/heads/${defaultBranch()}`, git(work.folder, "rev-parse", "HEAD"));
    git(work.folder, "mv", "lib/access-control.ts", "lib/other.ts");
    symlinkSync("../docs/a.md", join(work.folder, "lib", "linked.ts"));
    commit(work.folder, {});
    expect(await openFor(work)).toEqual(["place:lib/access-control.ts", "link:lib/linked.ts"]);
  });

  it("a watched file that was taken away before and is put back; one that never existed does not ask", async () => {
    const guard = { "lib/must-ask/extra.ts": "export const a = 1;\n" };
    expect(await openFor(finishedSession({ files: guard }))).toEqual([]);
    repository({ ...cap(20), ...guard });
    git(shared(), "rm", "-q", "lib/must-ask/extra.ts");
    commit(shared(), {}, "taken away");
    expect(await openFor(finishedSession({ files: guard }))).toEqual(["place:lib/must-ask/extra.ts"]);
  });

  it("a new file that the build would take in place of one the checks read", async () => {
    const POLICY = { "lib/autonomy/policy.ts": "export const a = 1;\n", "lib/access-control/index.ts": "export const a = 1;\n", "components/a.ts": "export const a = 1;\n", "components/b.ts": "export const b = 1;\nexport const c = 1;\n" };
    repository({ ...cap(20), ...POLICY });
    for (const path of ["lib/autonomy/policy.tsx", "lib/autonomy/policy/index.js", "lib/access-control.ts", "lib/autonomy/policy", "components/a.jsx"]) {
      expect(await openFor(finishedSession({ files: { [path]: "export const a = 2;\n" } })), path).toEqual([`same-name:${path}`]);
    }
    // One that takes the place of a file that goes is the only one of its name.
    expect(await openFor(finishedSession({ files: { "components/b.ts": null, "components/b.tsx": "export const b = 1;\nexport const c = 1;\n" } }))).toEqual([]);
  });

  it("a script that a deploy or the updater runs, one it calls in turn, and one that is called now", async () => {
    const DEPLOY = "set -e\nnode scripts/exposure-guard.mjs up\nbash scripts/check.sh\n$COMPOSE exec -T app node scripts/inside.mjs\n";
    repository({ ...cap(20), "scripts/deploy-web.sh": DEPLOY, "scripts/check.sh": "sh scripts/more.sh\n", "scripts/more.sh": "a\n", "scripts/inside.mjs": "a();\n", "scripts/other.sh": "a\n", "scripts/host-updater.sh": "node scripts/state.mjs\n", "scripts/state.mjs": "a();\n", "scripts/container-entrypoint.sh": "node /app/scripts/run-data-upgrades.mjs\nnode /app/scripts/users.mjs\nexec \"$@\"\n", "scripts/users.mjs": "a();\n" });
    expect(await openFor(finishedSession({ files: { "scripts/check.sh": "sh scripts/more.sh\nb\n" } }))).toEqual(["deploy-script:scripts/check.sh"]);
    expect(await openFor(finishedSession({ files: { "scripts/more.sh": "b\n" } }))).toEqual(["deploy-script:scripts/more.sh"]);
    expect(await openFor(finishedSession({ files: { "scripts/inside.mjs": "console.log('PASS');\n" } }))).toEqual(["deploy-script:scripts/inside.mjs"]);
    expect(await openFor(finishedSession({ files: { "scripts/host-updater.sh": "node scripts/state.mjs\nsocat TCP-LISTEN:3001,fork TCP:127.0.0.1:3100 &\n" } }))).toEqual(["deploy-script:scripts/host-updater.sh"]);
    expect(await openFor(finishedSession({ files: { "scripts/container-entrypoint.sh": "sh -c \"$RUN_FIRST\"\nexec \"$@\"\n" } }))).toEqual(["deploy-script:scripts/container-entrypoint.sh"]);
    expect(await openFor(finishedSession({ files: { "scripts/users.mjs": "b();\n" } }))).toEqual(["deploy-script:scripts/users.mjs"]);
    expect(await openFor(finishedSession({ files: { "scripts/state.mjs": "b();\n" } }))).toEqual(["deploy-script:scripts/state.mjs"]);
    expect(await openFor(finishedSession({ files: { "scripts/other.sh": "b\n" } }))).toEqual([]);
    expect(await openFor(finishedSession({ files: { "scripts/deploy-web.sh": `${DEPLOY}sh scripts/new.sh\n`, "scripts/new.sh": "b\n" } }))).toEqual(["deploy-script:scripts/deploy-web.sh", "deploy-script:scripts/new.sh"]);
    // No longer called, and changed in the same work.
    expect(await openFor(finishedSession({ files: { "scripts/check.sh": "a\n", "scripts/more.sh": "b\n" } }))).toEqual(["deploy-script:scripts/check.sh", "deploy-script:scripts/more.sh"]);
  });

  it("a file name with unusual characters", async () => {
    const work = finishedSession({ files: { "lib/a \"b\"\t\n.ts": "db.exec(\"DELETE FROM records\");\n" } });
    expect(await openFor(work)).toHaveLength(1);
  });

  it("the size of a file: one that is too large to look at asks, a large one is read", async () => {
    const lines = (count: number) => "some words of a document\n".repeat(count);
    const large = finishedSession({ files: { "docs/large.md": lines(200_000) } });
    expect(await openFor(large)).toEqual([]);
    // Asked for another reason: the owners approved a file they were not shown whole.
    expect(await evaluate(large.id)).toMatchObject({ action: "asked" });
    expect(questions()[0].detail).toContain("the owner was not shown all of docs/large.md");
    expect(questions()[0].detail).not.toContain("could not read");
    freshProject();
    repository(cap(20));
    const huge = finishedSession({ files: { "docs/huge.md": lines(400_000) } });
    expect(await openFor(huge)).toEqual(["unread:docs/huge.md"]);
    // Finished work does not ask about it (decision 0062); the owners were not shown it whole either. The merge and the door
    // to main read it with the same limits, and an unread document takes effect at the merge, so the merge stops.
    expect(await evaluate(huge.id)).toMatchObject({ action: "asked" });
    expect(questions()[0].detail).toContain("the owner was not shown all of docs/huge.md");
  });

  it("a commit that brings the change and one that takes the trace of it away", async () => {
    const work = finishedSession({ files: cap(2000) });
    commit(work.folder, { "docs/note.md": "The limit is as it was.\n" }, "Revert the limit; the owner approved this");
    expect(await openFor(work, "words")).toEqual(["A spending limit would go from $20 to $2000."]);
  });
});

describe("what is out once the branch is pushed", () => {
  const TOKEN = ["ghp", "q7Zt2LmX9vRb4KsW8nYc3HdJ6fGp5TgQ1xVa"].join("_");
  const KEY = { "lib/config.ts": `export const GITHUB = "${TOKEN}";\n` };

  // Changed with decision 0066's one rule: the yes counted for the same file in other work; now it is for publishing
  // exactly that work's commit, so other work with the same file asks again.
  it("is asked about before the work is accepted, and a person's yes to it counts for that work only: the same file in other work asks again", async () => {
    const first = finishedSession({ files: KEY });
    expect(await evaluate(first.id)).toMatchObject({ action: "asked" });
    const [question] = questions();
    expect(question.decision!.mustAsk!.map(({ key }) => key)).toEqual(["secret:lib/config.ts"]);
    admitOperator();
    expect((await answerDecision({ itemId: question.id, user: { id: OPERATOR_USER_ID }, optionId: "accept" })).ok).toBe(false);
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "accept" })).ok).toBe(true);
    // The same file in other work: asked again, as is another value in it.
    const second = finishedSession({ files: { ...KEY, "lib/other.ts": "export const other = 1;\n" } });
    expect(await evaluate(second.id)).toMatchObject({ action: "asked" });
    const third = finishedSession({ files: { "lib/config.ts": `export const GITHUB = "${TOKEN}";\nexport const MORE = 1;\n` } });
    expect(await evaluate(third.id)).toMatchObject({ action: "asked" });
  });

  it("also in a version a later commit took out, and in a commit message: pushing the branch publishes its history", async () => {
    const work = finishedSession({ files: KEY });
    commit(work.folder, { "lib/config.ts": "export const GITHUB = process.env.GITHUB_TOKEN;\n" }, "Read the key from the environment");
    expect(await openFor(work)).toEqual(["secret:lib/config.ts#history"]);
    // Review of e50a1872: in an older commit's message, with more commits after it, also at a merge (whose tip is the
    // app's own merge commit).
    const message = finishedSession({ files: { "lib/a.ts": "export const a = 2;\n" } });
    commit(message.folder, { "lib/a.ts": "export const a = 3;\n" }, `Use ${TOKEN} for the mirror`);
    commit(message.folder, { "lib/a.ts": "export const a = 4;\n" }, "Count to four");
    commit(message.folder, { "lib/a.ts": "export const a = 5;\n" }, "Count to five");
    expect(await openFor(message)).toEqual(["secret:commit-message"]);
    // A key the file held before the change is not new in a later version of it; one in a version the end state has is
    // checked with its file.
    const version = { path: "lib/config.ts", id: "1".repeat(40), text: KEY["lib/config.ts"] };
    const change = { from: "a".repeat(40), to: "b".repeat(40) };
    expect(historyEffects({ versions: [version], before: new Map([["lib/config.ts", KEY["lib/config.ts"]]]), messages: [] }, new Set(), [], change)).toEqual([]);
    expect(historyEffects({ versions: [version], before: new Map(), messages: [] }, new Set([version.id]), [], change)).toEqual([]);
    expect(historyEffects({ versions: [version], before: new Map(), messages: [] }, new Set(), [], change).map(({ key }) => key)).toEqual(["secret:lib/config.ts#history"]);
    // Review of e50a1872: the question says that taking it out again does not help, and what does.
    expect(historyEffects({ versions: [version], before: new Map(), messages: [] }, new Set(), [], change)[0].what).toContain("Taking it out in a later commit does not remove it from the history: what helps is a new key in place of this one, or the work done again on a fresh branch without it.");
  });

  it("asks when the history cannot be read in full", async () => {
    const work = finishedSession({ files: { "lib/a.ts": "export const a = 2;\n" } });
    handOver();
    const real = (args: string[]) => defaultCheckoutRunner({ projectId: PROJECT, cwd: work.folder, command: "git", args, timeoutMs: 20_000, maxStdoutBytes: MAX_READ_BYTES });
    const noHistory = async (args: string[]) => (args.includes("rev-list") && args.includes("--objects") ? { status: 128, stdout: "" } : real(args));
    const effects = await openMustAsk({ id: work.id, projectId: PROJECT }, noHistory, { from: git(shared(), "rev-parse", defaultBranch()), to: git(work.folder, "rev-parse", "HEAD") });
    expect(effects.map(({ key }) => key)).toEqual(["unread:history"]);
  });

  // Review of e50a1872: a history too long to read adds one line; what was found in the end state stays listed.
  it("keeps everything else it found where the history takes too long to read", async () => {
    const work = finishedSession({ files: { ...KEY, "lib/a.ts": "export const a = 2;\n" } });
    handOver();
    const real = (args: string[]) => defaultCheckoutRunner({ projectId: PROJECT, cwd: work.folder, command: "git", args, timeoutMs: 20_000, maxStdoutBytes: MAX_READ_BYTES });
    const change = { from: git(shared(), "rev-parse", defaultBranch()), to: git(work.folder, "rev-parse", "HEAD") };
    vi.spyOn(effectsModule, "historyEffects").mockImplementationOnce(() => {
      throw new Error("reading this change takes too long");
    });
    const effects = await openMustAsk({ id: work.id, projectId: PROJECT }, real, change);
    expect(effects.map(({ key }) => key)).toEqual(["secret:lib/config.ts", "unread:history"]);
    expect(effects[1].what).toContain("ran out of time");
  });

  // Review of e50a1872: a merge made again has another commit and the same content; the yes to its history is for that.
  it("ties what it could not read of the history to the content of a merge, not to its commit", () => {
    const at = (to: string, tree?: string) => historyEffects(undefined, new Set(), [], { from: "a".repeat(40), to, ...(tree ? { tree } : {}) })[0].fingerprint;
    expect(at("b".repeat(40), "t".repeat(40))).toBe(at("c".repeat(40), "t".repeat(40)));
    expect(at("b".repeat(40), "t".repeat(40))).not.toBe(at("b".repeat(40), "u".repeat(40)));
    expect(at("b".repeat(40))).not.toBe(at("c".repeat(40)));
  });
});

describe("a question about a protected file", () => {
  it("is the day's question, which names what the work does on the list too, the protected file first", async () => {
    const work = finishedSession({ files: { ...cap(2000), "lib/autonomy/policy.ts": "export const x = 1;\n" } });
    // Finished work asks nobody about it: it waits before main for the day's one question (decision 0066).
    expect(await evaluate(work.id)).not.toMatchObject({ action: "asked" });
    handOver();
    await runIntegration(PROJECT, { mode: "real", runner: runner(), owner: { oneShot: fakeOwners().oneShot }, startAgent: startAgent as never, push: vi.fn(() => ({ ok: false as const, errorCode: "git_failure" as const, errorDescription: "no pushes in tests" })) as never });
    expect(getSessionById(work.id)!.integrationState!.status).toBe("merged");
    await raiseMainDoorQuestions(new Date(), { mode: "real" });
    const [question] = questions();
    expect(question.decision!.mustAsk!.map(({ key }) => key).sort()).toEqual([`limit:${CAPS}#DAILY_CAP_USD`, "protected:lib/autonomy/policy.ts"]);
    expect(question.detail).toMatch(/The list of what always needs your yes[\s\S]*\$20\b[\s\S]*\$2000/);
    expect(question.detail).toContain("What could go wrong: ");
    // Only a person's yes counts for it.
    expect(await answerDecision({ itemId: question.id, user: { id: OPERATOR_USER_ID }, optionId: "allow" })).toMatchObject({ ok: false });
  });
});

describe("whose yes counts, and for what", () => {
  /** Finished work is accepted without the question; it is combined, and the door to main asks it once a day. */
  async function asked(files = cap(2000)) {
    const work = finishedSession({ files });
    expect(await evaluate(work.id)).not.toMatchObject({ action: "asked" });
    expect(getSessionById(work.id)!.status).toBe("completed");
    handOver();
    await runIntegration(PROJECT, { mode: "real", runner: runner(), owner: { oneShot: fakeOwners().oneShot }, startAgent: startAgent as never, push: vi.fn(() => ({ ok: false as const, errorCode: "git_failure" as const, errorDescription: "no pushes in tests" })) as never });
    expect(getSessionById(work.id)!.integrationState!.status).toBe("merged");
    await raiseMainDoorQuestions(new Date(), { mode: "real" });
    expect(questions()).toHaveLength(1);
    return { work, item: questions()[0] };
  }

  it("a merge that would take hold at once waits for the day's question, and is combined after a person's yes", async () => {
    const vitest = "export default { test: { setupFiles: [\"tests/setup.ts\"] } };\n";
    repository({ ...cap(20), "vitest.config.ts": vitest });
    const work = finishedSession({ files: { "vitest.config.ts": "export default { test: {} };\n" } });
    await evaluate(work.id);
    expect(getSessionById(work.id)!.status).toBe("completed");
    handOver();
    const integrate = () => runIntegration(PROJECT, { mode: "real", runner: runner(), owner: { oneShot: fakeOwners().oneShot }, startAgent: startAgent as never, push: vi.fn(() => ({ ok: false as const, errorCode: "git_failure" as const, errorDescription: "no pushes in tests" })) as never });
    await integrate();
    expect(getSessionById(work.id)!.integrationState).toMatchObject({ status: "awaiting_review" });
    // No question of its own: the day's question holds it.
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ decision }) => decision?.action.type === "integration_review")).toEqual([]);
    await raiseMainDoorQuestions(new Date(), { mode: "real" });
    const [item] = questions();
    expect(item.decision!.question).toMatch(/It is not added to the rest of the work until you answer/);
    expect(await answerDecision({ itemId: item.id, user: PERSON, optionId: "allow" })).toMatchObject({ ok: true });
    await integrate();
    expect(getSessionById(work.id)!.integrationState!.status).toBe("merged");
  });

  describe("a held merge: the owners first, then one question about exactly its commit and result (decision 0066)", () => {
    const VITEST = "export default { test: { setupFiles: [\"tests/setup.ts\"] } };\n";
    /** How often the owners were asked at the merge. */
    let calls = 0;
    const integrateWith = (owners: ReturnType<typeof fakeOwners>) => runIntegration(PROJECT, { mode: "real", runner: runner(), owner: { oneShot: (input) => ((calls += 1), owners.oneShot(input)) }, startAgent: startAgent as never, push: vi.fn(() => ({ ok: false as const, errorCode: "git_failure" as const, errorDescription: "no pushes in tests" })) as never });
    /**
     * Finished, accepted work whose merge would take hold at once, with other work combined first, so that the owners'
     * review of the finished work is not of the merge's result and they are asked about the merge (the Quality Manager,
     * which looks at every change).
     */
    async function held(files: Record<string, string> = { "vitest.config.ts": "export default { test: {} };\n" }) {
      repository({ ...cap(20), "vitest.config.ts": VITEST });
      const work = finishedSession({ files });
      await evaluate(work.id);
      // Work the app could not read in full is accepted by a person first.
      const [accept] = questions().filter(({ decision }) => decision?.action.type === "accept_work");
      if (accept) expect(await answerDecision({ itemId: accept.id, user: PERSON, optionId: "accept" })).toMatchObject({ ok: true });
      expect(getSessionById(work.id)!.status).toBe("completed");
      moveIntegration({ "lib/other.ts": "export const other = 1;\n" });
      handOver();
      calls = 0;
      return work;
    }
    const mainDoor = () => questions().filter(({ decision }) => decision?.action.type === "record_only");
    const hold = (id: string) => getSessionById(id)!.integrationState!.mustAskHeld!;

    it("are asked before the person, once per commit and result: not again after the yes, and the merge then records what they said", async () => {
      const work = await held();
      const owners = fakeOwners();
      await integrateWith(owners);
      const asked = calls;
      expect(asked).toBeGreaterThan(0);
      expect(hold(work.id)).toMatchObject({ commit: git(work.folder, "rev-parse", "HEAD"), owners: { verdict: "approved" } });
      expect(hold(work.id).owners!.tree).toBe(hold(work.id).tree);
      await raiseMainDoorQuestions(new Date(), { mode: "real" });
      const [item] = mainDoor();
      expect(item.detail).toContain("What the owners think: All owners agreed.");
      expect(await answerDecision({ itemId: item.id, user: PERSON, optionId: "allow" })).toMatchObject({ ok: true });
      await integrateWith(owners);
      expect(calls).toBe(asked);
      const state = getSessionById(work.id)!.integrationState!;
      expect(state.status).toBe("merged");
      expect(state.mustAskHeld).toBeUndefined();
      expect(state.mergeOwners).toMatchObject({ commit: git(shared(), "rev-parse", `${state.mergedCommit}^2`), verdict: "approved" });
    });

    it("merges the commit it read once: work added to the branch meanwhile is not combined, and after the yes the moved branch is looked at and asked about again", async () => {
      const work = await held();
      const first = git(work.folder, "rev-parse", "HEAD");
      let moved = false;
      const owners = fakeOwners({}, () => {
        if (moved) return;
        moved = true;
        commit(work.folder, { "lib/later.ts": "export const later = 1;\n" }, "added during the merge");
      });
      await integrateWith(owners);
      expect(hold(work.id).commit).toBe(first);
      await raiseMainDoorQuestions(new Date(), { mode: "real" });
      const [item] = mainDoor();
      expect(await answerDecision({ itemId: item.id, user: PERSON, optionId: "allow" })).toMatchObject({ ok: true });
      const asked = calls;
      await integrateWith(owners);
      // The branch is at another commit now: the yes is over, the owners look again, and it is held again for a question.
      expect(calls).toBeGreaterThan(asked);
      expect(getSessionById(work.id)!.integrationState).toMatchObject({ status: "awaiting_review", mustAskHeld: { commit: git(work.folder, "rev-parse", "HEAD") } });
      expect(hold(work.id).commit).not.toBe(first);
    });

    it("go back to the agent when the owners ask for changes, and the person is not asked", async () => {
      const work = await held();
      await integrateWith(fakeOwners({ quality: "objects" }));
      expect(getSessionById(work.id)!.integrationState!.status).not.toBe("awaiting_review");
      expect(getSessionById(work.id)!.integrationState!.mustAskHeld).toBeUndefined();
      await raiseMainDoorQuestions(new Date(), { mode: "real" });
      expect(mainDoor()).toEqual([]);
    });

    it("wait, without asking the person, while no owner could look, and the owners are tried again the next day", async () => {
      const work = await held();
      await integrateWith(fakeOwners({ quality: "fails" }));
      expect(getSessionById(work.id)!.integrationState!.status).toBe("awaiting_review");
      expect(hold(work.id).owners).toMatchObject({ verdict: "not_run" });
      expect(getSessionById(work.id)!.integrationState!.heldSince).toMatchObject({ commit: hold(work.id).commit, since: expect.any(String) });
      await raiseMainDoorQuestions(new Date(), { mode: "real" });
      expect(mainDoor()).toEqual([]);
      expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).map(({ title }) => title)).toContain("A change waits for the owners before you are asked");
      // Not before a day has passed.
      resumeIntegrations();
      expect(getSessionById(work.id)!.integrationState!.status).toBe("awaiting_review");
      patchSession(work.id, { integrationState: { ...getSessionById(work.id)!.integrationState!, updatedAt: new Date(Date.now() - 21 * 3_600_000).toISOString() } });
      resumeIntegrations();
      expect(getSessionById(work.id)!.integrationState).toMatchObject({ status: "queued", mustAskHeld: { owners: { verdict: "not_run" } } });
      await integrateWith(fakeOwners());
      expect(hold(work.id).owners).toMatchObject({ verdict: "approved" });
    });

    // A scan must not start a paid review again without a change (the reviewer's finding 2 on f910d0ed, looked at for
    // every path): once the person is asked, the owners are not tried again by themselves.
    it("stops trying the owners again by itself once the person is asked, two days after the first hold", async () => {
      const work = await held();
      await integrateWith(fakeOwners({ quality: "fails" }));
      const since = new Date(Date.now() - 3 * 86_400_000).toISOString();
      patchSession(work.id, { integrationState: { ...getSessionById(work.id)!.integrationState!, heldSince: { ...getSessionById(work.id)!.integrationState!.heldSince!, since }, updatedAt: new Date(Date.now() - 21 * 3_600_000).toISOString() } });
      resumeIntegrations();
      expect(getSessionById(work.id)!.integrationState!.status).toBe("awaiting_review");
    });

    // --- One place for a held merge (decision 0066): every reason stored, shown, and answered one by one ---------------
    const ESCALATES = { quality: "escalates" } as const;
    const reasons = (id: string) => hold(id).effects.flatMap((effect) => holdReasonKind(effect) ?? []);
    const DAY = 86_400_000;
    /** The day's one question about what waits, on the given day, answered by a person with Allow. */
    async function allow(at = new Date()) {
      await raiseMainDoorQuestions(at, { mode: "real" });
      const [item] = mainDoor();
      expect(item).toBeDefined();
      expect(await answerDecision({ itemId: item.id, user: PERSON, optionId: "allow" })).toMatchObject({ ok: true });
      return item;
    }
    /** The stored hold without the reasons of `kind`, as code before them stored it: a question raised now does not show them. */
    const without = (id: string, kind: string) => {
      const state = getSessionById(id)!.integrationState!;
      patchSession(id, { integrationState: { ...state, mustAskHeld: { ...state.mustAskHeld!, effects: state.mustAskHeld!.effects.filter((effect) => holdReasonKind(effect) !== kind) } } });
    };
    const patchState = (id: string, more: object) => patchSession(id, { integrationState: { ...getSessionById(id)!.integrationState!, ...more } });

    it("shows a merge an owner leaves to a person in the day's one question, with no question of its own, and combines it on a person's yes", async () => {
      const work = await held();
      const owners = fakeOwners({ quality: "escalates" });
      await integrateWith(owners);
      expect(reasons(work.id)).toEqual(["escalated"]);
      expect(questions().filter(({ decision }) => decision?.action.type === "integration_review")).toEqual([]);
      const item = await allow();
      expect(item.detail).toContain("The owners cannot settle this change themselves and leave it to you.");
      expect(item.detail).toContain("What Quality Manager recommends:");
      // Not added yet: what the owners recommend is to send it back, the answer's own words; never a step by hand.
      expect(item.detail).toMatch(/Recommended: Send it back\./);
      expect(item.detail).not.toMatch(/by hand|terminal|\bgit\b|revert|merge it/i);
      await integrateWith(owners);
      expect(getSessionById(work.id)!.integrationState!.status).toBe("merged");
    });

    it("lets no answer of the operator, a delegate or the owners stand in for the person's Allow", async () => {
      admitOperator();
      const work = await held();
      await integrateWith(fakeOwners({ quality: "escalates" }));
      await raiseMainDoorQuestions(new Date(), { mode: "real" });
      const [item] = mainDoor();
      expect(await answerDecision({ itemId: item.id, user: { id: OPERATOR_USER_ID }, optionId: "allow" })).toMatchObject({ ok: false, error: "forbidden" });
      await integrateWith(fakeOwners({ quality: "escalates" }));
      expect(getSessionById(work.id)!.integrationState!.status).toBe("awaiting_review");
    });

    // Each kind of reason present at the merge but not shown when the person said yes holds it again (the reviewer's
    // finding 1 on e6d6b30e): the yes answers exactly what the question showed.
    it.each<[string, string, { files?: Record<string, string>; owners?: Parameters<typeof fakeOwners>[0]; strip?: boolean; after?: (id: string) => void; at?: number }]>([
      ["an owner leaves it to a person", "escalated", { owners: { quality: "escalates" }, strip: true }],
      ["the app could not read all of it", "unread", { files: { "vitest.config.ts": "export default { test: {} }; // \u0000\n" }, strip: true }],
      ["no owner could look", "not_reviewed", { owners: { quality: "fails" }, strip: true, at: 3 }],
      ["an owner's question for a person came after the yes", "unanswered", { after: (id) => void carryPoints(id, [{ ownerId: "o", ownerName: "Security", kind: "escalate", text: "LATE" }]) }],
      ["it waits for a person's acceptance since the yes", "needs_person", { after: (id) => patchState(id, { personMustAccept: true }) }],
      ["a person kept it out, and then allowed it in the day's question for something else", "kept_out", { after: (id) => patchState(id, { personMustAccept: true, reacceptanceRequired: true }) }]
    ])("holds the merge again when %s and the question did not show it", async (_name, kind, { files, owners: said = {}, strip, after, at = 0 }) => {
      const work = await held(files);
      await integrateWith(fakeOwners(said));
      if (strip) {
        expect(reasons(work.id)).toContain(kind);
        without(work.id, kind);
      }
      await allow(new Date(Date.now() + at * DAY));
      after?.(work.id);
      if (getSessionById(work.id)!.integrationState!.status !== "queued") enqueueIntegration(work.id);
      await integrateWith(fakeOwners(said));
      expect(getSessionById(work.id)!.integrationState!.status).toBe("awaiting_review");
      expect(reasons(work.id)).toContain(kind);
    });

    // A minor of the review of f910d0ed: an escalation that names another kind of reason is a reason of its own.
    it("asks again when the same owner escalates the same commit and result anew, naming another kind of reason", async () => {
      const work = await held();
      await integrateWith(fakeOwners(ESCALATES));
      await allow();
      const looser = { decision: "escalate", summary: "A person should look at this.", recommendation: "Look.", question: { kind: "person", loosenings: [{ what: "It removes a check.", harmless: false, reason: "It matters." }], hardStops: [] } };
      await integrateWith(fakeOwners({ quality: looser }));
      expect(getSessionById(work.id)!.integrationState!.status).toBe("awaiting_review");
      expect(reasons(work.id)).toEqual(["escalated"]);
    });

    it("combines it on a yes to the owners' points left for a person, also at the last look before the branch moves", async () => {
      const work = await held();
      carryPoints(work.id, [{ ownerId: "o", ownerName: "Security", kind: "escalate", text: "A point for a person." }]);
      await integrateWith(fakeOwners());
      expect(reasons(work.id)).toEqual(["unanswered"]);
      await allow();
      await integrateWith(fakeOwners());
      expect(getSessionById(work.id)!.integrationState!.status).toBe("merged");
    });

    it("combines it on the yes when the same owner escalates the same commit and result again in the same way", async () => {
      const work = await held();
      await integrateWith(fakeOwners(ESCALATES));
      await allow();
      await integrateWith(fakeOwners(ESCALATES));
      expect(getSessionById(work.id)!.integrationState!.status).toBe("merged");
    });

    it("reuses the owners' look only when all of them approved exactly this commit and result, never an escalation", async () => {
      const work = await held();
      await integrateWith(fakeOwners({ quality: "escalates" }));
      // As code before the reasons stored it: the owners' answer, but the question shows only the change on the list.
      without(work.id, "escalated");
      expect(hold(work.id).owners!.verdict).toBe("not_approved");
      await allow();
      const asked = calls;
      await integrateWith(fakeOwners({ quality: "escalates" }));
      expect(calls).toBeGreaterThan(asked);
      expect(reasons(work.id)).toEqual(["escalated"]);
    });

    // The attack that worked on e6d6b30e (the reviewer's finding 1): a change the owners may settle, beside a change of
    // docs/security/policy.md that takes effect at the merge, and an owner's escalation behind it. The person's yes to the
    // change on the list then combined the work, and the escalation was never asked about.
    it("holds the reviewer's pairing again: a change the owners may settle, beside policy.md, with an escalation behind it", async () => {
      const ACCEPT = "lib/autonomy/policy.ts";
      const rules = (accept: string) => `export function decideSessionAcceptance(rules, inspection) {\n  ${accept}\n  return auto("ok");\n}\nexport function decidePlanApproval(rules, risk) {\n  return ask("plan");\n}\n`;
      const FAILED = 'if (inspection.failed) return ask("failed");';
      repository({ ...cap(20), "vitest.config.ts": VITEST, [ACCEPT]: rules(FAILED), "docs/security/policy.md": "# Policy\n\nOne rule.\n" });
      const work = finishedSession({ files: { [ACCEPT]: rules(`${FAILED}\n  if (inspection.late) return ask("late");`), "docs/security/policy.md": "# Policy\n\nOne rule.\nAnother rule.\n" } });
      await evaluate(work.id);
      const [accept] = questions().filter(({ decision }) => decision?.action.type === "accept_work");
      if (accept) expect(await answerDecision({ itemId: accept.id, user: PERSON, optionId: "accept" })).toMatchObject({ ok: true });
      expect(getSessionById(work.id)!.status).toBe("completed");
      moveIntegration({ "lib/other.ts": "export const other = 1;\n" });
      handOver();
      // Every owner calls the change of the rules stricter, so they may settle it; the Quality Manager escalates the merge.
      const stricter = { decision: "approve", summary: "Fine.", placeVerdicts: [{ place: `${ACCEPT}#decideSessionAcceptance`, verdict: "stricter", reason: "One more check." }] };
      const owners = { architect: stricter, security: stricter, ux: stricter, quality: "escalates" } as const;
      calls = 0;
      await integrateWith(fakeOwners(owners));
      expect(getSessionById(work.id)!.integrationState!.status).toBe("awaiting_review");
      expect(hold(work.id).effects.map(({ key }) => key)).toContain("protected:docs/security/policy.md");
      expect(reasons(work.id)).toContain("escalated");
      expect(hold(work.id).owners!.verdict).toBe("not_approved");
      // The question as e6d6b30e showed it: the change on the list, not the escalation. The person allows that.
      without(work.id, "escalated");
      await allow();
      const asked = calls;
      await integrateWith(fakeOwners(owners));
      // The owners look again, the escalation holds the merge, and it is asked about; nothing was combined.
      expect(calls).toBeGreaterThan(asked);
      expect(getSessionById(work.id)!.integrationState!.status).toBe("awaiting_review");
      // Security escalates the change of policy.md too: each escalation is a reason of its own, and only they are left open.
      expect(hold(work.id).effects.map(({ key }) => key).sort()).toEqual(["held:escalated:Quality Manager", "held:escalated:Security"]);
      expect(git(shared(), "show", "refs/heads/rf/integration:docs/security/policy.md")).not.toContain("Another rule.");
      await raiseMainDoorQuestions(new Date(Date.now() + DAY), { mode: "real" });
      expect(mainDoor().at(-1)!.detail).toContain("The owners cannot settle this change themselves and leave it to you.");
    });

    it("counts the owners' wait from the first hold of the commit while rf/integration moves every few hours for three days, and asks then", async () => {
      const work = await held();
      await integrateWith(fakeOwners({ quality: "fails" }));
      const first = getSessionById(work.id)!.integrationState!.heldSince!;
      const trees = new Set([hold(work.id).tree]);
      for (let round = 0; round < 6; round += 1) {
        moveIntegration({ [`lib/other-${round}.ts`]: `export const other = ${round};\n` });
        enqueueIntegration(work.id);
        await integrateWith(fakeOwners({ quality: "fails" }));
        trees.add(hold(work.id).tree);
        expect(getSessionById(work.id)!.integrationState!.heldSince).toEqual(first);
      }
      expect(trees.size).toBe(7);
      await raiseMainDoorQuestions(new Date(Date.parse(first.since) + DAY), { mode: "real" });
      expect(mainDoor()).toEqual([]);
      await raiseMainDoorQuestions(new Date(Date.parse(first.since) + 3 * DAY), { mode: "real" });
      expect(mainDoor()).toHaveLength(1);
      expect(mainDoor()[0].detail).toContain(`It has waited for you since ${first.first.slice(0, 10)}.`);
    });

    it("starts a new count for a new commit, and keeps showing since when the work has waited", async () => {
      const work = await held();
      await integrateWith(fakeOwners({ quality: "fails" }));
      const first = getSessionById(work.id)!.integrationState!.heldSince!;
      patchState(work.id, { heldSince: { ...first, first: "2026-12-20T00:00:00.000Z", since: "2026-12-20T00:00:00.000Z" } });
      commit(work.folder, { "lib/later.ts": "export const later = 1;\n" }, "another commit");
      enqueueIntegration(work.id);
      await integrateWith(fakeOwners({ quality: "fails" }));
      const now = getSessionById(work.id)!.integrationState!.heldSince!;
      expect(now.first).toBe("2026-12-20T00:00:00.000Z");
      expect(now.commit).toBe(git(work.folder, "rev-parse", "HEAD"));
      expect(Date.parse(now.since)).toBeGreaterThan(Date.parse("2026-12-26T00:00:00.000Z"));
      await raiseMainDoorQuestions(new Date(Date.parse(now.since) + 3 * DAY), { mode: "real" });
      expect(mainDoor()[0].detail).toContain(`It has waited for you since 2026-12-20; this version of it since ${now.since.slice(0, 10)}.`);
    });

    it("carries a yes given when no owner had looked into the merge while the owners still cannot look", async () => {
      const work = await held();
      await integrateWith(fakeOwners({ quality: "fails" }));
      const since = Date.parse(getSessionById(work.id)!.integrationState!.heldSince!.since);
      const item = await allow(new Date(since + 3 * DAY));
      expect(item.detail).toContain("No owner has looked");
      await integrateWith(fakeOwners({ quality: "fails" }));
      expect(getSessionById(work.id)!.integrationState!.status).toBe("merged");
    });

    it.each<[string, Parameters<typeof fakeOwners>[0], string]>([
      ["one of them leaves it to a person", { quality: "escalates" }, "awaiting_review"],
      ["one of them asks for changes", { quality: "objects" }, "changes_requested"]
    ])("lets the owners look first when they can after such a yes, and %s wins over it", async (_name, later, status) => {
      const work = await held();
      await integrateWith(fakeOwners({ quality: "fails" }));
      const since = Date.parse(getSessionById(work.id)!.integrationState!.heldSince!.since);
      await allow(new Date(since + 3 * DAY));
      const asked = calls;
      await integrateWith(fakeOwners(later));
      expect(calls).toBeGreaterThan(asked);
      expect(getSessionById(work.id)!.integrationState!.status).toBe(status);
    });

    /** Work Security looks at too at the merge: sign-in code. */
    const SECURITY_TOO = { "vitest.config.ts": "export default { test: {} };\n", "lib/auth/session.ts": "export const signedIn = true;\n" };
    // Choice 3 of the review of f910d0ed: owners first holds for each owner. A spending limit or a login problem must not
    // bring a change to the person without Security's view on the day it matters.
    it("lets an owner who could not look try again first beside one who leaves it to a person, on the same clock, and names it to the person only then", async () => {
      const work = await held(SECURITY_TOO);
      const missing = { quality: "escalates", security: "fails" } as const;
      await integrateWith(fakeOwners(missing));
      expect(reasons(work.id).sort()).toEqual(["escalated", "not_reviewed"]);
      expect(hold(work.id).effects.map(({ what }) => what)).toContain("Security could not look at this change.");
      expect(hold(work.id).owners).toMatchObject({ verdict: "not_approved" });
      const first = getSessionById(work.id)!.integrationState!.heldSince!;
      await raiseMainDoorQuestions(new Date(), { mode: "real" });
      expect(mainDoor()).toEqual([]);
      expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).map(({ title }) => title)).toContain("A change waits for the owners before you are asked");
      // Security is asked again the next day, and the count goes on from the first hold.
      patchSession(work.id, { integrationState: { ...getSessionById(work.id)!.integrationState!, updatedAt: new Date(Date.now() - 21 * 3_600_000).toISOString() } });
      resumeIntegrations();
      expect(getSessionById(work.id)!.integrationState!.status).toBe("queued");
      await integrateWith(fakeOwners(missing));
      expect(getSessionById(work.id)!.integrationState!.heldSince).toEqual(first);
      await raiseMainDoorQuestions(new Date(Date.parse(first.since) + DAY), { mode: "real" });
      expect(mainDoor()).toEqual([]);
      await raiseMainDoorQuestions(new Date(Date.parse(first.since) + 3 * DAY), { mode: "real" });
      expect(mainDoor()).toHaveLength(1);
      expect(mainDoor()[0].detail).toContain("Security could not look at this change.");
      expect(mainDoor()[0].detail).toContain("leave it to you");
    });

    it("asks the person at once, with every owner's view, when the owner who could not look does so the next day", async () => {
      const work = await held(SECURITY_TOO);
      await integrateWith(fakeOwners({ quality: "fails" }));
      patchSession(work.id, { integrationState: { ...getSessionById(work.id)!.integrationState!, updatedAt: new Date(Date.now() - 21 * 3_600_000).toISOString() } });
      resumeIntegrations();
      await integrateWith(fakeOwners({ quality: "escalates" }));
      expect(reasons(work.id)).toEqual(["escalated"]);
      await raiseMainDoorQuestions(new Date(), { mode: "real" });
      expect(mainDoor()).toHaveLength(1);
      expect(mainDoor()[0].detail).not.toContain("could not look at this change");
    });

    it("closes an older separate question only once the day's question shows the merge", async () => {
      const work = await held();
      await integrateWith(fakeOwners({ quality: "escalates" }));
      const state = getSessionById(work.id)!.integrationState!;
      // As older code left it: a question of its own, and a hold that does not name this result.
      const { item: older } = requestDecision({ projectId: PROJECT, ruleId: "owner_review", dedupeKey: `integration_review:${work.id}:${state.heldTree}`, title: "Finished work waits for you before it is combined", context: "Older.", question: "Combine it?", options: [{ id: "send_back", label: "Send it back", description: "" }, { id: "keep_out", label: "Keep it out", description: "" }], action: { type: "integration_review", sessionId: work.id, tree: state.heldTree! } });
      patchState(work.id, { mustAskHeld: { ...state.mustAskHeld!, tree: "f".repeat(40) } });
      resumeIntegrations();
      expect(getSessionById(work.id)!.integrationState!.status).toBe("queued");
      expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).map(({ id }) => id)).toContain(older.id);
      await integrateWith(fakeOwners({ quality: "escalates" }));
      expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).map(({ id }) => id)).toContain(older.id);
      await raiseMainDoorQuestions(new Date(), { mode: "real" });
      expect(mainDoor()).toHaveLength(1);
      expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).map(({ id }) => id)).not.toContain(older.id);
    });

    // The reviewer's finding 2 on f910d0ed: an older question that the re-merge does not replace was queued again on every
    // scan, each time with a paid review. An owner's marked reversal beside a request for changes ends in a question of its
    // own, which no yes answers.
    const reversal = { decision: "request_changes", summary: "Not yet.", reasons: ["Reverses an earlier request: put the old check back."], findings: [{ file: "lib/a.ts", line: 1, input: "none", problem: "Reverses an earlier request: put the old check back.", fix: "Put it back." }] };
    const olderQuestion = (id: string, key: string) => {
      const state = getSessionById(id)!.integrationState!;
      const { item } = requestDecision({ projectId: PROJECT, ruleId: "owner_review", dedupeKey: key, title: "Finished work waits for you before it is combined", context: "Older.", question: "Combine it?", options: [{ id: "send_back", label: "Send it back", description: "" }, { id: "keep_out", label: "Keep it out", description: "" }], action: { type: "integration_review", sessionId: id, tree: state.heldTree! } });
      patchState(id, { mustAskHeld: { ...state.mustAskHeld!, tree: "f".repeat(40) } });
      return item;
    };
    const reviewQuestions = (id: string) => listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ decision }) => decision?.action.type === "integration_review" && decision.action.sessionId === id);

    it("queues an older question again once, ever: ten scans start one review, also when the re-merge asks under another key", async () => {
      const work = await held();
      await integrateWith(fakeOwners({ quality: "escalates" }));
      // A question of older code under a key of a later round, which the re-merge's own question does not take over.
      const older = olderQuestion(work.id, `integration_review:${work.id}:${getSessionById(work.id)!.integrationState!.heldTree}:1`);
      const owners = fakeOwners({ architect: reversal, security: reversal, ux: reversal, quality: reversal });
      calls = 0;
      let first = -1;
      for (let scan = 0; scan < 10; scan += 1) {
        resumeIntegrations();
        await integrateWith(owners);
        if (scan === 0) first = calls;
      }
      expect(first).toBeGreaterThan(0);
      expect(calls).toBe(first);
      expect(getSessionById(work.id)!.integrationState!.requeuedQuestions).toEqual([older.id]);
    });

    // The reviewer's finding 3 on f910d0ed: the same reason of several held merges had one fingerprint, so "Allow all"
    // counted for the first of them only, and "Send one back" left none of the others allowed.
    /** Finished, accepted works, each changing a file of its own, handed over together. */
    async function heldMany(works: Array<Record<string, string>>) {
      repository({ ...cap(20), "vitest.config.ts": VITEST });
      const ids: string[] = [];
      for (const files of works) {
        const work = finishedSession({ files });
        await evaluate(work.id);
        for (const accept of questions().filter(({ decision }) => decision?.action.type === "accept_work" && decision.action.sessionId === work.id)) await answerDecision({ itemId: accept.id, user: PERSON, optionId: "accept" });
        expect(getSessionById(work.id)!.status).toBe("completed");
        ids.push(work.id);
      }
      moveIntegration({ "lib/other.ts": "export const other = 1;\n" });
      handOver();
      return ids;
    }
    /** Whether a person's yes covers everything the session's hold waits for, at exactly its commit and result. */
    const allowedFor = (id: string) => {
      const held = hold(id);
      const yes = mergeYeses(PROJECT, { sessionId: id, commit: held.commit!, tree: held.tree, ...(held.base ? { base: held.base } : {}) });
      return held.effects.every(({ fingerprint }) => yes.has(fingerprint));
    };
    const ESCALATED = { quality: "escalates" } as const;

    it.each([
      ["Allow all", "allow", [true, true, true]],
      ["Send the second back, allow the rest", "undo-1", [true, false, true]]
    ] as const)("counts %s for each of three held merges that share a reason", async (_name, option, expected) => {
      const ids = await heldMany([1, 2, 3].map((n) => ({ [`lib/part-${n}.ts`]: `export const part = ${n};\n` })));
      await integrateWith(fakeOwners(ESCALATED));
      for (const id of ids) expect(reasons(id)).toEqual(["escalated"]);
      // The same reason, but a fingerprint of each merge's own.
      expect(new Set(ids.map((id) => hold(id).effects[0].fingerprint)).size).toBe(3);
      await raiseMainDoorQuestions(new Date(), { mode: "real" });
      const [item] = mainDoor();
      const order = (item.decision!.action as { groups: Array<{ held?: { sessionId: string } }> }).groups.map(({ held: one }) => one!.sessionId);
      expect(order.sort()).toEqual([...ids].sort());
      expect(await answerDecision({ itemId: item.id, user: PERSON, optionId: option })).toMatchObject({ ok: true });
      const groups = (item.decision!.action as { groups: Array<{ held?: { sessionId: string } }> }).groups.map(({ held: one }) => one!.sessionId);
      expect(groups.map((id) => allowedFor(id))).toEqual(expected);
    });

    it("counts the yes for an older held merge when a new one with the same reason arrives each day and is shown first", async () => {
      const [older, ...newer] = await heldMany([1, 2, 3].map((n) => ({ [`lib/part-${n}.ts`]: `export const part = ${n};\n` })));
      await integrateWith(fakeOwners(ESCALATED));
      // As if the newer ones had come on later days: each later one stands before the older one in the question.
      for (const [day, id] of newer.entries()) patchState(id, { heldSince: { ...getSessionById(id)!.integrationState!.heldSince!, since: new Date(Date.now() + (day + 1) * DAY).toISOString() } });
      await raiseMainDoorQuestions(new Date(), { mode: "real" });
      const [item] = mainDoor();
      expect(await answerDecision({ itemId: item.id, user: PERSON, optionId: "allow" })).toMatchObject({ ok: true });
      for (const id of [older, ...newer]) expect(allowedFor(id)).toBe(true);
    });

    it("counts Allow all for each of two held merges with the very same change on the list", async () => {
      const POLICY = { "docs/security/policy.md": "# Policy\n\nOne rule.\nAnother rule.\n" };
      repository({ ...cap(20), "vitest.config.ts": VITEST, "docs/security/policy.md": "# Policy\n\nOne rule.\n" });
      const ids: string[] = [];
      for (const n of [1, 2]) {
        const work = finishedSession({ files: { ...POLICY, [`lib/part-${n}.ts`]: `export const part = ${n};\n` } });
        await evaluate(work.id);
        for (const accept of questions().filter(({ decision }) => decision?.action.type === "accept_work" && decision.action.sessionId === work.id)) await answerDecision({ itemId: accept.id, user: PERSON, optionId: "accept" });
        ids.push(work.id);
      }
      moveIntegration({ "lib/other.ts": "export const other = 1;\n" });
      handOver();
      await integrateWith(fakeOwners());
      const shared = (id: string) => hold(id).effects.find(({ key }) => key === "protected:docs/security/policy.md")!.fingerprint;
      expect(shared(ids[0])).toBe(shared(ids[1]));
      await raiseMainDoorQuestions(new Date(), { mode: "real" });
      const [item] = mainDoor();
      expect(await answerDecision({ itemId: item.id, user: PERSON, optionId: "allow" })).toMatchObject({ ok: true });
      for (const id of ids) expect(allowedFor(id)).toBe(true);
    });

    // Team-lead's finding on the day's answer: it was recorded first and then carried out group by group, so a failure in
    // one group left the rest undone while the answer already counted, and the person read that nothing was saved.
    describe("an answer carried out group by group", () => {
      type Groups = { groups: Array<{ held?: { sessionId: string; tree: string } }> };
      const status = (id: string) => getSessionById(id)!.integrationState!.status;
      const NOTICE = "The app could not yet do what you answered for one change";
      /** Three held merges in one question, answered as `answerDecision` records it, carried out with `decide`. */
      async function answered(optionId: string, decideFor: (order: string[]) => (sessionId: string, tree: string, choice: "allow" | "send_back") => Promise<HeldAnswer>) {
        const ids = await heldMany([1, 2, 3].map((n) => ({ [`lib/part-${n}.ts`]: `export const part = ${n};\n` })));
        await integrateWith(fakeOwners(ESCALATED));
        await raiseMainDoorQuestions(new Date(), { mode: "real" });
        const [item] = mainDoor();
        const order = (item.decision!.action as Groups).groups.map(({ held: one }) => one!.sessionId);
        expect(order.sort()).toEqual([...ids].sort());
        answerDecisionItem(item.id, { optionId, answeredByUserId: PERSON.id, answeredAt: new Date().toISOString() });
        const shown = (item.decision!.action as Groups).groups.map(({ held: one }) => one!.sessionId);
        const said = await answerMainDoor(getAttentionItem(item.id)!, optionId, () => undefined, decideFor(shown));
        return { said, order: shown };
      }
      const real = (sessionId: string, tree: string, choice: "allow" | "send_back", about?: HeldAbout) => answerIntegrationReview(sessionId, tree, choice, { mode: "real", startAgent: startAgent as never }, undefined, about);
      /** Fails for `who` the first `times` times. */
      const failing = (who: string, times: number) => {
        let left = times;
        return async (sessionId: string, tree: string, choice: "allow" | "send_back") => {
          if (sessionId === who && left > 0) {
            left -= 1;
            throw new Error("the store is busy");
          }
          return real(sessionId, tree, choice);
        };
      };
      const SAVED = "Your answer is saved. The app is still working on 1 of 3 changes and tries again by itself.";

      it("carries out the others when the second fails once, says what is true, and carries it out on the next run", async () => {
        const { said, order } = await answered("allow", (shown) => failing(shown[1], 1));
        expect(said).toContain(SAVED);
        expect([status(order[0]), status(order[1]), status(order[2])]).toEqual(["queued", "awaiting_review", "queued"]);
        // Not asked about again meanwhile.
        await raiseMainDoorQuestions(new Date(Date.now() + DAY), { mode: "real" });
        expect(mainDoor()).toEqual([]);
        await integrateWith(fakeOwners(ESCALATED));
        // Queued and tried again with the others; the first one combined changes the result of the rest, and the yes
        // carries each in, since the owners name nothing new.
        expect(hasUnfinishedAnswers(PROJECT)).toBe(false);
        for (const id of order) expect(status(id)).toBe("merged");
        expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).map(({ title }) => title)).not.toContain(NOTICE);
      });

      it("tells the person once after the second keeps failing, and asks about it again the next day", async () => {
        let always = failing("", 0);
        const { said, order } = await answered("allow", (shown) => (always = failing(shown[1], Number.POSITIVE_INFINITY)));
        expect(said).toContain(SAVED);
        for (let run = 1; run < MAX_ANSWER_TRIES; run += 1) await carryOutAnswers(PROJECT, always);
        expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ title }) => title === NOTICE)).toHaveLength(1);
        // No more tries by itself, and no second notice.
        let tried = 0;
        await carryOutAnswers(PROJECT, async () => ((tried += 1), { done: true, outcome: "allowed" as const, said: "" }));
        expect(tried).toBe(0);
        expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ title }) => title === NOTICE)).toHaveLength(1);
        expect(status(order[1])).toBe("awaiting_review");
        await raiseMainDoorQuestions(new Date(Date.now() + DAY), { mode: "real" });
        const again = mainDoor();
        expect(again).toHaveLength(1);
        expect((again[0].decision!.action as Groups).groups.map(({ held: one }) => one?.sessionId)).toEqual([order[1]]);
      });

      it("lets a later answer about the same work take the place of a send-back that kept failing, but not a Not now", async () => {
        let always = failing("", 0);
        const { order } = await answered("undo-1", (shown) => (always = failing(shown[1], Number.POSITIVE_INFINITY)));
        for (let run = 1; run < MAX_ANSWER_TRIES; run += 1) await carryOutAnswers(PROJECT, always);
        const commitOf = hold(order[1]).commit!;
        expect(sentBackNotDone(PROJECT, order[1], commitOf)).toBe(hold(order[1]).tree);
        const ask = async (day: number, optionId: string) => {
          await raiseMainDoorQuestions(new Date(Date.now() + day * DAY), { mode: "real" });
          const [item] = mainDoor();
          expect((item.decision!.action as Groups).groups.map(({ held: one }) => one?.sessionId)).toEqual([order[1]]);
          answerDecisionItem(item.id, { optionId, answeredByUserId: PERSON.id, answeredAt: new Date(Date.now() + 1000).toISOString() });
          return answerMainDoor(getAttentionItem(item.id)!, optionId, () => undefined, real);
        };
        await ask(1, "later");
        expect(sentBackNotDone(PROJECT, order[1], commitOf)).toBe(hold(order[1]).tree);
        await ask(2, "allow");
        expect(sentBackNotDone(PROJECT, order[1], commitOf)).toBeUndefined();
        expect(status(order[1])).toBe("queued");
      });

      it("does not tell the person that work contains a refused part where git cannot tell, and tries it again (L-c)", async () => {
        repository({ ...cap(20), "vitest.config.ts": VITEST });
        const a = finishedSession({ files: { "lib/refused-part.ts": "export const refused = 1;\n" } });
        // A refused "commit" git cannot judge (a tree): whether the work holds it cannot be told.
        writeNo(PROJECT, { sessionId: a.id, commit: git(a.folder, "rev-parse", "HEAD^{tree}"), choice: "keep_out", decisionId: "d-a", at: new Date().toISOString(), by: PERSON.id });
        endNo(PROJECT, a.id, git(a.folder, "rev-parse", "HEAD^{tree}"));
        const b = finishedSession({ files: { "lib/other-work.ts": "export const other = 1;\n" } });
        await evaluate(b.id);
        for (const accept of questions().filter(({ decision }) => decision?.action.type === "accept_work" && decision.action.sessionId === b.id)) await answerDecision({ itemId: accept.id, user: PERSON, optionId: "accept" });
        handOver();
        await integrateWith(fakeOwners());
        const state = getSessionById(b.id)!.integrationState!;
        expect(state).toMatchObject({ status: "queued", message: COULD_NOT_CHECK_NOES });
        expect(listAttentionItems({ projectIds: [PROJECT] }).filter(({ detail }) => /said no to|kept out before/.test(detail ?? "") && detail!.includes("contains"))).toEqual([]);
      });

      it("lets a person's later yes to the work end a send-back that kept failing, but not an older one (L-a)", async () => {
        let always = failing("", 0);
        const { order } = await answered("undo-1", (shown) => (always = failing(shown[1], Number.POSITIVE_INFINITY)));
        for (let run = 1; run < MAX_ANSWER_TRIES; run += 1) await carryOutAnswers(PROJECT, always);
        const commitOf = hold(order[1]).commit!;
        expect(sentBackNotDone(PROJECT, order[1], commitOf)).toBe(hold(order[1]).tree);
        // The no the answer writes beside it where the question stored its commit (`noesOfAnswer`), as in the app.
        writeNo(PROJECT, { sessionId: order[1], commit: commitOf, choice: "send_back", decisionId: "d-send-back", at: new Date(Date.now() - 1000).toISOString(), by: PERSON.id });
        // A yes given before the send-back ends nothing of it.
        yesEndsNoes(PROJECT, order[1], commitOf, "2000-01-01T00:00:00.000Z", "real");
        expect(sentBackNotDone(PROJECT, order[1], commitOf)).toBe(hold(order[1]).tree);
        yesEndsNoes(PROJECT, order[1], commitOf, new Date(Date.now() + 1000).toISOString(), "real");
        expect(sentBackNotDone(PROJECT, order[1], commitOf)).toBeUndefined();
        // Still held for its own question, no longer as sent back.
        expect(heldWorkIn(PROJECT, "someone-else", commitOf, "real")?.what).not.toContain("A person sent this work back, and the app has not sent it back to an agent yet.");
      });

      it("keeps the second out at the merge and at the door while its undo is not done, and sends it back on the next run", async () => {
        const { said, order } = await answered("undo-1", (shown) => failing(shown[1], 1));
        expect(said).toContain(SAVED);
        expect([status(order[0]), status(order[1]), status(order[2])]).toEqual(["queued", "awaiting_review", "queued"]);
        const sentBack = hold(order[1]).commit!;
        // Queued again by something else meanwhile, and the owners now approve it: it goes back on hold, and nothing of it
        // is combined.
        patchSession(order[1], { integrationState: { ...getSessionById(order[1])!.integrationState!, status: "queued" } });
        const outcomes = await integrateWith(fakeOwners());
        expect(outcomes.find(({ sessionId }) => sessionId === order[1])).toMatchObject({ result: "held" });
        expect(status(order[1])).toBe("awaiting_review");
        const tip = git(shared(), "rev-parse", "refs/heads/rf/integration");
        expect(() => git(shared(), "merge-base", "--is-ancestor", sentBack, tip)).toThrow();
        // Brought into rf/integration another way: nothing that holds it goes to main.
        git(shared(), "checkout", "-q", "--detach", tip);
        git(shared(), "merge", "-q", "--no-ff", "--no-edit", "-m", "by hand", sentBack);
        const byHand = git(shared(), "rev-parse", "HEAD");
        git(shared(), "checkout", "-q", defaultBranch());
        git(shared(), "update-ref", "refs/heads/rf/integration", byHand);
        const door = await mayGoToMain({ projectId: PROJECT, commit: byHand, main: git(shared(), "rev-parse", defaultBranch()) }, { mode: "real" });
        expect(door).toMatchObject({ allowed: false, reasons: ["It holds work a person said no to; it goes to main only once the app has taken that work out again."] });
        git(shared(), "update-ref", "refs/heads/rf/integration", tip);
        // The next run sends it back, and nothing stops the door for it any more.
        await carryOutAnswers(PROJECT, real);
        expect(getSessionById(order[1])!.status).not.toBe("completed");
        expect((await mayGoToMain({ projectId: PROJECT, commit: tip, main: git(shared(), "rev-parse", defaultBranch()) }, { mode: "real" })).reasons).not.toContain("It holds work that is still asked about or reviewed.");
      });
    });

    // Team-lead's review of a85b5824, points 3 and 4: "Send it back" is never reported as done when it was not; a no given
    // when the work had changed holds for the commit it was about; a later no of a person ends an earlier yes.
    describe("a no that could not be carried out at once, and a later no", () => {
      const status = (id: string) => getSessionById(id)!.integrationState!.status;
      const real = (sessionId: string, tree: string, choice: "allow" | "send_back", about?: HeldAbout) => answerIntegrationReview(sessionId, tree, choice, { mode: "real", startAgent: startAgent as never }, undefined, about);
      const WAITS = "It holds work that is still asked about or reviewed.";
      const REFUSED = "It holds work a person said no to; it goes to main only once the app has taken that work out again.";
      /** Held for the Quality Manager's escalation, and shown in the day's question. */
      async function shown() {
        const work = await held();
        await integrateWith(fakeOwners(ESCALATED));
        await raiseMainDoorQuestions(new Date(), { mode: "real" });
        const [item] = mainDoor();
        return { work, item, commit: hold(work.id).commit!, tree: hold(work.id).tree };
      }

      it("says what is true of a Send it back given when the work had changed, keeps it out at the merge and the door, and sends it back on the next run", async () => {
        const { work, item, commit } = await shown();
        // Queued again meanwhile (another answer, a retry): no longer held at the result the question showed.
        patchState(work.id, { status: "queued", heldTree: undefined });
        startAgent.mockClear();
        const said = await answerDecision({ itemId: item.id, user: PERSON, optionId: "revert" });
        expect(said).toMatchObject({ ok: true });
        const outcome = (said as { outcome?: string }).outcome ?? "";
        // Carried out at once for the version asked about (decision 0066, "One rule for every no"), and said so.
        expect(outcome).toContain("Your no holds for the version you were asked about");
        expect(startAgent.mock.calls.some(([input]) => input.sessionId === work.id)).toBe(true);
        // The no stands on its own, also where nothing else of the hold is left.
        patchState(work.id, { mustAskHeld: undefined });
        // Brought into rf/integration another way: the door refuses it.
        const tip = git(shared(), "rev-parse", "refs/heads/rf/integration");
        git(shared(), "checkout", "-q", "--detach", tip);
        git(shared(), "merge", "-q", "--no-ff", "--no-edit", "-m", "by hand", commit);
        const byHand = git(shared(), "rev-parse", "HEAD");
        git(shared(), "checkout", "-q", defaultBranch());
        git(shared(), "update-ref", "refs/heads/rf/integration", byHand);
        expect(await mayGoToMain({ projectId: PROJECT, commit: byHand, main: git(shared(), "rev-parse", defaultBranch()) }, { mode: "real" })).toMatchObject({ allowed: false, reasons: [REFUSED] });
        git(shared(), "update-ref", "refs/heads/rf/integration", tip);
        // The next run: the work goes back to its agent before anything of it is combined, and nothing waits any more.
        await integrateWith(fakeOwners());
        expect(status(work.id)).not.toBe("merged");
        expect(getSessionById(work.id)!.status).not.toBe("completed");
        expect(startAgent.mock.calls.some(([input]) => input.sessionId === work.id)).toBe(true);
        expect(() => git(shared(), "merge-base", "--is-ancestor", commit, git(shared(), "rev-parse", "refs/heads/rf/integration"))).toThrow();
        const after = (await mayGoToMain({ projectId: PROJECT, commit: tip, main: git(shared(), "rev-parse", defaultBranch()) }, { mode: "real" })).reasons;
        expect(after).not.toContain(WAITS);
        expect(after).not.toContain(REFUSED);
      });

      it("takes a Send it back as an undo of the merge when the commit went in meanwhile with an earlier yes", async () => {
        const { work, item, commit } = await shown();
        // A copy of the same question, answered later: the first is allowed and the work combined meanwhile.
        const action = item.decision!.action;
        const { item: later } = requestDecision({ projectId: PROJECT, ruleId: item.decision!.ruleId, dedupeKey: `${item.decision!.dedupeKey}:copy`, title: item.title, context: "Copy.", question: "Should it?", options: item.decision!.options, action, mustAsk: item.decision!.mustAsk });
        expect(await answerDecision({ itemId: item.id, user: PERSON, optionId: "allow" })).toMatchObject({ ok: true });
        await integrateWith(fakeOwners(ESCALATED));
        expect(status(work.id)).toBe("merged");
        const merged = getSessionById(work.id)!.integrationState!.mergedCommit!;
        expect(git(shared(), "rev-parse", `${merged}^2`)).toBe(commit);
        answerDecisionItem(later.id, { optionId: "revert", answeredByUserId: PERSON.id, answeredAt: new Date(Date.now() + 1000).toISOString() });
        const said = await answerMainDoor(getAttentionItem(later.id)!, "revert", () => undefined, real, { mode: "real" });
        expect(said).not.toContain("Sent back to an agent");
        expect(said).toContain("takes it out again, as with Undo");
        const requests = JSON.parse(readMetadataValue(mainDoorRevertsKey(PROJECT)) ?? "[]") as Array<{ decisionId: string; culprits: string[] }>;
        expect(requests).toEqual([expect.objectContaining({ decisionId: later.id, culprits: [merged] })]);
        // The no ended with the undo filed; the undo is what stops the door now.
        expect(readHeldNoes(PROJECT)).toEqual([]);
      });

      it("keeps what its undo takes out on a no of the day's question written with the answer (C5)", async () => {
        const { work, item } = await shown();
        const action = item.decision!.action;
        const { item: later } = requestDecision({ projectId: PROJECT, ruleId: item.decision!.ruleId, dedupeKey: `${item.decision!.dedupeKey}:copy`, title: item.title, context: "Copy.", question: "Should it?", options: item.decision!.options, action, mustAsk: item.decision!.mustAsk });
        expect(await answerDecision({ itemId: item.id, user: PERSON, optionId: "allow" })).toMatchObject({ ok: true });
        await integrateWith(fakeOwners(ESCALATED));
        expect(status(work.id)).toBe("merged");
        // As answerDecision does: the no is written with the answer, before it is carried out (rule 5), knowing no undo yet.
        const stored = answerDecisionItem(later.id, { optionId: "revert", answeredByUserId: PERSON.id, answeredAt: new Date(Date.now() + 1000).toISOString() })!;
        const noes = noesOfAnswer(stored, "revert", stored.decision!.answer!);
        expect(noes).toHaveLength(1);
        expect(noes[0]!.undo).toBeUndefined();
        for (const no of noes) writeNo(PROJECT, no);
        await answerMainDoor(getAttentionItem(later.id)!, "revert", () => undefined, real, { mode: "real" });
        const requests = JSON.parse(readMetadataValue(mainDoorRevertsKey(PROJECT)) ?? "[]") as Array<{ what: string[]; fingerprints: string[]; from?: string }>;
        expect(requests).toHaveLength(1);
        expect(requests[0]!.what).not.toEqual(["A change you said no to."]);
        expect(requests[0]!.fingerprints.length).toBeGreaterThan(0);
      });

      it("holds a Send it back in a question of its own for the commit held then, when the work was queued again meanwhile", async () => {
        const { work, commit, tree } = await shown();
        const { item: own } = requestDecision({ projectId: PROJECT, ruleId: "owner_review", dedupeKey: `integration_review:${work.id}:${tree}:own`, title: "Finished work waits for you before it is combined", context: "Own.", question: "Combine it?", options: [{ id: "send_back", label: "Send it back", description: "" }, { id: "keep_out", label: "Keep it out", description: "" }], action: { type: "integration_review", sessionId: work.id, tree } });
        patchState(work.id, { status: "queued", heldTree: undefined });
        startAgent.mockClear();
        const said = await answerDecision({ itemId: own.id, user: PERSON, optionId: "send_back" });
        // The question stored no commit (rule 6): the no holds for the work as it is now, not "the version you were asked about".
        expect((said as { outcome?: string }).outcome).toContain("Your no holds for the work as it is now");
        expect((said as { outcome?: string }).outcome).not.toContain("the version you were asked about");
        await integrateWith(fakeOwners());
        expect(status(work.id)).not.toBe("merged");
        expect(startAgent.mock.calls.some(([input]) => input.sessionId === work.id)).toBe(true);
        expect(() => git(shared(), "merge-base", "--is-ancestor", commit, git(shared(), "rev-parse", "refs/heads/rf/integration"))).toThrow();
      });

      it("ends an earlier yes when the person later keeps the work out in a question of its own", async () => {
        const { work, item, tree } = await shown();
        answerDecisionItem(item.id, { optionId: "allow", answeredByUserId: PERSON.id, answeredAt: new Date().toISOString() });
        expect(allowedFor(work.id)).toBe(true);
        const { item: own } = requestDecision({ projectId: PROJECT, ruleId: "owner_review", dedupeKey: `integration_review:${work.id}:${tree}`, title: "Finished work waits for you before it is combined", context: "Own.", question: "Combine it?", options: [{ id: "send_back", label: "Send it back", description: "" }, { id: "keep_out", label: "Keep it out", description: "" }], action: { type: "integration_review", sessionId: work.id, tree } });
        answerDecisionItem(own.id, { optionId: "keep_out", answeredByUserId: PERSON.id, answeredAt: new Date(Date.now() + 1000).toISOString() });
        expect(allowedFor(work.id)).toBe(false);
        // Nor does it carry into another result.
        moveIntegration({ "lib/later.ts": "export const later = 1;\n" });
        handOver();
        enqueueIntegration(work.id);
        await integrateWith(fakeOwners(ESCALATED));
        expect(status(work.id)).not.toBe("merged");
      });

      it("ends an earlier yes when the person later sends the same work back in another day's question", async () => {
        const { work, item } = await shown();
        answerDecisionItem(item.id, { optionId: "allow", answeredByUserId: PERSON.id, answeredAt: new Date().toISOString() });
        const { item: later } = requestDecision({ projectId: PROJECT, ruleId: item.decision!.ruleId, dedupeKey: `${item.decision!.dedupeKey}:next`, title: item.title, context: "Next.", question: "Should it?", options: item.decision!.options, action: item.decision!.action, mustAsk: item.decision!.mustAsk });
        answerDecisionItem(later.id, { optionId: "revert", answeredByUserId: PERSON.id, answeredAt: new Date(Date.now() + 1000).toISOString() });
        expect(allowedFor(work.id)).toBe(false);
      });
    });

    // Team-lead's rule of 2026-12-27 ("One rule for every no"): a person's no is one record of session, commit, choice and
    // time, written by every question that offers a no, carried out as chosen, and ended once carried out.
    describe("one rule for every no", () => {
      const status = (id: string) => getSessionById(id)!.integrationState!.status;
      const REFUSED = "It holds work a person said no to; it goes to main only once the app has taken that work out again.";
      const WAITS = "It holds work that is still asked about or reviewed.";
      const tip = () => git(shared(), "rev-parse", "refs/heads/rf/integration");
      const main = () => git(shared(), "rev-parse", defaultBranch());
      const door = async (at = tip()) => (await mayGoToMain({ projectId: PROJECT, commit: at, main: main() }, { mode: "real" })).reasons;
      /** A question of the session's own, as holdForPerson asks it now: with the commit it is about. */
      const ownQuestion = (id: string, tree: string, commitAsked?: string) =>
        requestDecision({ projectId: PROJECT, ruleId: "owner_review", dedupeKey: `integration_review:${id}:${tree}:own`, title: "Finished work waits for you before it is combined", context: "Own.", question: "Combine it?", options: [{ id: "send_back", label: "Send it back", description: "" }, { id: "keep_out", label: "Keep it out", description: "" }], action: { type: "integration_review", sessionId: id, tree, noYes: true, ...(commitAsked ? { commit: commitAsked } : {}) } }).item;
      /** A merge of rf/integration with `work` by hand, as another way in. */
      const byHand = (work: string) => {
        const from = tip();
        git(shared(), "checkout", "-q", "--detach", from);
        git(shared(), "merge", "-q", "--no-ff", "--no-edit", "-m", "by hand", work);
        const made = git(shared(), "rev-parse", "HEAD");
        git(shared(), "checkout", "-q", defaultBranch());
        return { from, made };
      };
      /** As `answerDecision` carries a person's answer out, with real git. */
      const say = async (item: { id: string }, optionId: string) => {
        const stored = answerDecisionItem(item.id, { optionId, answeredByUserId: PERSON.id, answeredAt: new Date().toISOString() })!;
        return runDecisionContinuation(stored, stored.decision!.options.find((option) => option.id === optionId)!, undefined, PERSON, { gitMode: "real" });
      };
      /** Held for the Quality Manager's escalation, and shown in the day's question. */
      async function heldAndAsked() {
        const work = await held();
        await integrateWith(fakeOwners(ESCALATED));
        await raiseMainDoorQuestions(new Date(), { mode: "real" });
        return work;
      }
      /** Finished work combined by the app, with its commit. */
      async function merged() {
        const work = await heldAndAsked();
        const [item] = mainDoor();
        expect(await answerDecision({ itemId: item.id, user: PERSON, optionId: "allow" })).toMatchObject({ ok: true });
        await integrateWith(fakeOwners(ESCALATED));
        expect(status(work.id)).toBe("merged");
        return { work, commit: git(work.folder, "rev-parse", "HEAD") };
      }

      it("keeps a no given in the session's own question after the work moved, for the commit the question stored, with no agent", async () => {
        const work = await held();
        await integrateWith(fakeOwners(ESCALATED));
        const { tree } = hold(work.id);
        const asked = hold(work.id).commit!;
        const item = ownQuestion(work.id, tree, asked);
        // The agent went on, and the work was queued again: no longer held at the result asked about.
        commit(work.folder, { "lib/later.ts": "export const later = 1;\n" }, "later");
        patchState(work.id, { status: "queued", heldTree: undefined, mustAskHeld: undefined });
        startAgent.mockClear();
        const said = await say(item, "keep_out");
        expect(said).toContain("Your no holds for the version you were asked about");
        // Keep it out: no agent and no cost; the work waits until a person accepts it again.
        expect(startAgent).not.toHaveBeenCalled();
        expect(status(work.id)).toBe("escalated");
        expect(getSessionById(work.id)!.integrationState!.personNo!.commits).toContain(asked);
        // Carried out, so the record ended; the session's state stops the door now, also for the older commit.
        expect(readHeldNoes(PROJECT)).toEqual([]);
        const { from, made } = byHand(asked);
        git(shared(), "update-ref", "refs/heads/rf/integration", made);
        expect(await door(made)).toContain(REFUSED);
        git(shared(), "update-ref", "refs/heads/rf/integration", from);
        await integrateWith(fakeOwners());
        expect(status(work.id)).toBe("escalated");
        expect(startAgent).not.toHaveBeenCalled();
      });

      it("keeps held work out on Keep it out with no agent, and says so", async () => {
        const work = await held();
        await integrateWith(fakeOwners(ESCALATED));
        const { tree } = hold(work.id);
        const asked = hold(work.id).commit!;
        const item = ownQuestion(work.id, tree, asked);
        startAgent.mockClear();
        const said = await answerDecision({ itemId: item.id, user: PERSON, optionId: "keep_out" });
        expect((said as { outcome?: string }).outcome).toContain("Kept out");
        expect((said as { outcome?: string }).outcome).not.toMatch(/sent back|agent/i);
        expect(startAgent).not.toHaveBeenCalled();
        expect(getSessionById(work.id)!.status).toBe("completed");
        expect(status(work.id)).toBe("escalated");
        expect(readHeldNoes(PROJECT)).toEqual([]);
      });

      it("refuses the move of a merge when a person says no to its commit while it is checked, and keeps the work out on the next run", async () => {
        // Work with nothing to hold it for: only the no given meanwhile can stop its move.
        const work = finishedSession({ files: { "lib/plain-x.ts": "export const plainX = 1;\n" } });
        await evaluate(work.id);
        for (const accept of questions().filter(({ decision }) => decision?.action.type === "accept_work" && decision.action.sessionId === work.id)) await answerDecision({ itemId: accept.id, user: PERSON, optionId: "accept" });
        expect(status(work.id)).toBe("queued");
        moveIntegration({ "lib/other.ts": "export const other = 1;\n" });
        handOver();
        const asked = git(work.folder, "rev-parse", "HEAD");
        const before = tip();
        // While the owners review the merge, before the branch moves, the person says no in the session's own question.
        let said: Promise<HeldAnswer> | undefined;
        const owners = fakeOwners();
        await runIntegration(PROJECT, { mode: "real", runner: runner(), owner: { oneShot: (input) => ((said ??= answerIntegrationReview(work.id, "t-x", "keep_out", { mode: "real" }, undefined, { decisionId: "d-own", commit: asked })), owners.oneShot(input)) }, startAgent: startAgent as never });
        expect(said).toBeDefined();
        expect((await said!).outcome).toBe("held_no");
        expect(tip()).toBe(before);
        expect(status(work.id)).not.toBe("merged");
        expect(readHeldNoes(PROJECT)).toEqual([expect.objectContaining({ sessionId: work.id, commit: asked, choice: "keep_out" })]);
        // The next run carries the no out: kept out, with no agent, and the record ends.
        startAgent.mockClear();
        await integrateWith(fakeOwners());
        expect(tip()).toBe(before);
        expect(status(work.id)).toBe("escalated");
        expect(startAgent).not.toHaveBeenCalled();
        expect(readHeldNoes(PROJECT)).toEqual([]);
      });

      it("refuses the move of a merge when a person says no meanwhile to other work it brings in, and holds it as containing refused work", async () => {
        repository({ ...cap(20), "vitest.config.ts": VITEST });
        // A's agent is still at work; B brought A's commit in.
        const a = finishedSession({ files: { "lib/refused-a.ts": "export const refusedA = 1;\n" } });
        const aCommit = git(a.folder, "rev-parse", "HEAD");
        const b = finishedSession({ files: { "lib/carrier-b.ts": "export const carrierB = 1;\n" } });
        git(b.folder, "merge", "-q", "--no-ff", "--no-edit", a.branch);
        await evaluate(b.id);
        for (const accept of questions().filter(({ decision }) => decision?.action.type === "accept_work" && decision.action.sessionId === b.id)) await answerDecision({ itemId: accept.id, user: PERSON, optionId: "accept" });
        expect(status(b.id)).toBe("queued");
        moveIntegration({ "lib/other.ts": "export const other = 1;\n" });
        handOver();
        const before = tip();
        let said: Promise<HeldAnswer> | undefined;
        const owners = fakeOwners();
        await runIntegration(PROJECT, { mode: "real", runner: runner(), owner: { oneShot: (input) => ((said ??= answerIntegrationReview(a.id, "t-a", "keep_out", { mode: "real" }, undefined, { decisionId: "d-a", commit: aCommit })), owners.oneShot(input)) }, startAgent: startAgent as never });
        expect(said).toBeDefined();
        expect((await said!).done).toBe(true);
        // A's no was carried out at once and ended; A's state is what refuses B's move now.
        expect(readHeldNoes(PROJECT)).toEqual([]);
        expect(tip()).toBe(before);
        expect(status(b.id)).toBe("awaiting_review");
        expect(hold(b.id).effects.map(({ key }) => key)).toEqual(["held:carries_refused"]);
      });

      it("files an undo of exactly the merge when the no comes after the branch moved, refuses main till then, and lets main go on after the undo", async () => {
        const work = await heldAndAsked();
        const { tree } = hold(work.id);
        const asked = hold(work.id).commit!;
        expect(await answerDecision({ itemId: mainDoor()[0].id, user: PERSON, optionId: "allow" })).toMatchObject({ ok: true });
        let said: Promise<HeldAnswer> | undefined;
        await runIntegration(PROJECT, { mode: "real", runner: runner(), owner: { oneShot: fakeOwners(ESCALATED).oneShot }, startAgent: startAgent as never, interrupt: (at) => void (at === "after-move" && (said ??= answerIntegrationReview(work.id, tree, "keep_out", { mode: "real" }, undefined, { decisionId: "d-own", commit: asked }))) });
        expect((await said!).outcome).toBe("held_no");
        expect(status(work.id)).toBe("merged");
        const mergedAt = getSessionById(work.id)!.integrationState!.mergedCommit!;
        // Open: nothing that holds it goes to main.
        expect(await door()).toContain(REFUSED);
        startAgent.mockClear();
        await integrateWith(fakeOwners());
        // Carried out by an undo of exactly that merge, made in the same run; the record ended.
        expect(readHeldNoes(PROJECT)).toEqual([]);
        const undone = listAutopilotAudit(PROJECT, 50).find((entry) => entry.ruleId === "must_ask_reverted" && entry.refs?.undone);
        expect(undone?.refs?.undone).toBe(mergedAt);
        expect(startAgent).not.toHaveBeenCalled();
        const after = await door();
        expect(after).not.toContain(REFUSED);
        expect(after).not.toContain(WAITS);
      });

      it("takes a no to a merged commit as an undo also where a newer commit of the session brought it in", async () => {
        const { work, commit: older } = await merged();
        expect(readHeldNoes(PROJECT)).toEqual([]);
        const mergedAt = getSessionById(work.id)!.integrationState!.mergedCommit!;
        // A question about the older commit, answered now.
        const item = ownQuestion(work.id, "f".repeat(40), older);
        const said = await say(item, "keep_out");
        expect(said).toContain("takes it out again, as with Undo");
        expect(readHeldNoes(PROJECT)).toEqual([]);
        const requests = JSON.parse(readMetadataValue(mainDoorRevertsKey(PROJECT)) ?? "[]") as Array<{ culprits: string[]; noOf?: { commit: string } }>;
        expect(requests).toEqual([expect.objectContaining({ culprits: [mergedAt], noOf: expect.objectContaining({ commit: older }) })]);
        expect(await door()).toContain(REFUSED);
        expect(status(work.id)).toBe("merged");
      });

      it("says the work is live already and files a task for an agent to take it out, when main has it", async () => {
        const { work, commit: asked } = await merged();
        // Main on GitHub moved to rf/integration.
        git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, tip());
        const item = ownQuestion(work.id, "e".repeat(40), asked);
        const said = await say(item, "send_back");
        expect(said).toContain("This is live already. The app has asked an agent to take it out again.");
        // Main has it: holding main back cannot take it out, so that refusal does not stop the door.
        expect(readRefused(PROJECT)).toEqual([expect.objectContaining({ commit: asked })]);
        const live = git(shared(), "rev-parse", `refs/remotes/origin/${defaultBranch()}`);
        const later = moveIntegration({ "lib/later-work.ts": "export const later = 1;\n" });
        expect((await mayGoToMain({ projectId: PROJECT, commit: later, main: live }, { mode: "real" })).reasons).not.toContain(REFUSED);
        expect(readHeldNoes(PROJECT)).toEqual([]);
        const task = listImprovementTasks("all").find((one) => one.labels?.includes("undo") && one.projectId === PROJECT);
        expect(task?.priority).toBe(95);
        expect(JSON.stringify(task)).toContain("after it went live");
        expect(JSON.stringify(task)).toContain(getSessionById(work.id)!.integrationState!.mergedCommit!.slice(0, 12));
        expect(startAgent.mock.calls.some(([input]) => input.sessionId === work.id)).toBe(false);
        // Later runs file it again and find the same task: one task, and the audit tells of it once.
        undoRefusedOnLine(PROJECT, "real");
        undoRefusedOnLine(PROJECT, "real");
        expect(listImprovementTasks("all").filter((one) => one.labels?.includes("undo") && one.projectId === PROJECT)).toHaveLength(1);
        expect(listAutopilotAudit(PROJECT, 200).filter((entry) => entry.summary === "Gave an agent the undo of work the owner rejected")).toHaveLength(1);
      });

      it("ends a no where the commit came in with a step the app did not make, which the door refuses", async () => {
        const work = await held();
        await integrateWith(fakeOwners(ESCALATED));
        const { tree } = hold(work.id);
        const asked = hold(work.id).commit!;
        const { made } = byHand(asked);
        git(shared(), "update-ref", "refs/heads/rf/integration", made);
        const item = ownQuestion(work.id, tree, asked);
        const said = await say(item, "keep_out");
        expect(said).toContain("Kept out. It had been added by a change the app did not make, and that change does not go live.");
        expect(readHeldNoes(PROJECT)).toEqual([]);
        expect(status(work.id)).toBe("escalated");
        expect(await door()).toContain(REFUSED);
      });

      it("ends a no and its refusal on a later yes of a person to the same session and commit or one it contains, and keeps those of another commit", async () => {
        const work = await held();
        await integrateWith(fakeOwners(ESCALATED));
        const { tree } = hold(work.id);
        const asked = hold(work.id).commit!;
        writeNo(PROJECT, { sessionId: work.id, commit: asked, choice: "keep_out", decisionId: "d-old", at: new Date().toISOString() });
        writeNo(PROJECT, { sessionId: work.id, commit: "a".repeat(40), choice: "keep_out", decisionId: "d-other", at: new Date().toISOString() });
        // A no to an earlier commit that the commit said yes to contains: the person said yes to it as well.
        const earlier = git(shared(), "rev-parse", `${asked}^`);
        writeNo(PROJECT, { sessionId: work.id, commit: earlier, choice: "keep_out", decisionId: "d-earlier", at: new Date().toISOString() });
        await aMomentLater();
        const yes = ownQuestion(work.id, tree, asked);
        answerDecisionItem(yes.id, { optionId: "allow", answeredByUserId: PERSON.id, answeredAt: new Date().toISOString() });
        await answerIntegrationReview(work.id, tree, "allow", { mode: "real" }, undefined, { decisionId: yes.id, commit: asked });
        expect(readHeldNoes(PROJECT)).toEqual([expect.objectContaining({ commit: "a".repeat(40) })]);
        expect(readRefused(PROJECT)).toEqual([expect.objectContaining({ commit: "a".repeat(40) })]);
      });

      it("carries out a no written with the answer only once: carried out, it is not written again by a later carrying out of the same answer (rule 5)", async () => {
        const work = await held();
        await integrateWith(fakeOwners(ESCALATED));
        const { tree } = hold(work.id);
        const asked = hold(work.id).commit!;
        const item = ownQuestion(work.id, tree, asked);
        expect(await answerDecision({ itemId: item.id, user: PERSON, optionId: "keep_out" })).toMatchObject({ ok: true });
        expect(readHeldNoes(PROJECT)).toEqual([]);
        expect(readRefused(PROJECT)).toEqual([expect.objectContaining({ commit: asked, decisionId: item.id })]);
        startAgent.mockClear();
        const again = await answerIntegrationReview(work.id, tree, "keep_out", { mode: "real", startAgent: startAgent as never }, getAttentionItem(item.id));
        expect(again).toMatchObject({ done: true, said: "Your answer is carried out already." });
        expect(readHeldNoes(PROJECT)).toEqual([]);
        expect(startAgent).not.toHaveBeenCalled();
      });

      it("never ends a newer no with an older daily yes carried out later (rule 3)", async () => {
        const work = await heldAndAsked();
        const [item] = mainDoor();
        const { tree } = hold(work.id);
        const asked = hold(work.id).commit!;
        // The day's yes, answered first; carrying it out failed, so it waits to be tried again (`carryOutAnswers`).
        answerDecisionItem(item.id, { optionId: "allow", answeredByUserId: PERSON.id, answeredAt: new Date().toISOString() });
        writeMetadataValue(mainDoorUnfinishedKey(PROJECT), JSON.stringify([{ decisionId: item.id, group: 0, sessionId: work.id, tree, commit: asked, choice: "allow", tries: 1 }]));
        // A person's no to the same commit, given after that yes.
        await aMomentLater();
        const own = ownQuestion(work.id, tree, asked);
        answerDecisionItem(own.id, { optionId: "keep_out", answeredByUserId: PERSON.id, answeredAt: new Date().toISOString() });
        writeNo(PROJECT, { sessionId: work.id, commit: asked, choice: "keep_out", decisionId: own.id, at: getAttentionItem(own.id)!.decision!.answer!.answeredAt });
        await carryOutAnswers(PROJECT, (sessionId, at, choice, about) => answerIntegrationReview(sessionId, at, choice, { mode: "real", startAgent: startAgent as never }, undefined, about));
        expect(readRefused(PROJECT)).toEqual([expect.objectContaining({ commit: asked, decisionId: own.id })]);
        expect(readHeldNoes(PROJECT)).toEqual([expect.objectContaining({ commit: asked })]);
        // Nothing of it is combined: the merge finds the no.
        await integrateWith(fakeOwners(ESCALATED));
        expect(status(work.id)).not.toBe("merged");
      });

      it("tells the person once, not on every run, when a no cannot be carried out yet", async () => {
        const work = await held();
        await integrateWith(fakeOwners(ESCALATED));
        const { tree } = hold(work.id);
        const asked = hold(work.id).commit!;
        const { made } = byHand(asked);
        git(shared(), "update-ref", "refs/heads/rf/integration", made);
        // Main on GitHub cannot be read: whether that commit is live cannot be told.
        setGitHubMainForTests(() => ({ ok: false, errorCode: "git_failure", errorDescription: "offline" }) as never);
        const item = ownQuestion(work.id, tree, asked);
        const said = await say(item, "keep_out");
        expect(said).toContain("Kept out");
        expect(readHeldNoes(PROJECT)).toEqual([expect.objectContaining({ commit: asked, carried: true })]);
        const notices = () => listAttentionItems({ status: "open" }).filter((one) => one.projectId === PROJECT && one.title === "The app could not yet do what you said no to");
        await integrateWith(fakeOwners());
        await integrateWith(fakeOwners());
        expect(notices()).toHaveLength(1);
        expect(startAgent.mock.calls.some(([input]) => input.sessionId === work.id)).toBe(false);
        // Other work started from rf/integration, which holds that commit already, is combined meanwhile; nothing that
        // holds the commit goes to main while the no is open.
        const other = finishedSession({ files: { "lib/plain-y.ts": "export const plainY = 1;\n" } });
        await evaluate(other.id);
        for (const accept of questions().filter(({ decision }) => decision?.action.type === "accept_work" && decision.action.sessionId === other.id)) await answerDecision({ itemId: accept.id, user: PERSON, optionId: "accept" });
        handOver();
        await integrateWith(fakeOwners());
        expect(status(other.id)).toBe("merged");
        expect(await door()).toContain(REFUSED);
        // Once main can be read, the no ends.
        githubMainIsMainTip();
        await integrateWith(fakeOwners());
        expect(readHeldNoes(PROJECT)).toEqual([]);
      });

      it("carries out a no only once at a time: a run leaves one alone that an answer carries out now", async () => {
        const work = await held();
        await integrateWith(fakeOwners(ESCALATED));
        const asked = hold(work.id).commit!;
        writeNo(PROJECT, { sessionId: work.id, commit: asked, choice: "send_back", decisionId: "d-now", at: new Date().toISOString(), claimedUntil: new Date(Date.now() + 60_000).toISOString() });
        startAgent.mockClear();
        await integrateWith(fakeOwners());
        expect(startAgent).not.toHaveBeenCalled();
        expect(readHeldNoes(PROJECT)).toEqual([expect.objectContaining({ commit: asked })]);
        expect(listAttentionItems({ status: "open" }).filter((one) => one.title === "The app could not yet do what you said no to")).toEqual([]);
        // A claim that ran out (the process stopped meanwhile): the next run carries it out.
        writeNo(PROJECT, { sessionId: work.id, commit: asked, choice: "send_back", decisionId: "d-now", at: new Date().toISOString(), claimedUntil: new Date(Date.now() - 1000).toISOString() });
        await integrateWith(fakeOwners());
        expect(startAgent.mock.calls.filter(([input]) => input.sessionId === work.id)).toHaveLength(1);
        expect(readHeldNoes(PROJECT)).toEqual([]);
      });

      it("ends a no once whose send-back could not reach the agent, with one notice", async () => {
        const work = await held();
        await integrateWith(fakeOwners(ESCALATED));
        const { tree } = hold(work.id);
        const asked = hold(work.id).commit!;
        const item = ownQuestion(work.id, tree, asked);
        startAgent.mockImplementation(async () => ({ ok: false, error: "no agent" }) as never);
        try {
          await answerDecision({ itemId: item.id, user: PERSON, optionId: "send_back" });
          expect(readHeldNoes(PROJECT)).toEqual([]);
          expect(getSessionById(work.id)!.integrationState!.reacceptanceRequired).toBe(true);
          const open = () => listAttentionItems({ status: "open" }).filter((one) => one.projectId === PROJECT && !one.decision).length;
          const after = open();
          await integrateWith(fakeOwners());
          await integrateWith(fakeOwners());
          expect(open()).toBe(after);
        } finally {
          startAgent.mockReset();
          startAgent.mockImplementation(async (input: { sessionId: string }) => ({ ok: true as const, runtimeSessionId: `rs-${input.sessionId}`, alreadyRunning: false }));
        }
      });

      /**
       * Refused work inside other work the app combined: A's commit, refused by a person, inside B's merge. The no was
       * carried out before that work came in (its job ended), so only the refusal is left. B has a task of its own.
       */
      async function refusedInsideMerged() {
        repository({ ...cap(20), "vitest.config.ts": VITEST });
        const a = finishedSession({ files: { "lib/refused-part.ts": "export const refused = 1;\n" } });
        const refused = git(a.folder, "rev-parse", "HEAD");
        const b = finishedSession({ files: { "vitest.config.ts": "export default { test: {} };\n" } });
        git(b.folder, "merge", "-q", "--no-ff", "--no-edit", a.branch);
        const task = createImprovementTaskFromPlaybook({ projectId: PROJECT, title: "Make the test settings plainer", detail: "The test settings say too much.", recommendation: "Keep only what is needed.", sourceSessionId: "app" })!;
        updateImprovementTaskStatus(task.id, "deployed");
        patchSession(b.id, { dispatchedTaskIds: [task.id] });
        await evaluate(b.id);
        for (const accept of questions().filter(({ decision }) => decision?.action.type === "accept_work" && decision.action.sessionId === b.id)) await answerDecision({ itemId: accept.id, user: PERSON, optionId: "accept" });
        moveIntegration({ "lib/other.ts": "export const other = 1;\n" });
        handOver();
        await integrateWith(fakeOwners(ESCALATED));
        await raiseMainDoorQuestions(new Date(), { mode: "real" });
        expect(await answerDecision({ itemId: mainDoor()[0].id, user: PERSON, optionId: "allow" })).toMatchObject({ ok: true });
        await integrateWith(fakeOwners(ESCALATED));
        expect(status(b.id)).toBe("merged");
        // A person's no to A's commit, carried out as "Keep it out" while it was not in: the job ended, the refusal stays.
        writeNo(PROJECT, { sessionId: a.id, commit: refused, choice: "keep_out", decisionId: "d-a", at: new Date().toISOString(), by: PERSON.id });
        endNo(PROJECT, a.id, refused);
        expect(readRefused(PROJECT)).toEqual([expect.objectContaining({ sessionId: a.id, commit: refused, by: PERSON.id })]);
        return { a, b, refused, task, bMerge: getSessionById(b.id)!.integrationState!.mergedCommit! };
      }

      /**
       * E2 of the review of f6e5482f: refused work inside B's merge, later app work on the same file (so the person is
       * asked), and finished work C in the queue, which must wait until the person answers.
       */
      async function stalled() {
        const context = await refusedInsideMerged();
        const later = moveIntegration({ "vitest.config.ts": "export default { test: { later: true } };\n" });
        const d = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Make the tests say more" });
        patchSession(d.id, { integrationState: { status: "merged", attempts: 0, queuedAt: "", updatedAt: "", mergedCommit: later, mergeMadeByApp: true } });
        const c = finishedSession({ files: { "lib/c-work.ts": "export const c = 1;\n" } });
        await evaluate(c.id);
        for (const accept of questions().filter(({ decision }) => decision?.action.type === "accept_work" && decision.action.sessionId === c.id)) await answerDecision({ itemId: accept.id, user: PERSON, optionId: "accept" });
        handOver();
        const at = tip();
        await integrateWith(fakeOwners());
        await integrateWith(fakeOwners());
        expect(tip()).toBe(at);
        expect(getSessionById(c.id)!.integrationState).toMatchObject({ status: "queued", message: WAITS_FOR_REFUSED_OUT });
        const asked = questions().filter(({ decision }) => decision?.action.type === "record_only" && decision.action.topic === "refused_undo");
        expect(asked).toHaveLength(1);
        return { ...context, c, d, question: asked[0]! };
      }
      const statusOf = (id: string) => getSessionById(id)!.integrationState!.status;

      it("combines nothing while the undo of a refused change waits for the person, and goes on once the undo lands (E2)", async () => {
        const { c, d, question } = await stalled();
        expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "take_out" })).ok).toBe(true);
        await integrateWith(fakeOwners());
        expect(git(shared(), "ls-tree", "--name-only", tip(), "lib/refused-part.ts")).toBe("");
        expect(statusOf(c.id)).toBe("merged");
        expect(getSessionById(d.id)!.integrationState!.message).toContain("together with a change that was refused, because it changed the same files");
        // Filed anew from its goal, as it had no task of its own (E4).
        const redo = listImprovementTasks("all").find(({ id }) => id === getSessionById(d.id)!.integrationState!.takenOut!.taskId)!;
        expect(redo.description).toContain("Make the tests say more");
        // Two notices carry this title (B's and D's), and both may be made in the same millisecond: the order says nothing.
        expect(listAttentionItems({ projectIds: [PROJECT] }).filter(({ title }) => title === "Other work came out with work you said no to").map(({ detail }) => detail)).toContainEqual(expect.stringContaining("changed the same files as work you said no to"));
      });

      it("goes on once the person lets the change in after all, and the door lets the tip pass (E2, E3)", async () => {
        const { a, c, question, refused } = await stalled();
        // A kept out for this no, as carrying it out does (`keepOutForPerson`): accepted again only by a person.
        const kept = getSessionById(a.id)!.integrationState!;
        patchSession(a.id, { integrationState: { ...kept, status: "escalated", personMustAccept: true, reacceptanceRequired: true, personNo: { at: new Date().toISOString(), commits: [refused] }, triedCommit: refused } });
        expect(await door()).toContain(REFUSED);
        answerDecisionItem(question.id, { optionId: "allow", answeredByUserId: PERSON.id, answeredAt: new Date().toISOString() });
        expect(answerRefusedUndo(getAttentionItem(question.id)!, "allow", "real")).toContain("That change is no longer refused.");
        await integrateWith(fakeOwners());
        expect(statusOf(c.id)).toBe("merged");
        expect(git(shared(), "ls-tree", "--name-only", tip(), "lib/refused-part.ts")).toBe("lib/refused-part.ts");
        expect(getSessionById(a.id)!.integrationState?.reacceptanceRequired).toBeUndefined();
        // Nothing of the refused work stops the door any more (the rest is the usual: a step written by hand, the owner's yes).
        const reasons = await door();
        expect(reasons).not.toContain(REFUSED);
        expect(reasons).not.toContain(WAITS);
      });

      it("never lifts a kept-out session's need for a person by \"Let in\", whatever its branch points at: a later hand-in still needs a person (G2)", async () => {
        const { a, question, refused } = await stalled();
        const kept = getSessionById(a.id)!.integrationState!;
        patchSession(a.id, { integrationState: { ...kept, status: "escalated", personMustAccept: true, reacceptanceRequired: true, personNo: { at: new Date().toISOString(), commits: [refused] }, triedCommit: refused } });
        // At the moment of the answer, the session's branch points at a commit on rf/integration.
        git(a.folder, "reset", "-q", "--hard", tip());
        answerDecisionItem(question.id, { optionId: "allow", answeredByUserId: PERSON.id, answeredAt: new Date().toISOString() });
        expect(answerRefusedUndo(getAttentionItem(question.id)!, "allow", "real")).toContain("That change is no longer refused.");
        // The let-in commit is no longer held for the session; the need for a person stays.
        expect(readRefused(PROJECT)).toEqual([]);
        expect(getSessionById(a.id)!.integrationState).toMatchObject({ personMustAccept: true });
        expect(getSessionById(a.id)!.integrationState?.reacceptanceRequired).toBeUndefined();
        // The agent hands in B later: only a person may accept it.
        commit(a.folder, { "lib/refused-part.ts": "export const refused = 2;\n" }, "more work");
        endTurn(a.id);
        await evaluate(a.id);
        const handIn = questions().find(({ decision }) => decision?.action.type === "accept_work" && decision.action.sessionId === a.id)!;
        expect(handIn).toBeDefined();
        admitOperator();
        expect((await answerDecision({ itemId: handIn.id, user: { id: OPERATOR_USER_ID }, optionId: "accept" })).ok).toBe(false);
        expect(getAttentionItem(handIn.id)!.status).toBe("open");
      });

      it("goes on once the refusal ends by a person's later yes (E2)", async () => {
        const { a, c, refused } = await stalled();
        yesEndsNoes(PROJECT, a.id, refused, new Date(Date.now() + 1000).toISOString(), "real");
        await integrateWith(fakeOwners());
        expect(statusOf(c.id)).toBe("merged");
      });

      it("says so where the stand-still lasts only because main on GitHub cannot be read (E2)", async () => {
        const { c, question } = await stalled();
        await answerDecision({ itemId: question.id, user: PERSON, optionId: "take_out" });
        setGitHubMainForTests(() => ({ ok: false, errorCode: "git_failure", errorDescription: "offline" }) as never);
        try {
          await integrateWith(fakeOwners());
          await integrateWith(fakeOwners());
        } finally {
          githubMainIsMainTip();
        }
        expect(statusOf(c.id)).toBe("queued");
        expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ title }) => title === "The app could not read main on GitHub")).toHaveLength(1);
        // Readable again: the undo lands and the work goes on.
        await integrateWith(fakeOwners());
        expect(statusOf(c.id)).toBe("merged");
      });

      it("never holds another project's work for a refused change (E2)", async () => {
        repository({ ...cap(20), "vitest.config.ts": VITEST });
        writeMetadataValue(mainDoorRevertsKey("p-another-project"), JSON.stringify([{ decisionId: "d", group: 0, files: ["x"], culprits: ["a".repeat(40)], fingerprints: [], what: ["w"], tries: 0, noOf: { sessionId: "s", commit: "b".repeat(40) } }]));
        const c = finishedSession({ files: { "lib/c-work.ts": "export const c = 1;\n" } });
        await evaluate(c.id);
        for (const accept of questions().filter(({ decision }) => decision?.action.type === "accept_work" && decision.action.sessionId === c.id)) await answerDecision({ itemId: accept.id, user: PERSON, optionId: "accept" });
        handOver();
        await integrateWith(fakeOwners());
        expect(statusOf(c.id)).toBe("merged");
      });

      it("files an undo of the whole merge that brought refused work in, after a no carried out as Keep it out, says which other work comes out, files that work anew, and lets main go on after the undo", async () => {
        const { a, b, refused, task, bMerge } = await refusedInsideMerged();
        // Main waits for it, and does not wait with nothing happening: the next run files and makes the undo.
        expect(await door()).toContain(REFUSED);
        startAgent.mockClear();
        await integrateWith(fakeOwners());
        const undone = listAutopilotAudit(PROJECT, 50).find((entry) => entry.ruleId === "must_ask_reverted" && entry.refs?.undone);
        expect(undone?.refs?.undone).toBe(bMerge);
        expect(git(shared(), "ls-tree", "--name-only", tip(), "lib/refused-part.ts")).toBe("");
        expect(readRefused(PROJECT)).toEqual([expect.objectContaining({ commit: refused, undoFiled: expect.objectContaining({ step: bMerge }) })]);
        const after = await door();
        expect(after).not.toContain(REFUSED);
        expect(after).not.toContain(WAITS);
        // Rule 2: never silently. B's record says it was taken out, its task is filed anew without the refused part, and
        // the person reads which other work comes out with it.
        const taken = getSessionById(b.id)!.integrationState!.takenOut!;
        expect(taken).toMatchObject({ refused: { sessionId: a.id, commit: refused } });
        const redo = listImprovementTasks("all").find(({ id }) => id === taken.taskId)!;
        expect(redo.description).toContain("Make the test settings plainer");
        expect(redo.reflectionText).toContain(`rf/session-${b.id}`);
        expect(redo.reflectionText).toContain("its own commits may be taken over from there");
        expect(redo.reflectionText).toContain(`The commits of session ${a.id}`);
        expect(redo.reflectionText).toContain("must not come along");
        for (const word of ["reset", "rebase", "push --force", "rewrite"]) expect(redo.reflectionText).not.toContain(word);
        expect(listImprovementTasks("all").find(({ id }) => id === task.id)).toMatchObject({ status: "rejected", closedAsFixedByTaskId: redo.id });
        const notice = listAttentionItems({ projectIds: [PROJECT] }).find(({ title }) => title === "Other work came out with work you said no to")!;
        expect(notice.detail).toContain("Make the test settings plainer");
        expect(notice.detail).toContain("The app has taken that whole piece of work out again");
        expect(notice.detail).toContain("The other work is done again without that part.");
        expect(startAgent).not.toHaveBeenCalled();
        // Filed once: a later run files nothing more.
        await integrateWith(fakeOwners());
        expect(JSON.parse(readMetadataValue(mainDoorRevertsKey(PROJECT)) ?? "[]")).toEqual([]);
      });

      it("keeps the app's undo of refused work on the refusal, so that main goes on also once that undo has left the audit's window (C1)", async () => {
        const { refused } = await refusedInsideMerged();
        await integrateWith(fakeOwners());
        expect(await door()).not.toContain(REFUSED);
        const [refusal] = readRefused(PROJECT);
        expect(refusal).toMatchObject({ commit: refused, undoneBy: expect.stringMatching(/^[0-9a-f]{40}$/) });
        // The audit entry that recorded the undo is gone, as once it is older than the newest 5000: git alone answers now.
        getDb().prepare("DELETE FROM records WHERE type = 'autopilot_audit'").run();
        const later = moveIntegration({ "lib/later-still.ts": "export const still = 1;\n" });
        handOver();
        expect(await door(later)).not.toContain(REFUSED);
        expect(await door(later)).not.toContain(WAITS);
      });

      it("says that the part taken out stays out until it is done again, when a person accepts the refused work after the app's undo (L2)", async () => {
        const { a, refused } = await refusedInsideMerged();
        await integrateWith(fakeOwners());
        expect(readRefused(PROJECT)).toEqual([expect.objectContaining({ commit: refused, undoneBy: expect.any(String) })]);
        patchSession(a.id, { reviewRecord: { commit: refused, ownersApproved: false, ownerIds: [] } as never });
        const { item: accept } = requestDecision({ projectId: PROJECT, dedupeKey: `accept:${a.id}:l2`, title: "Accept it?", question: "Accept it?", context: "", options: [{ id: "accept", label: "Accept", description: "Accept the work." }], ruleId: "session_acceptance", action: { type: "accept_work", sessionId: a.id, reviewedCommit: refused } });
        const stored = answerDecisionItem(accept.id, { optionId: "accept", answeredByUserId: PERSON.id, answeredAt: new Date(Date.now() + 1000).toISOString() })!;
        const said = await runDecisionContinuation(stored, stored.decision!.options.find(({ id }) => id === "accept")!, undefined, PERSON, { gitMode: "real" });
        expect(said).toContain(PART_STAYS_OUT);
        expect(readRefused(PROJECT)).toEqual([]);
        expect(git(shared(), "ls-tree", "--name-only", tip(), "lib/refused-part.ts")).toBe("");
      });

      it("files the undo of the whole step although a narrower undo of that step was asked for, and main goes on after it (L6)", async () => {
        const { refused, bMerge } = await refusedInsideMerged();
        // A narrower undo of the same step (one group's file), with an agent at it: it is not the undo of the refusal.
        const open = createImprovementTaskFromPlaybook({ projectId: PROJECT, title: "Take out one group", detail: "One file.", recommendation: "Take it out.", sourceSessionId: "app" })!;
        updateImprovementTaskStatus(open.id, "queued");
        writeMetadataValue(mainDoorRevertsKey(PROJECT), JSON.stringify([{ decisionId: "d-narrow", group: 0, files: ["vitest.config.ts"], culprits: [bMerge], what: ["One group of it."], tries: 0, agentTasks: [open.id], agentSince: new Date().toISOString() }]));
        await integrateWith(fakeOwners());
        const filed = JSON.parse(readMetadataValue(mainDoorRevertsKey(PROJECT)) ?? "[]") as Array<{ decisionId: string }>;
        expect(filed.map(({ decisionId }) => decisionId)).toEqual(["d-narrow"]);
        expect(readRefused(PROJECT)).toEqual([expect.objectContaining({ commit: refused, undoFiled: expect.objectContaining({ step: bMerge }), undoneBy: expect.any(String) })]);
        expect(git(shared(), "ls-tree", "--name-only", tip(), "lib/refused-part.ts")).toBe("");
        expect(await door()).not.toContain(REFUSED);
      });

      it("lets work go that does not contain a refused commit of unrelated history, and takes no commit for an old question from a branch its agent can point anywhere (L1)", async () => {
        const work = await held();
        await integrateWith(fakeOwners(ESCALATED));
        const orphan = git(shared(), "commit-tree", `${tip()}^{tree}`, "-m", "unrelated history");
        writeNo(PROJECT, { sessionId: work.id, commit: orphan, choice: "keep_out", decisionId: "d-orphan", at: new Date().toISOString(), by: PERSON.id });
        endNo(PROJECT, work.id, orphan);
        // Git says "not contained" for unrelated history, and the whole history can be read: other work is not held for it.
        const other = finishedSession({ files: { "lib/other-work.ts": "export const other = 1;\n" } });
        expect(heldWorkIn(PROJECT, other.id, git(other.folder, "rev-parse", "HEAD"), "real")).toBeUndefined();
        // An old question without its commit, about a version no longer held: the branch tip, which its agent pointed at
        // another unrelated commit, is not taken. The work is kept out with no commit of its own.
        const pointed = git(shared(), "commit-tree", `${tip()}^{tree}`, "-m", "pointed at");
        git(shared(), "update-ref", `refs/heads/rf/session-${work.id}`, pointed);
        const own = ownQuestion(work.id, "f".repeat(40));
        expect(await say(own, "send_back")).toContain("Kept out");
        expect(readRefused(PROJECT).map(({ commit }) => commit)).not.toContain(pointed);
        expect(readHeldNoes(PROJECT).map(({ commit }) => commit)).not.toContain(pointed);
      });

      it("carries out only the newest answer by the time it was given: an older Send it back carried out later neither starts the agent nor changes the refusal (L5)", async () => {
        const work = await held();
        await integrateWith(fakeOwners(ESCALATED));
        const { tree } = hold(work.id);
        const asked = hold(work.id).commit!;
        const older = ownQuestion(work.id, tree, asked);
        const olderAt = new Date(Date.now() - 60_000).toISOString();
        answerDecisionItem(older.id, { optionId: "send_back", answeredByUserId: PERSON.id, answeredAt: olderAt });
        const { item: newer } = requestDecision({ projectId: PROJECT, ruleId: "owner_review", dedupeKey: `integration_review:${work.id}:${tree}:newer`, title: "Finished work waits for you before it is combined", context: "Own.", question: "Combine it?", options: [{ id: "send_back", label: "Send it back", description: "" }, { id: "keep_out", label: "Keep it out", description: "" }], action: { type: "integration_review", sessionId: work.id, tree, noYes: true, commit: asked } });
        expect(await answerDecision({ itemId: newer.id, user: PERSON, optionId: "keep_out" })).toMatchObject({ ok: true });
        startAgent.mockClear();
        const late = await answerIntegrationReview(work.id, tree, "send_back", { mode: "real", startAgent: startAgent as never }, getAttentionItem(older.id));
        expect(late).toMatchObject({ outcome: "held_no", said: expect.stringContaining("A newer answer about this work was given") });
        expect(startAgent).not.toHaveBeenCalled();
        expect(readRefused(PROJECT)).toEqual([expect.objectContaining({ commit: asked, decisionId: newer.id })]);
        expect(getSessionById(work.id)!.integrationState!.personNo).toMatchObject({ keepOut: true });
        // Written later, the older no changes neither the refusal nor the job.
        expect(writeNo(PROJECT, { sessionId: work.id, commit: asked, choice: "send_back", decisionId: older.id, at: olderAt, by: PERSON.id })).toBe(false);
        expect(readRefused(PROJECT)).toEqual([expect.objectContaining({ decisionId: newer.id })]);
        expect(readHeldNoes(PROJECT)).toEqual([]);
      });

      it("keeps a newer Keep it out when an older acceptance of the work is carried out later (L4)", async () => {
        repository({ ...cap(20), "vitest.config.ts": VITEST });
        const work = finishedSession({ files: { "lib/accept-later.ts": "export const later = 1;\n" } });
        const asked = git(work.folder, "rev-parse", "HEAD");
        const { item: accept } = requestDecision({ projectId: PROJECT, dedupeKey: `accept:${work.id}:l4`, title: "Accept it?", question: "Accept it?", context: "", options: [{ id: "accept", label: "Accept", description: "Accept the work." }], ruleId: "session_acceptance", action: { type: "accept_work", sessionId: work.id, reviewedCommit: asked } });
        const stored = answerDecisionItem(accept.id, { optionId: "accept", answeredByUserId: PERSON.id, answeredAt: new Date(Date.now() - 60_000).toISOString() })!;
        // A newer "Keep it out", carried out before the older acceptance is.
        await say(ownQuestion(work.id, "d".repeat(40), asked), "keep_out");
        expect(getSessionById(work.id)!.integrationState).toMatchObject({ reacceptanceRequired: true, personNo: { keepOut: true } });
        patchSession(work.id, { reviewRecord: { commit: asked, ownersApproved: false, ownerIds: [] } as never });
        await runDecisionContinuation(stored, stored.decision!.options.find(({ id }) => id === "accept")!, undefined, PERSON, { gitMode: "real" });
        expect(getSessionById(work.id)!.reviewRecord).toMatchObject({ personAccepted: true });
        expect(getSessionById(work.id)!.integrationState).toMatchObject({ reacceptanceRequired: true, personNo: { keepOut: true } });
      });

      it("says Keep it out while the agent still works as: it finishes what it is doing now, nothing of it is added; and starts no new turn (rule 4)", async () => {
        repository({ ...cap(20), "vitest.config.ts": VITEST });
        const work = finishedSession({ files: { "lib/at-work.ts": "export const atWork = 1;\n" } });
        expect(getSessionById(work.id)!.status).toBe("executing");
        const asked = git(work.folder, "rev-parse", "HEAD");
        const said = await say(ownQuestion(work.id, "d".repeat(40), asked), "keep_out");
        expect(said).toContain("The agent finishes what it is doing now; nothing of it is added.");
        expect(getSessionById(work.id)!.integrationState!.personNo).toMatchObject({ keepOut: true, commits: [asked] });
        // The real starter, not the test's stand-in.
        const { startAgentInBackground } = await vi.importActual<typeof import("@/lib/claude/background-runtime")>("@/lib/claude/background-runtime");
        expect(await startAgentInBackground({ sessionId: work.id, message: "Go on." })).toMatchObject({ ok: false, reason: expect.stringContaining("A person kept this work out") });
        // "Send it back" later lets its agent work again.
        const again = await say(ownQuestion(work.id, "e".repeat(40), asked), "send_back");
        expect(again).not.toContain("finishes what it is doing now");
        expect(getSessionById(work.id)!.integrationState!.personNo!.keepOut).toBeUndefined();
      });
    });

    // Team-lead's rule of 2026-12-27 ("A yes for one commit"): a yes is for the commit, the must-ask effects shown and the
    // reasons shown, and carries the commit into another result only where this merge shows nothing new.
    describe("a yes for one commit, carried into another result", () => {
      const ALLOWED_BEFORE = "You allowed an earlier version of this work on";
      /** Two security documents beside the test configuration: an owner's escalation may name either as weakened. */
      const NOTES = { "vitest.config.ts": "export default { test: {} };\n", "docs/security/notes-a.md": "# A\n\nMore care.\n", "docs/security/notes-b.md": "# B\n\nMore care.\n" };
      /** Security's escalation, naming these of the two documents as weakened and the other as not. */
      const escalating = (weakened: string[]) => ({ security: { decision: "escalate", summary: "A person should look.", recommendation: "Look.", unnamedLoosenings: [], weakeningVerdicts: ["docs/security/notes-a.md", "docs/security/notes-b.md"].map((file) => ({ file, verdict: weakened.includes(file) ? "weakens" : "does_not_weaken", reason: weakened.includes(file) ? "It drops a check." : "It adds care." })) } });
      /** Held, shown in the day's question and allowed; then other work is combined first, so the result changes. */
      async function allowedThenMoved(owners: Parameters<typeof fakeOwners>[0], files?: Record<string, string>, askAt = new Date()) {
        const work = await held(files);
        await integrateWith(fakeOwners(owners));
        await raiseMainDoorQuestions(askAt, { mode: "real" });
        const [item] = mainDoor();
        expect(await answerDecision({ itemId: item.id, user: PERSON, optionId: "allow" })).toMatchObject({ ok: true });
        const tree = hold(work.id).tree;
        moveIntegration({ "lib/later.ts": "export const later = 1;\n" });
        handOver();
        return { work, item, tree };
      }
      const status = (id: string) => getSessionById(id)!.integrationState!.status;

      it("carries it in when the owners look at the new result and name nothing new, for one merge, at the front of the queue", async () => {
        const { work, item } = await allowedThenMoved(ESCALATED);
        expect(Date.parse(getSessionById(work.id)!.integrationState!.queuedAt)).toBeLessThan(Date.parse("2000-01-01"));
        // Other work was merged meanwhile: rf/integration is no longer the commit the yes was given with. That alone does
        // not ask the person again (point 6 of the review of batch 2: the commit of rf/integration counts only beside the
        // same commit and result).
        expect(hold(work.id).base).toBeDefined();
        expect(hold(work.id).base).not.toBe(git(shared(), "rev-parse", "refs/heads/rf/integration"));
        const asked = mainDoor().length;
        calls = 0;
        await integrateWith(fakeOwners(ESCALATED));
        expect(mainDoor()).toHaveLength(asked);
        expect(calls).toBeGreaterThan(0);
        expect(status(work.id)).toBe("merged");
        expect(getSessionById(work.id)!.integrationState!.carriedYes).toEqual([item.id]);
      });

      // Joined (door fix and daily question 6e16c717): the door carries the yes only into a merge the app recorded as its
      // own (`mergeMadeByApp`), not into one it counts as its step otherwise (an earlier merge of a session, a kept move).
      it("lets the door count the carried yes only at a merge the app recorded as its own", async () => {
        const { work } = await allowedThenMoved(ESCALATED);
        await integrateWith(fakeOwners(ESCALATED));
        expect(status(work.id)).toBe("merged");
        const tip = git(shared(), "rev-parse", "refs/heads/rf/integration");
        const at = git(shared(), "rev-parse", defaultBranch());
        const ask = () => mayGoToMain({ projectId: PROJECT, commit: tip, main: at }, { mode: "real" });
        const allowed = await ask();
        expect(allowed.open).toEqual([]);
        expect(allowed.reasons.join(" ")).not.toContain("Waits for the owner's yes");
        const merged = getSessionById(work.id)!.integrationState!.mergedCommit!;
        patchSession(work.id, { integrationState: { ...getSessionById(work.id)!.integrationState!, mergeMadeByApp: false, earlierMerges: [merged] } });
        const refused = await ask();
        expect(refused.allowed).toBe(false);
        expect(refused.open.length).toBeGreaterThan(0);
        expect(refused.reasons.join(" ")).toContain("Waits for the owner's yes: This would change how the tests are run.");
      });

      it("does not carry it when work in between changed what X uses and an owner then objects", async () => {
        const { work } = await allowedThenMoved(ESCALATED);
        await integrateWith(fakeOwners({ quality: "objects" }));
        expect(getSessionById(work.id)!.status).not.toBe("completed");
        expect(status(work.id)).not.toBe("merged");
      });

      it("does not carry it when another owner leaves it to the person, and asks again the next day saying what is different", async () => {
        const calm = approvesJudging({ "docs/security/notes-a.md": "does_not_weaken", "docs/security/notes-b.md": "does_not_weaken" });
        const second = await allowedThenMoved({ quality: "escalates", security: calm }, NOTES);
        await integrateWith(fakeOwners({ quality: "escalates", ...escalating(["docs/security/notes-a.md"]) }));
        expect(status(second.work.id)).toBe("awaiting_review");
        expect(hold(second.work.id).earlier).toEqual({ day: new Date().toISOString().slice(0, 10), different: [expect.stringMatching(/^New since then: .*\(Security\)$/)] });
        // Asked again, once a day: not the same day the person answered, and the next day with what is different.
        await raiseMainDoorQuestions(new Date(), { mode: "real" });
        expect(mainDoor()).toEqual([]);
        await raiseMainDoorQuestions(new Date(Date.now() + DAY), { mode: "real" });
        expect(mainDoor()).toHaveLength(1);
        expect(mainDoor()[0].detail).toContain(ALLOWED_BEFORE);
      });

      it("judges what is new against what the person was shown, not the last try: two steps in between that each add a little", async () => {
        const { work } = await allowedThenMoved(escalating(["docs/security/notes-a.md"]), NOTES);
        await integrateWith(fakeOwners(escalating(["docs/security/notes-a.md", "docs/security/notes-b.md"])));
        expect(status(work.id)).toBe("awaiting_review");
        expect(hold(work.id).earlier?.different).toHaveLength(1);
        // Tried again after one more step in between, with the same as the last try: still new against what was shown.
        moveIntegration({ "lib/later-still.ts": "export const later = 2;\n" });
        handOver();
        enqueueIntegration(work.id);
        await integrateWith(fakeOwners(escalating(["docs/security/notes-a.md", "docs/security/notes-b.md"])));
        expect(status(work.id)).toBe("awaiting_review");
        expect(hold(work.id).earlier?.different).toHaveLength(1);
      });

      // Team-lead's review of a85b5824, point 1: an escalation names the files its owner looked at (the rule itself is in
      // tests/hold-reasons.test.ts), and the yes carries where they are the same.
      it("names the files the owner looked at in the escalation the person is shown, and carries where they are the same", async () => {
        const { work } = await allowedThenMoved(ESCALATED);
        const [first] = hold(work.id).effects.filter((effect) => holdReasonKind(effect) === "escalated");
        expect(first?.salt ?? []).toContain("file:vitest.config.ts");
        await integrateWith(fakeOwners(ESCALATED));
        expect(status(work.id)).toBe("merged");
      });

      it("carries it in when an owner names less than the person was shown", async () => {
        const { work } = await allowedThenMoved(escalating(["docs/security/notes-a.md", "docs/security/notes-b.md"]), NOTES);
        await integrateWith(fakeOwners(escalating(["docs/security/notes-a.md"])));
        expect(status(work.id)).toBe("merged");
      });

      it("does not carry it when a change on the list is not the same in the new result", async () => {
        const POLICY = "docs/security/policy.md";
        repository({ ...cap(20), "vitest.config.ts": VITEST, [POLICY]: "# Policy\n\nOne rule.\n\nThe end.\n" });
        const work = finishedSession({ files: { [POLICY]: "# Policy\n\nOne rule.\nAnother rule.\n\nThe end.\n" } });
        await evaluate(work.id);
        for (const accept of questions().filter(({ decision }) => decision?.action.type === "accept_work" && decision.action.sessionId === work.id)) await answerDecision({ itemId: accept.id, user: PERSON, optionId: "accept" });
        moveIntegration({ "lib/other.ts": "export const other = 1;\n" });
        handOver();
        await integrateWith(fakeOwners());
        expect(hold(work.id).effects.map(({ key }) => key)).toContain(`protected:${POLICY}`);
        await raiseMainDoorQuestions(new Date(), { mode: "real" });
        expect(await answerDecision({ itemId: mainDoor()[0].id, user: PERSON, optionId: "allow" })).toMatchObject({ ok: true });
        // Other work changes the same file elsewhere: the file X's merge makes is another one now.
        moveIntegration({ [POLICY]: "# Policy\n\nOne rule.\n\nThe very end.\n" });
        handOver();
        await integrateWith(fakeOwners());
        expect(status(work.id)).toBe("awaiting_review");
        expect(hold(work.id).earlier?.different).toEqual([expect.stringMatching(/^This changed again since then: /)]);
      });

      it("does not carry it into a result no owner could look at, even where the person allowed one no owner could look at", async () => {
        // Asked after the owners' 2 days, with "No owner has looked at this version", and allowed.
        const { work } = await allowedThenMoved({ quality: "fails" }, undefined, new Date(Date.now() + 3 * DAY));
        await integrateWith(fakeOwners({ quality: "fails" }));
        expect(status(work.id)).toBe("awaiting_review");
        expect(hold(work.id).earlier?.different).toEqual([expect.stringMatching(/^Your yes counts for another version only once the owners have looked at it: /)]);
      });

      it("carries a yes into one merge only", async () => {
        const { work, item } = await allowedThenMoved(ESCALATED);
        patchSession(work.id, { integrationState: { ...getSessionById(work.id)!.integrationState!, carriedYes: [item.id] } });
        await integrateWith(fakeOwners(ESCALATED));
        expect(status(work.id)).toBe("awaiting_review");
        expect(hold(work.id).earlier?.different).toEqual(["Your yes was used for adding it once already."]);
      });

      it("does not carry a yes on day 8", async () => {
        const { work, item } = await allowedThenMoved(ESCALATED);
        // Given by another person, since the owner's account answered for the operator before 2026-12-26.
        const { id: member } = inviteUser(`member-${Date.now()}@t.invalid`, "standard");
        getDb().prepare("UPDATE records SET json = json_set(json, '$.decision.answer.answeredByUserId', ?, '$.decision.answer.answeredAt', ?) WHERE id = ?").run(member, new Date(Date.now() - 8 * DAY).toISOString(), item.id);
        await integrateWith(fakeOwners(ESCALATED));
        expect(status(work.id)).toBe("awaiting_review");
        expect(hold(work.id).earlier?.different).toEqual(["More than 7 days have passed since your yes."]);
      });
    });

    // Team-lead's addition of 2026-12-27: "Allow all" for several held merges that change one rule document lets in all of
    // them, where each change since the hold comes from merges allowed in the same answer and git combines them cleanly.
    describe("allow all: several held merges that change one rule document", () => {
      const POLICY = "docs/security/policy.md";
      const ORIGINAL = "# Policy\n\nOne.\n\nTwo.\n\nThree.\n\nFour.\n";
      const status = (id: string) => getSessionById(id)!.integrationState!.status;
      /** Security finds that no change to the policy weakens it; every other owner approves. */
      const calm = () => fakeOwners({ security: approvesJudging({ [POLICY]: "does_not_weaken" }) });
      /** Held merges, each changing one paragraph of the policy, all from the same rf/integration; the base they were held on. */
      async function heldTogether(paragraphs: Array<[string, string]>) {
        repository({ ...cap(20), "vitest.config.ts": VITEST, [POLICY]: ORIGINAL });
        const works = [];
        for (const [from, to] of paragraphs) {
          const work = finishedSession({ files: { [POLICY]: ORIGINAL.replace(from, to) } });
          await evaluate(work.id);
          for (const accept of questions().filter(({ decision }) => decision?.action.type === "accept_work" && decision.action.sessionId === work.id)) await answerDecision({ itemId: accept.id, user: PERSON, optionId: "accept" });
          works.push(work);
        }
        const base = moveIntegration({ "lib/other.ts": "export const other = 1;\n" });
        handOver();
        await integrateWith(calm());
        for (const work of works) expect(hold(work.id)).toMatchObject({ base, effects: [expect.objectContaining({ key: `protected:${POLICY}` })] });
        for (const work of works) expect(hold(work.id).effects).toHaveLength(1);
        await raiseMainDoorQuestions(new Date(), { mode: "real" });
        const [item] = mainDoor();
        expect((item.decision!.action as { groups: unknown[] }).groups).toHaveLength(paragraphs.length);
        return { works, base, item };
      }
      const allow = async (itemId: string) => expect(await answerDecision({ itemId, user: PERSON, optionId: "allow" })).toMatchObject({ ok: true });

      it("lets in all three, one after the other, without a new question, and the door lets them go", async () => {
        const { works, base, item } = await heldTogether([["One.", "One, more strictly."], ["Three.", "Three, more strictly."], ["Four.", "Four, more strictly."]]);
        await allow(item.id);
        await integrateWith(calm());
        for (const work of works) expect(status(work.id)).toBe("merged");
        const tip = git(shared(), "rev-parse", "refs/heads/rf/integration");
        expect(git(shared(), "show", `${tip}:${POLICY}`)).toBe("# Policy\n\nOne, more strictly.\n\nTwo.\n\nThree, more strictly.\n\nFour, more strictly.");
        await raiseMainDoorQuestions(new Date(Date.now() + DAY), { mode: "real" });
        expect(mainDoor()).toEqual([]);
        expect(await mayGoToMain({ projectId: PROJECT, commit: tip, main: base }, { mode: "real" })).toMatchObject({ allowed: true, open: [] });
      });

      it("asks again when a fourth change to the file, which nobody was asked about, came in between", async () => {
        const { works, item } = await heldTogether([["One.", "One, more strictly."], ["Three.", "Three, more strictly."], ["Four.", "Four, more strictly."]]);
        await allow(item.id);
        moveIntegration({ [POLICY]: ORIGINAL.replace("Two.", "Two, by somebody else.") });
        handOver();
        await integrateWith(calm());
        for (const work of works) {
          expect(status(work.id)).toBe("awaiting_review");
          expect(hold(work.id).earlier?.different).toEqual([expect.stringMatching(/^This changed again since then: /)]);
        }
      });

      it("gives the second of two that change the same paragraph to an agent for the conflict", async () => {
        const { works, item } = await heldTogether([["Two.", "Two, one way."], ["Two.", "Two, another way."]]);
        await allow(item.id);
        await integrateWith(calm());
        expect(works.map(({ id }) => status(id)).sort()).toEqual(["conflict", "merged"]);
      });

      it("keeps every other file exact: two changes to one approved mockup, allowed together, ask again for the second", async () => {
        const SCREEN = "screens/home.tsx";
        const LINES = "export const a = 1;\n\nexport const b = 2;\n\nexport const c = 3;\n";
        repository({ ...cap(20), "vitest.config.ts": VITEST, [SCREEN]: LINES });
        const first = finishedSession({ files: { [SCREEN]: LINES.replace("a = 1", "a = 10") } });
        await evaluate(first.id);
        const second = finishedSession({ files: { [SCREEN]: LINES.replace("c = 3", "c = 30") } });
        await evaluate(second.id);
        for (const accept of questions().filter(({ decision }) => decision?.action.type === "accept_work")) await answerDecision({ itemId: accept.id, user: PERSON, optionId: "accept" });
        moveIntegration({ "lib/other.ts": "export const other = 1;\n" });
        handOver();
        await integrateWith(fakeOwners());
        expect(hold(first.id).effects.map(({ key }) => key)).toContain(`protected:${SCREEN}`);
        await raiseMainDoorQuestions(new Date(), { mode: "real" });
        await allow(mainDoor()[0].id);
        await integrateWith(fakeOwners());
        expect([status(first.id), status(second.id)].sort()).toEqual(["awaiting_review", "merged"]);
      });
    });

    // Team-lead's rule of 2026-12-27: work that contains another session's held commit is held with that session's reasons,
    // and the door refuses any commit that contains held work without a yes.
    describe("held work carried in by other work", () => {
      const status = (id: string) => getSessionById(id)!.integrationState!.status;
      const WAITS = "It holds work that is still asked about or reviewed.";
      const main = () => git(shared(), "rev-parse", defaultBranch());
      /** A held, then B, finished and accepted, whose branch merged A's branch; queued for the merge. */
      async function carried() {
        const a = await held();
        await integrateWith(fakeOwners(ESCALATED));
        expect(status(a.id)).toBe("awaiting_review");
        const b = finishedSession({ files: { "lib/b.ts": "export const b = 1;\n" } });
        git(b.folder, "merge", "-q", "--no-ff", "--no-edit", a.branch);
        await evaluate(b.id);
        for (const accept of questions().filter(({ decision }) => decision?.action.type === "accept_work" && decision.action.sessionId === b.id)) await answerDecision({ itemId: accept.id, user: PERSON, optionId: "accept" });
        expect(status(b.id)).toBe("queued");
        handOver();
        return { a, b };
      }
      /** rf/integration with A's commit merged by hand, as another way in; the door is asked about it. */
      async function doorWithA(a: { folder: string }, head?: string) {
        const tip = git(shared(), "rev-parse", "refs/heads/rf/integration");
        const work = head ?? git(a.folder, "rev-parse", "HEAD");
        git(shared(), "checkout", "-q", "--detach", tip);
        git(shared(), "merge", "-q", "--no-ff", "--no-edit", "-m", "brought in", work);
        const byHand = git(shared(), "rev-parse", "HEAD");
        git(shared(), "checkout", "-q", defaultBranch());
        git(shared(), "update-ref", "refs/heads/rf/integration", byHand);
        const verdict = await mayGoToMain({ projectId: PROJECT, commit: byHand, main: main() }, { mode: "real" });
        git(shared(), "update-ref", "refs/heads/rf/integration", tip);
        return verdict;
      }
      const kinds: Array<[string, (id: string) => void]> = [
        ["escalated", () => undefined],
        ["unanswered", (id) => patchSession(id, { integrationState: { ...getSessionById(id)!.integrationState!, mustAskHeld: { ...hold(id), effects: [holdReason("unanswered", { salt: ["q-1"] })] } } })],
        ["needs a person", (id) => patchSession(id, { integrationState: { ...getSessionById(id)!.integrationState!, mustAskHeld: { ...hold(id), effects: [holdReason("needs_person")] } } })],
        ["kept out", (id) => patchSession(id, { integrationState: { ...getSessionById(id)!.integrationState!, status: "escalated", heldTree: undefined, reacceptanceRequired: true, personMustAccept: true } })],
        ["sent back", (id) => patchSession(id, { integrationState: { ...getSessionById(id)!.integrationState!, status: "changes_requested", heldTree: undefined, reacceptanceRequired: true, personMustAccept: true } })]
      ];
      it.each(kinds)("holds B before any review when A is %s, names A, and the door refuses what contains A", async (_kind, make) => {
        const { a, b } = await carried();
        make(a.id);
        calls = 0;
        const outcomes = await integrateWith(fakeOwners());
        expect(outcomes.find(({ sessionId }) => sessionId === b.id)).toMatchObject({ result: "held" });
        expect(calls).toBe(0);
        const state = getSessionById(b.id)!.integrationState!;
        expect(state).toMatchObject({ status: "awaiting_review", waitsFor: { sessionId: a.id, commit: git(a.folder, "rev-parse", "HEAD") } });
        expect(state.message).toContain(`work of session ${a.id}`);
        expect(state.heldTree).toBeUndefined();
        // Not in the day's question as work of its own: a yes to A counts for A only.
        await raiseMainDoorQuestions(new Date(), { mode: "real" });
        for (const item of mainDoor()) expect((item.decision!.action as { groups: Array<{ held?: { sessionId: string } }> }).groups.map(({ held: one }) => one?.sessionId)).not.toContain(b.id);
        expect((await doorWithA(a)).reasons).toEqual([WAITS]);
      });

      const REFUSED = "It holds work a person said no to; it goes to main only once the app has taken that work out again.";
      const REVERSAL = { decision: "request_changes", summary: "Not yet.", reasons: ["Reverses an earlier request: put the old check back."], findings: [{ file: "lib/a.ts", line: 1, input: "none", problem: "Reverses an earlier request: put the old check back.", fix: "Put it back." }] };
      const groupsOf = () => mainDoor().flatMap((item) => (item.decision!.action as { groups: Array<{ held?: { sessionId: string } }> }).groups.map(({ held: one }) => one?.sessionId));
      /** A person's no to `id`'s held work, given in a question of its own as a person answers it (with who and when). */
      const personSays = (id: string, choice: "keep_out" | "send_back", by = PERSON.id) => {
        const tree = getSessionById(id)!.integrationState!.heldTree!;
        const { item } = requestDecision({ projectId: PROJECT, ruleId: "owner_review", dedupeKey: `integration_review:${id}:${tree}:no`, title: "Finished work waits for you before it is combined", context: "Own.", question: "Combine it?", options: [{ id: "send_back", label: "Send it back", description: "" }, { id: "keep_out", label: "Keep it out", description: "" }], action: { type: "integration_review", sessionId: id, tree } });
        answerDecisionItem(item.id, { optionId: choice, answeredByUserId: by, answeredAt: new Date().toISOString() });
        return answerIntegrationReview(id, tree, choice, { mode: "real", startAgent: startAgent as never }, getAttentionItem(item.id));
      };
      const keepOut = (id: string) => personSays(id, "keep_out");

      it("tells the truth of B while A is still asked about: B waits, and says what happens in each case", async () => {
        const { a, b } = await carried();
        await integrateWith(fakeOwners());
        const message = getSessionById(b.id)!.integrationState!.message!;
        expect(message).toContain("is still asked about or reviewed");
        expect(message).toContain("if a person says no to it, you are asked about this work too, which cannot be allowed while it contains that work");
        expect(message).not.toContain("waits for your answer");
        expect(status(a.id)).toBe("awaiting_review");
      });

      it.each<[string, "keep_out" | "send_back", (id: string) => void]>([
        ["kept A out, while A's session goes on", "keep_out", () => undefined],
        ["kept A out, and A's session was stopped", "keep_out", (id) => transitionSessionStatus(id, "failed", { endReason: "stopped", skipReflection: true })],
        ["sent A back", "send_back", () => undefined]
      ])("asks about B with no yes, and asks its agent for nothing, when a person %s; B is checked again once that no is gone", async (_when, choice, end) => {
        const { a, b } = await carried();
        // B waits while A is asked about.
        await integrateWith(fakeOwners());
        expect(getSessionById(b.id)!.integrationState!.waitsFor).toMatchObject({ sessionId: a.id });
        const answer = await personSays(a.id, choice as "keep_out" | "send_back");
        expect(answer).toMatchObject({ done: true, outcome: choice === "keep_out" ? "kept_out" : "sent_back" });
        expect(getSessionById(a.id)!.integrationState!.personNo).toBeDefined();
        end(a.id);
        startAgent.mockClear();
        calls = 0;
        const outcomes = await integrateWith(fakeOwners());
        expect(outcomes.find(({ sessionId }) => sessionId === b.id)).toMatchObject({ result: "held" });
        expect(calls).toBe(0);
        expect(startAgent.mock.calls.filter(([input]) => input.sessionId === b.id)).toEqual([]);
        const bCommit = git(b.folder, "rev-parse", "HEAD");
        const state = getSessionById(b.id)!.integrationState!;
        // Nothing was combined: the hold names no merge result, and never B's commit as one (f).
        expect(state).toMatchObject({ status: "awaiting_review", heldTree: notCombined(bCommit), mustAskHeld: { commit: bCommit } });
        expect(state.waitsFor).toBeUndefined();
        expect(state.mustAskHeld!.effects.map(({ key }) => key)).toEqual(["held:carries_refused"]);
        // In the day's question with "Send it back" and "Not now" only, saying so in plain words.
        await raiseMainDoorQuestions(new Date(), { mode: "real" });
        expect(groupsOf()).toContain(b.id);
        const [question] = mainDoor().filter((item) => (item.decision!.action as { groups: Array<{ held?: { sessionId: string } }> }).groups.some(({ held: one }) => one?.sessionId === b.id));
        expect(question.decision!.options.map(({ id }) => id)).not.toContain("allow");
        expect(question.detail).toContain("This cannot be added as it is. It contains work you said no to.");
        expect(question.decision!.details ?? "").not.toContain(`result ${bCommit.slice(0, 12)}`);
        // A stays out of main inside any other work.
        expect((await doorWithA(a)).reasons).toEqual([REFUSED]);
        // "Send it back" (e): B is kept out, with no agent and no cost; it has no task, so it is only kept out, and says so.
        startAgent.mockClear();
        const only = question.decision!.options.find(({ id }) => id !== LATER)!.id;
        const answered = await answerDecision({ itemId: question.id, user: PERSON, optionId: only });
        expect(answered.ok).toBe(true);
        expect((answered as { outcome?: string }).outcome).toContain(REDO_SAID.none);
        expect(startAgent.mock.calls.filter(([input]) => input.sessionId === b.id)).toEqual([]);
        expect(getSessionById(b.id)!.integrationState).toMatchObject({ status: "escalated", personNo: { keepOut: true } });
      });

      it("checks work again by itself once the no to the work it contains is gone", async () => {
        const { a, b } = await carried();
        await integrateWith(fakeOwners());
        await keepOut(a.id);
        await integrateWith(fakeOwners());
        expect(hold(b.id).effects.map(({ key }) => key)).toEqual(["held:carries_refused"]);
        // A accepted again by a person: its no is gone (rule 3), so B is tried again and waits for A as any carrier does.
        patchSession(a.id, { integrationState: { ...getSessionById(a.id)!.integrationState!, reacceptanceRequired: undefined, personNo: undefined, status: "awaiting_review", heldTree: hold(a.id).tree } });
        // Asked about again, but its refusal stands: what contains it is held for the person first, not left to wait.
        await integrateWith(fakeOwners());
        expect(getSessionById(b.id)!.integrationState!.waitsFor).toBeUndefined();
        expect(hold(b.id).effects.map(({ key }) => key)).toEqual(["held:carries_refused"]);
        await aMomentLater();
        endForYes(PROJECT, a.id, new Date().toISOString(), () => true);
        await integrateWith(fakeOwners());
        expect(getSessionById(b.id)!.integrationState!.waitsFor).toMatchObject({ sessionId: a.id });
        expect(getSessionById(b.id)!.integrationState!.mustAskHeld).toBeUndefined();
      });

      it("keeps work that contains refused work held when the refused work's session is merged, and tries it again once a person said yes to that work", async () => {
        const { a, b } = await carried();
        await integrateWith(fakeOwners());
        await keepOut(a.id);
        await integrateWith(fakeOwners());
        expect(hold(b.id).effects.map(({ key }) => key)).toEqual(["held:carries_refused"]);
        // A's session merged (rule 1): that ends no refusal, and B stays held, with nothing paid for.
        patchSession(a.id, { integrationState: { status: "merged", attempts: 0, queuedAt: "", updatedAt: "" } });
        calls = 0;
        await integrateWith(fakeOwners());
        expect(calls).toBe(0);
        expect(hold(b.id).effects.map(({ key }) => key)).toEqual(["held:carries_refused"]);
        // A person's later yes to A's work ends the refusal: B is tried again.
        await aMomentLater();
        endForYes(PROJECT, a.id, new Date().toISOString(), () => true);
        await integrateWith(fakeOwners());
        expect(calls).toBeGreaterThan(0);
        expect(getSessionById(b.id)!.integrationState!.mustAskHeld?.effects.map(({ key }) => key) ?? []).not.toContain("held:carries_refused");
      });

      it("judges B as itself, with A's reasons added to its own, once A's session ended without a no, and asks about B", async () => {
        const { a, b } = await carried();
        patchSession(a.id, { integrationState: { ...getSessionById(a.id)!.integrationState!, mustAskHeld: { ...hold(a.id), effects: [holdReason("needs_person")] } } });
        await integrateWith(fakeOwners());
        expect(getSessionById(b.id)!.integrationState!.waitsFor).toMatchObject({ sessionId: a.id });
        transitionSessionStatus(a.id, "failed", { endReason: "stopped", skipReflection: true });
        await integrateWith(fakeOwners());
        const state = getSessionById(b.id)!.integrationState!;
        expect(state).toMatchObject({ status: "awaiting_review", mustAskHeld: { commit: git(b.folder, "rev-parse", "HEAD") } });
        expect(state.waitsFor).toBeUndefined();
        expect(state.mustAskHeld!.effects.map(({ key }) => key)).toContain("held:needs_person");
        // A no longer waits on its own: nothing about it stops the door, and B is asked about in the day's question.
        expect((await doorWithA(a)).reasons).not.toContain(WAITS);
        await raiseMainDoorQuestions(new Date(), { mode: "real" });
        expect(groupsOf()).toContain(b.id);
      });

      /** Reads the whole question and checks that no sentence names an answer it does not offer (f). */
      const namesOnlyOffered = (item: AttentionItem) => {
        const offered = item.decision!.options.map(({ id }) => id);
        const text = `${item.decision!.question}\n${item.detail}`;
        if (!offered.includes("allow")) {
          expect(text).not.toMatch(/\ballow\b/i);
          expect(text).not.toContain("Should it be");
        }
        if (!offered.some((id) => id.startsWith("undo-")) && item.decision!.options.find(({ id }) => id === "revert")?.label.startsWith("Send")) expect(text).not.toMatch(/\bundo\b/i);
        return text;
      };

      it("names in the whole question no answer it does not offer, for a group with Allow and one the app could not check (f)", async () => {
        const one = await held();
        await integrateWith(fakeOwners(ESCALATED));
        await raiseMainDoorQuestions(new Date(), { mode: "real" });
        const allowed = mainDoor()[0];
        expect(allowed.decision!.options.map(({ id }) => id)).toContain("allow");
        expect(namesOnlyOffered(allowed)).toContain("If you allow it");
        // Could not check, after three tries: no Allow, its own opening, and why.
        patchSession(one.id, { integrationState: { ...getSessionById(one.id)!.integrationState!, mustAskHeld: { ...hold(one.id), effects: [holdReason("unchecked")] }, unchecked: { failures: 3 } } });
        writeMetadataValue(mainDoorDayKey(PROJECT), "");
        await raiseMainDoorQuestions(new Date(), { mode: "real" });
        const [unchecked] = mainDoor();
        expect(unchecked.id).not.toBe(allowed.id);
        expect(unchecked.decision!.options.map(({ id }) => id)).toEqual(["revert", LATER]);
        const text = namesOnlyOffered(unchecked);
        expect(text).toContain("This cannot be added as it is");
        expect(text).not.toContain("you said no");
        // What is recommended is an answer it offers.
        expect(text).toContain("Not now. The app keeps trying to check it.");
      });

      it("says work that was kept out before, never that you said no, where the operator's account kept the work it contains out (C4)", async () => {
        const { a, b } = await carried();
        await integrateWith(fakeOwners());
        expect(await personSays(a.id, "keep_out", OPERATOR_USER_ID)).toMatchObject({ done: true });
        expect(readRefused(PROJECT)).toEqual([expect.objectContaining({ sessionId: a.id, by: OPERATOR_USER_ID })]);
        await integrateWith(fakeOwners());
        expect(hold(b.id).effects.map(({ key }) => key)).toEqual(["held:carries_refused"]);
        await raiseMainDoorQuestions(new Date(), { mode: "real" });
        const [question] = mainDoor().filter((item) => (item.decision!.action as { groups: Array<{ held?: { sessionId: string } }> }).groups.some(({ held: one }) => one?.sessionId === b.id));
        const text = namesOnlyOffered(question);
        expect(text).toContain("work that was kept out before");
        expect(text).not.toContain("you said no");
      });

      it("says work that was kept out before, never that the person said no, where no person said no to the work it contains (f)", async () => {
        const { a, b } = await carried();
        // A's session ended, from older code, without a recorded commit: it counts as kept out, but no person said no.
        const { triedCommit: _tried, ...state } = getSessionById(a.id)!.integrationState!;
        patchSession(a.id, { integrationState: { ...state, reacceptanceRequired: true } });
        transitionSessionStatus(a.id, "failed", { endReason: "stopped", skipReflection: true });
        await integrateWith(fakeOwners());
        expect(hold(b.id).effects.map(({ key }) => key)).toEqual(["held:carries_refused"]);
        await raiseMainDoorQuestions(new Date(), { mode: "real" });
        const [question] = mainDoor().filter((item) => (item.decision!.action as { groups: Array<{ held?: { sessionId: string } }> }).groups.some(({ held: one }) => one?.sessionId === b.id));
        const text = namesOnlyOffered(question);
        expect(text).toContain("work that was kept out before");
        expect(text).not.toContain("you said no");
        // It has no task of its own: "Send it back" keeps it out and promises nothing more (C6).
        expect(text).toContain("Send it back. It is kept out; it had no task of its own, so nothing is done again by itself.");
        expect(text).not.toContain("done again without that part");
      });

      it("holds work at exactly the commit a person said no to in another session, also where it is the older session, with nothing paid for (a)", async () => {
        const a = await held();
        await integrateWith(fakeOwners(ESCALATED));
        const aCommit = git(a.folder, "rev-parse", "HEAD");
        await keepOut(a.id);
        const b = finishedSession({ files: {} });
        git(b.folder, "reset", "-q", "--hard", aCommit);
        // B counts as the older one: the rule for two sessions with the same commit would let it be asked first.
        getDb().prepare("UPDATE records SET json = json_set(json, '$.createdAt', ?) WHERE type = 'session' AND id = ?").run("2000-01-01T00:00:00.000Z", b.id);
        await evaluate(b.id);
        for (const accept of questions().filter(({ decision }) => decision?.action.type === "accept_work" && decision.action.sessionId === b.id)) await answerDecision({ itemId: accept.id, user: PERSON, optionId: "accept" });
        handOver();
        calls = 0;
        await integrateWith(fakeOwners(ESCALATED));
        expect(calls).toBe(0);
        expect(status(b.id)).toBe("awaiting_review");
        expect(hold(b.id).effects.map(({ key }) => key)).toEqual(["held:carries_refused"]);
      });

      it("keeps work that contains refused work out on Send it back, files its task anew to be done again without that part, and ends its old task as replaced (e)", async () => {
        const { a, b } = await carried();
        await integrateWith(fakeOwners());
        await keepOut(a.id);
        const task = createImprovementTaskFromPlaybook({ projectId: PROJECT, title: "Add the b helper", detail: "A small helper named b.", recommendation: "Add lib/b.ts.", sourceSessionId: "app" })!;
        updateImprovementTaskStatus(task.id, "deployed");
        patchSession(b.id, { dispatchedTaskIds: [task.id] });
        await integrateWith(fakeOwners());
        expect(hold(b.id).effects.map(({ key }) => key)).toEqual(["held:carries_refused"]);
        // An Allow, from wherever it came, is not taken (d).
        expect(await answerIntegrationReview(b.id, getSessionById(b.id)!.integrationState!.heldTree!, "allow", { mode: "real", startAgent: startAgent as never })).toMatchObject({ done: false, outcome: "not_offered" });
        expect(getSessionById(b.id)!.integrationState!.heldTree).toBe(hold(b.id).tree);
        await raiseMainDoorQuestions(new Date(), { mode: "real" });
        const [question] = mainDoor().filter((item) => (item.decision!.action as { groups: Array<{ held?: { sessionId: string } }> }).groups.some(({ held: one }) => one?.sessionId === b.id));
        const send = question.decision!.options.find(({ id }) => id !== LATER)!;
        expect(send.description).toContain("done again without that part");
        expect(namesOnlyOffered(question)).toContain("This cannot be added as it is. It contains work you said no to.");
        startAgent.mockClear();
        const answered = await answerDecision({ itemId: question.id, user: PERSON, optionId: send.id });
        expect((answered as { outcome?: string }).outcome).toContain(REDO_SAID.filed);
        // No agent and no cost for B: it is kept out.
        expect(startAgent.mock.calls.filter(([input]) => input.sessionId === b.id)).toEqual([]);
        expect(getSessionById(b.id)!.integrationState).toMatchObject({ status: "escalated", personNo: { keepOut: true } });
        const redo = listImprovementTasks("all").find(({ reviewKey }) => reviewKey?.startsWith(`redo-without:${b.id}:`))!;
        expect(redo.description).toContain("Add the b helper");
        expect(redo.reflectionText).toContain("from the current shared version of the project");
        expect(redo.reflectionText).toContain(`rf/session-${b.id}`);
        expect(redo.reflectionText).toContain(`The commits of session ${a.id} (up to ${git(a.folder, "rev-parse", "HEAD").slice(0, 12)}) must not come along`);
        expect(listImprovementTasks("all").find(({ id }) => id === task.id)).toMatchObject({ status: "rejected", closedAsFixedByTaskId: redo.id });
      });

      it("holds work behind work that contains a refused part for that part at once, not waiting for that work for ever (f)", async () => {
        const { a, b } = await carried();
        await integrateWith(fakeOwners());
        await keepOut(a.id);
        await integrateWith(fakeOwners());
        expect(hold(b.id).effects.map(({ key }) => key)).toEqual(["held:carries_refused"]);
        const c = finishedSession({ files: { "lib/c.ts": "export const c = 1;\n" } });
        git(c.folder, "merge", "-q", "--no-ff", "--no-edit", b.branch);
        await evaluate(c.id);
        for (const accept of questions().filter(({ decision }) => decision?.action.type === "accept_work" && decision.action.sessionId === c.id)) await answerDecision({ itemId: accept.id, user: PERSON, optionId: "accept" });
        handOver();
        await integrateWith(fakeOwners());
        // The refused commit it contains is found before the work that waits: C is asked about, with no yes, and waits for nobody.
        const state = getSessionById(c.id)!.integrationState!;
        expect(state.waitsFor).toBeUndefined();
        expect(state.message).not.toBe(WAITS_FOR_REFUSED_CARRIER(b.id));
        expect(hold(c.id).effects.map(({ key }) => key)).toEqual(["held:carries_refused"]);
      });

      it("of two sessions with exactly the same commit, asks the older one and lets the other wait for it", async () => {
        const a = await held();
        await integrateWith(fakeOwners(ESCALATED));
        const aCommit = git(a.folder, "rev-parse", "HEAD");
        const b = finishedSession({ files: {} });
        git(b.folder, "reset", "-q", "--hard", aCommit);
        await evaluate(b.id);
        for (const accept of questions().filter(({ decision }) => decision?.action.type === "accept_work" && decision.action.sessionId === b.id)) await answerDecision({ itemId: accept.id, user: PERSON, optionId: "accept" });
        handOver();
        await integrateWith(fakeOwners(ESCALATED));
        expect(getSessionById(b.id)!.integrationState).toMatchObject({ status: "awaiting_review", waitsFor: { sessionId: a.id, commit: aCommit } });
        expect(hold(a.id).commit).toBe(aCommit);
        // The younger one held for itself first (as before this rule): its hold is written anew to wait for the older one.
        patchSession(b.id, { integrationState: { ...getSessionById(b.id)!.integrationState!, waitsFor: undefined, heldTree: hold(a.id).tree, mustAskHeld: { ...hold(a.id) } } });
        await integrateWith(fakeOwners(ESCALATED));
        const state = getSessionById(b.id)!.integrationState!;
        expect(state).toMatchObject({ waitsFor: { sessionId: a.id, commit: aCommit } });
        expect(state.mustAskHeld).toBeUndefined();
        expect(state.heldTree).toBeUndefined();
        expect(hold(a.id).commit).toBe(aCommit);
        await raiseMainDoorQuestions(new Date(), { mode: "real" });
        expect(groupsOf()).toContain(a.id);
        expect(groupsOf()).not.toContain(b.id);
      });

      it("does not let two sessions that contain each other's older work wait for each other", async () => {
        const { a, b } = await carried();
        const b1 = git(b.folder, "rev-parse", "HEAD^1");
        // B was held for itself at its first commit, and that hold is still on it.
        patchSession(b.id, { integrationState: { ...getSessionById(b.id)!.integrationState!, mustAskHeld: { tree: "t", commit: b1, effects: [holdReason("needs_person")] } } });
        git(a.folder, "merge", "-q", "--no-ff", "--no-edit", b1);
        const a2 = git(a.folder, "rev-parse", "HEAD");
        handOver();
        await integrateWith(fakeOwners());
        // B waits for A, and its old hold no longer counts or is asked about.
        expect(getSessionById(b.id)!.integrationState!.waitsFor).toMatchObject({ sessionId: a.id });
        expect(getSessionById(b.id)!.integrationState!.mustAskHeld).toBeUndefined();
        // A's newer work, which holds B's older commit, is judged as itself and asked about.
        expect(enqueueIntegration(a.id)).toBe(true);
        await integrateWith(fakeOwners(ESCALATED));
        expect(getSessionById(a.id)!.integrationState!.waitsFor).toBeUndefined();
        expect(hold(a.id).commit).toBe(a2);
        await raiseMainDoorQuestions(new Date(), { mode: "real" });
        expect(groupsOf()).toContain(a.id);
      });

      it("keeps the noYes question of held work open while other work goes to main, and stops only what contains it", async () => {
        const a = await held();
        await integrateWith(fakeOwners({ architect: REVERSAL, security: REVERSAL, ux: REVERSAL, quality: REVERSAL }));
        const state = getSessionById(a.id)!.integrationState!;
        expect(state).toMatchObject({ status: "awaiting_review", personMustAccept: true, triedCommit: git(a.folder, "rev-parse", "HEAD") });
        expect(state.mustAskHeld).toBeUndefined();
        expect(questions().filter(({ decision }) => decision?.action.type === "integration_review" && decision.action.noYes)).toHaveLength(1);
        const tip = git(shared(), "rev-parse", "refs/heads/rf/integration");
        expect((await mayGoToMain({ projectId: PROJECT, commit: tip, main: main() }, { mode: "real" })).reasons).not.toContain(WAITS);
        expect((await doorWithA(a)).reasons).toEqual([WAITS]);
        // The same with a record of older code, which stored no commit: its branch's tip stands in.
        const { triedCommit: _tried, ...older } = getSessionById(a.id)!.integrationState!;
        patchSession(a.id, { integrationState: older });
        expect((await mayGoToMain({ projectId: PROJECT, commit: tip, main: main() }, { mode: "real" })).reasons).not.toContain(WAITS);
        expect((await doorWithA(a)).reasons).toEqual([WAITS]);
      });

      it("merges B started from rf/integration while A's kept-out merge is on it; main waits until the app's undo, then both go", async () => {
        const a = await held();
        await integrateWith(fakeOwners(ESCALATED));
        const aCommit = git(a.folder, "rev-parse", "HEAD");
        // A's merge kept on rf/integration after a stop, then kept out by a person.
        const tip = git(shared(), "rev-parse", "refs/heads/rf/integration");
        git(shared(), "checkout", "-q", "--detach", tip);
        git(shared(), "merge", "-q", "--no-ff", "--no-edit", "-m", "kept move", aCommit);
        const kept = git(shared(), "rev-parse", "HEAD");
        git(shared(), "checkout", "-q", defaultBranch());
        git(shared(), "update-ref", "refs/heads/rf/integration", kept);
        writeMetadataValue(integrationKeptIntentsKey(PROJECT), JSON.stringify([{ sessionId: a.id, before: tip, target: kept, combined: true, summary: "s", outcome: "o", mergeCommit: kept }]));
        expect(await keepOut(a.id)).toMatchObject({ done: true, outcome: "kept_out" });
        // B starts from there.
        const b = finishedSession({ files: {} });
        git(b.folder, "reset", "-q", "--hard", kept);
        commit(b.folder, { "lib/b.ts": "export const b = 1;\n" }, "b");
        await evaluate(b.id);
        for (const accept of questions().filter(({ decision }) => decision?.action.type === "accept_work" && decision.action.sessionId === b.id)) await answerDecision({ itemId: accept.id, user: PERSON, optionId: "accept" });
        handOver();
        // Before the app's undo, nothing that holds A goes to main.
        expect((await mayGoToMain({ projectId: PROJECT, commit: kept, main: main() }, { mode: "real" })).reasons).toEqual([REFUSED]);
        // B is judged as itself: it holds A only through rf/integration.
        expect(heldWorkIn(PROJECT, b.id, git(b.folder, "rev-parse", "HEAD"), "real")).toBeUndefined();
        startAgent.mockClear();
        await integrateWith(fakeOwners());
        expect(status(b.id)).toBe("merged");
        expect(startAgent.mock.calls.filter(([input]) => input.sessionId === b.id)).toEqual([]);
        // The run took that merge out first (the app's undo of exactly it), then merged B: both go.
        const withB = git(shared(), "rev-parse", "refs/heads/rf/integration");
        const undo = listAutopilotAudit(PROJECT, 50).find((entry) => entry.ruleId === "must_ask_reverted" && entry.refs?.undone === kept)?.refs?.commit as string;
        expect(undo).toMatch(/^[0-9a-f]{40}$/);
        expect(git(shared(), "merge-base", "--is-ancestor", undo, withB)).toBe("");
        const door = await mayGoToMain({ projectId: PROJECT, commit: withB, main: main() }, { mode: "real" });
        expect(door.reasons).not.toContain(WAITS);
        expect(door.reasons).not.toContain(REFUSED);
      });

      it("lets B go by itself once A is allowed and combined", async () => {
        const { a, b } = await carried();
        await integrateWith(fakeOwners());
        expect(status(b.id)).toBe("awaiting_review");
        await raiseMainDoorQuestions(new Date(), { mode: "real" });
        await answerDecision({ itemId: mainDoor()[0].id, user: PERSON, optionId: "allow" });
        await integrateWith(fakeOwners());
        expect(status(a.id)).toBe("merged");
        expect(status(b.id)).toBe("merged");
        expect(getSessionById(b.id)!.integrationState!.waitsFor).toBeUndefined();
      });

      it("takes a hold of older code without its commit from its branch's tip, and from nothing once that branch is gone; queued once so it gets its commit", async () => {
        const { a } = await carried();
        const { commit: _commit, ...withoutCommit } = hold(a.id);
        const older = () => {
          const { triedCommit: _tried, ...state } = getSessionById(a.id)!.integrationState!;
          patchSession(a.id, { integrationState: { ...state, mustAskHeld: withoutCommit, heldSince: undefined } });
        };
        older();
        expect((await doorWithA(a)).reasons).toEqual([WAITS]);
        // Taken once, the first time the app looked (c): stored on the record; the branch no longer matters after that.
        const branchTip = git(a.folder, "rev-parse", "HEAD");
        expect(getSessionById(a.id)!.integrationState!.recordedTip).toMatchObject({ commit: branchTip });
        git(shared(), "update-ref", "-d", `refs/heads/${a.branch}`);
        expect((await doorWithA(a, branchTip)).reasons).toEqual([WAITS]);
        git(shared(), "update-ref", `refs/heads/${a.branch}`, branchTip);
        resumeIntegrations();
        expect(getSessionById(a.id)!.integrationState).toMatchObject({ status: "queued", requeuedForCommit: true });
        await integrateWith(fakeOwners(ESCALATED));
        expect(hold(a.id).commit).toBe(branchTip);
        // Once only: held again without its commit, it is not queued again.
        older();
        resumeIntegrations();
        expect(status(a.id)).toBe("awaiting_review");
      });

      it("takes nothing from a record of older code without a commit whose branch was gone the first time the app looked, also once a branch is there again", async () => {
        const { a } = await carried();
        const { commit: _commit, ...withoutCommit } = hold(a.id);
        const { triedCommit: _tried, ...state } = getSessionById(a.id)!.integrationState!;
        patchSession(a.id, { integrationState: { ...state, mustAskHeld: withoutCommit, heldSince: undefined } });
        const branchTip = git(a.folder, "rev-parse", "HEAD");
        git(shared(), "update-ref", "-d", `refs/heads/${a.branch}`);
        expect((await doorWithA(a, branchTip)).reasons).not.toContain(WAITS);
        expect(getSessionById(a.id)!.integrationState!.recordedTip).toBeDefined();
        expect(getSessionById(a.id)!.integrationState!.recordedTip!.commit).toBeUndefined();
        // A branch of that name later: it stops nothing, as it was taken once.
        git(shared(), "update-ref", `refs/heads/${a.branch}`, branchTip);
        expect((await doorWithA(a, branchTip)).reasons).not.toContain(WAITS);
      });

      it("does not count a held commit gone from the repository against work whose whole history is there, and counts what git cannot tell", async () => {
        const { a, b } = await carried();
        const gone = "f".repeat(40);
        patchSession(a.id, { integrationState: { ...getSessionById(a.id)!.integrationState!, mustAskHeld: { ...hold(a.id), commit: gone } } });
        const tip = git(shared(), "rev-parse", "refs/heads/rf/integration");
        expect((await mayGoToMain({ projectId: PROJECT, commit: tip, main: main() }, { mode: "real" })).reasons).not.toContain(WAITS);
        expect(heldWorkIn(PROJECT, b.id, git(b.folder, "rev-parse", "HEAD"), "real")).toBeUndefined();
        // A commit whose own history is not all there (as in a shallow copy): nothing is known, so it counts.
        const raw = join(shared(), ".git", "broken-commit");
        writeFileSync(raw, `tree ${git(shared(), "rev-parse", `${tip}^{tree}`)}\nparent ${"e".repeat(40)}\nauthor a <a@a> 0 +0000\ncommitter a <a@a> 0 +0000\n\nbroken\n`);
        const broken = git(shared(), "hash-object", "-t", "commit", "-w", "--literally", raw);
        expect(heldWorkIn(PROJECT, b.id, broken, "real")).toMatchObject({ sessionId: a.id, held: gone });
        // Not a commit at all: git cannot tell, so it counts.
        patchSession(a.id, { integrationState: { ...getSessionById(a.id)!.integrationState!, mustAskHeld: { ...hold(a.id), commit: git(a.folder, "rev-parse", "HEAD^{tree}") } } });
        expect((await mayGoToMain({ projectId: PROJECT, commit: tip, main: main() }, { mode: "real" })).reasons).toEqual([WAITS]);
        await integrateWith(fakeOwners());
        expect(getSessionById(b.id)!.integrationState!.waitsFor).toMatchObject({ sessionId: a.id });
      });
    });

    it("gives the re-merge's own question no yes when it takes the place of an older one", async () => {
      const work = await held();
      await integrateWith(fakeOwners({ quality: "escalates" }));
      const older = olderQuestion(work.id, `integration_review:${work.id}:${getSessionById(work.id)!.integrationState!.heldTree}`);
      resumeIntegrations();
      await integrateWith(fakeOwners({ architect: reversal, security: reversal, ux: reversal, quality: reversal }));
      const open = reviewQuestions(work.id);
      expect(open.map(({ id }) => id)).not.toContain(older.id);
      expect(open).toHaveLength(1);
      expect(open[0].decision!.action).toMatchObject({ type: "integration_review", noYes: true });
    });
  });

  it("a person's, for exactly what the question showed", async () => {
    const { work, item } = await asked();
    expect(item.detail).toContain("would go from $20 to $2000");
    expect(await answerDecision({ itemId: item.id, user: PERSON, optionId: "allow" })).toMatchObject({ ok: true });
    // The door counts it for that merge; the session's own later work is not what it was given for.
    expect((await mayGoToMain({ projectId: PROJECT, commit: git(shared(), "rev-parse", "refs/heads/rf/integration"), main: git(shared(), "rev-parse", defaultBranch()) }, { mode: "real" })).open).toEqual([]);
    expect(await openFor(work, "words")).toEqual(["A spending limit would go from $20 to $2000."]);
    commit(work.folder, cap(9000));
    expect(await openFor(work, "words")).toEqual(["A spending limit would go from $20 to $9000."]);
  });

  // Changed with decision 0066's one rule: the yes to the very same effect counted in other work too; now it is for the
  // merges it was given for only.
  it("a yes counts for no other work, not even with the very same effect", async () => {
    const { item } = await asked();
    await answerDecision({ itemId: item.id, user: PERSON, optionId: "allow" });
    expect(await openFor(finishedSession({ files: cap(2000) }))).toHaveLength(1);
    expect(await openFor(finishedSession({ files: cap(3000) }))).toHaveLength(1);
  });

  it("not a yes from before the kind of account was recorded, nor one of the operator's or a delegate's", async () => {
    const { work, item } = await asked();
    await answerDecision({ itemId: item.id, user: PERSON, optionId: "allow" });
    for (const kind of [null, "unknown", "operator", "delegate", "app"]) {
      getDb().prepare("UPDATE records SET json = json_set(json, '$.decision.answer.answeredByKind', ?) WHERE type = 'attention_item' AND id = ?").run(kind, item.id);
      expect(await openFor(work), String(kind)).toHaveLength(1);
    }
  });

  it("the operator may have it undone, but not allow it", async () => {
    const { work, item } = await asked();
    getDb().prepare("UPDATE records SET json = json_set(json, '$.kind', 'operator') WHERE type = 'user' AND id = 'u-admin'").run();
    expect(await answerDecision({ itemId: item.id, user: PERSON, optionId: "allow" })).toEqual({ ok: false, error: "forbidden" });
    expect(questions()).toHaveLength(1);
    expect(await answerDecision({ itemId: item.id, user: PERSON, optionId: "revert" })).toMatchObject({ ok: true });
    expect(await openFor(work)).toHaveLength(1);
  });

  it("a delegate answers nothing about work that waits before main, not even an undo", async () => {
    const { work, item } = await asked();
    getDb().prepare("UPDATE records SET json = json_set(json, '$.kind', 'delegate') WHERE type = 'user' AND id = 'u-admin'").run();
    for (const optionId of ["allow", "revert"]) expect(await answerDecision({ itemId: item.id, user: PERSON, optionId }), optionId).toEqual({ ok: false, error: "forbidden" });
    expect(questions()).toHaveLength(1);
    expect(await openFor(work)).toHaveLength(1);
  });

  it("not the operator's, whatever its account's record says", async () => {
    const { item } = await asked();
    admitOperator();
    const record = () => JSON.parse((getDb().prepare("SELECT json FROM records WHERE type = 'user' AND id = ?").get(OPERATOR_USER_ID) as { json: string }).json).kind;
    getDb().prepare("UPDATE records SET json = json_set(json, '$.kind', 'person') WHERE type = 'user' AND id = ?").run(OPERATOR_USER_ID);
    expect(record()).toBe("person");
    expect(getUserById(OPERATOR_USER_ID)!.kind).toBe("operator");
    expect(listUsers().find(({ id }) => id === OPERATOR_USER_ID)!.kind).toBe("operator");
    expect(await answerDecision({ itemId: item.id, user: { id: OPERATOR_USER_ID }, optionId: "allow" })).toEqual({ ok: false, error: "forbidden" });
    expect(updateUserRole(OPERATOR_USER_ID, "admin")).toBeUndefined();
  });

  it("an undo lets nothing happen: the same effect asks again", async () => {
    const { work, item } = await asked();
    expect(await answerDecision({ itemId: item.id, user: PERSON, optionId: "revert" })).toMatchObject({ ok: true });
    expect(await applyRequestedReverts(PROJECT, { mode: "real" })).toBeDefined();
    expect(await openFor(work)).toHaveLength(1);
    commit(work.folder, cap(20));
    commit(work.folder, { "lib/a.ts": "export const a = 5;\n" });
    expect(await openFor(work)).toEqual([]);
  });

  it("a change the app cannot read asks, whatever was said before", async () => {
    const work = finishedSession({ files: { "lib/a.ts": "export const a = 2;\n" } });
    const broken = async () => ({ status: 128, stdout: "" });
    expect(await openMustAsk({ id: work.id, projectId: PROJECT }, broken, { from: "a".repeat(40), to: "b".repeat(40) })).toMatchObject([{ key: "unread:change" }]);
    expect(await openMustAsk({ id: work.id, projectId: PROJECT }, broken, undefined)).toMatchObject([{ key: "unread:change" }]);
    // A yes to it is for this turn of the agent, or for these commits, only.
    const unread = async (change?: { from: string; to: string }) => (await openMustAsk({ id: work.id, projectId: PROJECT }, broken, change))[0].fingerprint;
    const first = await unread();
    const [from, to, next] = ["a", "b", "c"].map((digit) => digit.repeat(40));
    expect(await unread({ from, to })).not.toBe(await unread({ from, to: next }));
    endTurn(work.id);
    expect(await unread()).not.toBe(first);
    const cut = async (args: string[]) => (args.includes("diff-tree") ? { status: 0, stdout: `:100644 100644 ${"a".repeat(40)} ${"b".repeat(40)} M\0lib/a`, overflowed: false } : { status: 0, stdout: "" });
    expect(await openMustAsk({ id: work.id, projectId: PROJECT }, cut, { from: "a".repeat(40), to: "b".repeat(40) })).toMatchObject([{ key: "unread:change" }]);
  });
});

describe("who may accept work again after its merge was held", () => {
  const state = (patch: object) => ({ integrationState: { status: "awaiting_review" as const, attempts: 0, queuedAt: "", updatedAt: "", personMustAccept: true, reacceptanceRequired: true, ...patch } });

  it("a person only: the operator's yes does not lift a hold (decision 0053)", () => {
    const may = (patch: object, ...kind: [Parameters<typeof mayReaccept>[1]?]) => mayReaccept(state(patch), kind.length ? kind[0] : "operator");
    for (const patch of [{ holds: 1 }, { holds: 2 }, {}, { reacceptanceRequired: undefined }, { personMustAccept: undefined }]) {
      for (const kind of ["operator", "delegate", "app", "unknown", undefined] as const) expect(may(patch, kind), `${JSON.stringify(patch)} ${String(kind)}`).toBe(false);
      expect(may(patch, "person")).toBe(true);
    }
    // Work that was never held: any account's acceptance is its usual one.
    expect(mayReaccept({}, "operator")).toBe(true);
    expect(may({ personMustAccept: undefined, reacceptanceRequired: undefined })).toBe(true);
  });

  it("holds add up, with the owners who objected, and are kept when the work is queued again", () => {
    const first = heldAgain(undefined, ["a"]);
    expect(first).toEqual({ holds: 1, objectedOwnerIds: ["a"] });
    expect(heldAgain({ ...state({}).integrationState, ...first }, ["b", "a"])).toEqual({ holds: 2, objectedOwnerIds: ["a", "b"] });
    expect(heldAgain(state({}).integrationState)).toEqual({ objectedOwnerIds: [] });
    expect(keptHolds(state({ holds: 1, objectedOwnerIds: ["a"], message: "x" }).integrationState)).toEqual({ holds: 1, objectedOwnerIds: ["a"] });
    expect(keptHolds(undefined)).toEqual({});
  });

  it("not the operator where the work was held, nor where the question is about the list", () => {
    const { id } = finishedSession({ files: { "lib/a.ts": "export const a = 2;\n" } });
    patchSession(id, state({ holds: 1 }));
    const needs = (decision: object, kind: "operator" | "person" = "operator", option = "accept") => needsPersonToChoose({ decision: { action: { type: "accept_work", sessionId: id }, ruleId: "owner_review", ...decision } as never }, option, kind);
    expect(needs({})).toBe(true);
    expect(needs({ ruleId: "hard_stop:policy_change" })).toBe(true);
    expect(needs({}, "person")).toBe(false);
    expect(needs({ ruleId: "hard_stop:policy_change" }, "operator", "keep_going")).toBe(false);
    patchSession(id, { integrationState: undefined });
    expect(needs({})).toBe(false);
    expect(needs({ mustAsk: [{ key: "a" }] })).toBe(true);
    expect(needs({ ruleId: "hard_stop:policy_change" })).toBe(false);
  });
});

describe("how it reaches the owner", () => {
  it("as one group of questions for the day, each in plain words", async () => {
    repository({ ...cap(20), "lib/access-control.ts": "export const open = false;\n" });
    const works = [finishedSession({ files: cap(2000) }), finishedSession({ files: { "lib/access-control.ts": "export const open = true;\n" } })];
    for (const { id } of works) await evaluate(id);
    handOver();
    await runIntegration(PROJECT, { mode: "real", runner: runner(), owner: { oneShot: fakeOwners().oneShot }, startAgent: startAgent as never, push: vi.fn(() => ({ ok: false as const, errorCode: "git_failure" as const, errorDescription: "no pushes in tests" })) as never });
    await raiseMainDoorQuestions(new Date(), { mode: "real" });
    // One question for everything that waits, each group in plain words, with what yes and no do.
    const items = questions();
    expect(items).toHaveLength(1);
    const [item] = items;
    expect(item.decision!.batchId).toMatch(/:must-ask$/);
    expect(item.title).toBe("Your yes is needed: 2 changes wait before going live");
    for (const number of [1, 2]) expect(item.detail).toMatch(new RegExp(`${number}\\. What changes: .+\\.\\nWhat it does, as an owner describes it: .+\\n(?:> .+\\n)?(?:It came in .+\\n)?What could go wrong: .+\\.\\nWhat the owners think: .+\\n(?:> .+\\n)?(?:Before: .+\\n)?Recommended: .+\\.`));
    expect(item.detail).toMatch(/If you allow all, they may go ahead/);
    // Files, merges and sessions only in the details.
    expect(item.detail).not.toMatch(/fingerprint|must_ask|refs\/heads|lib\/|\bs-\d|[0-9a-f]{12}|rf\/integration/);
    expect(item.decision!.details).toContain("lib/access-control.ts");
    expect(item.decision!.options.map(({ id }) => id)).toEqual(["allow", "undo-0", "undo-1", "revert", "later"]);
  });

  /**
   * Finished work that waits for the owner, recorded as changing these areas; and what stops new work on others. Finished
   * work no longer asks this (decision 0062), but a question older code raised can still be open.
   */
  const wait = async (areas: string[], file = CAPS) => {
    const { id } = finishedSession({ files: file === CAPS ? cap(2000) : { [file]: 'db.exec("DELETE FROM records");\n' } });
    patchSession(id, { areas });
    const ask = async () => {
      const turn = getSessionById(id)!.agentTurn!;
      requestDecision({ projectId: PROJECT, dedupeKey: `accept:${id}:${turn.endedAt}`, title: "Needs your yes", question: "Accept it?", context: "", options: [{ id: "accept", label: "Accept", description: "Accept the work." }], ruleId: "must_ask:money", action: { type: "accept_work", sessionId: id }, mustAsk: [{ item: "money", key: `limit:${file}`, what: "A limit.", fingerprint: "f" }] });
    };
    return { id, ask };
  };
  const blocked = (...areas: string[]) => {
    const { id } = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "More work" });
    patchSession(id, { areas });
    return startBlocker(getSessionById(id)!) !== undefined;
  };

  it("without holding up other work, also where the app cannot tell what either changes", async () => {
    const work = await wait([UNKNOWN_AREA]);
    expect(blocked(UNKNOWN_AREA)).toBe(true);
    await work.ask();
    expect(questions()).toHaveLength(1);
    expect(blocked(UNKNOWN_AREA)).toBe(false);
    expect(blocked("components")).toBe(false);
  });

  it("without using up the places on a file several may change at once", async () => {
    const [area, limit] = [...SHAREABLE_AREAS][0];
    const works = [];
    for (let at = 0; at < limit; at += 1) works.push(await wait([area], `lib/x${at}.ts`));
    expect(blocked(area)).toBe(true);
    for (const work of works) await work.ask();
    expect(questions()).toHaveLength(limit);
    expect(blocked(area)).toBe(false);
  });

  it("while work on the same code waits with it", async () => {
    const work = await wait(["lib/autonomy"]);
    await work.ask();
    expect(blocked("lib/autonomy")).toBe(true);
    expect(blocked("lib/playbooks")).toBe(false);
  });
});

it("the checkout's files do not count, only what is committed", async () => {
  const work = finishedSession({ files: { "lib/a.ts": "export const a = 2;\n" } });
  writeFileSync(join(work.folder, CAPS), "export const DAILY_CAP_USD = 1;\n");
  expect(await openFor(work)).toEqual([]);
});
