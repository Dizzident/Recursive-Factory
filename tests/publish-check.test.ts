/**
 * One check before any push of completed work (point 1 of the review of batch 2): nothing is pushed while something a
 * push publishes has no person's yes for exactly the commit the app checked, whichever route completes or pushes the
 * work, and nobody is left untold. Real git; the push to GitHub is the test runtime's own (no network).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const startAgent = vi.hoisted(() => vi.fn(async (input: { sessionId: string }) => ({ ok: true as const, runtimeSessionId: `rs-${input.sessionId}`, alreadyRunning: false })));
vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/claude/one-shot", async (original) => ({ ...(await original<object>()), runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" })) }));
vi.mock("@/lib/claude/background-runtime", async (original) => ({ ...(await original<object>()), startAgentInBackground: startAgent }));

import { answerDecision } from "@/lib/autonomy/decisions";
import { evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import { checkThenPush, retryRefusedPushes } from "@/lib/autonomy/publish-check";
import { PUSH_BRANCH_MOVED } from "@/lib/git-network";
import { connectGithubForUserOrg, getParentRepositoryByProjectId, getSessionById, listAttentionItems, OPERATOR_USER_ID, pushSessionWork } from "@/lib/mock-db";
import { NOT_CHECKED_YET, recordPublishCheck, WAITS_FOR_YES } from "@/lib/must-ask/publish";
import { mergeYeses } from "@/lib/must-ask/spent";
import { transitionSession } from "@/lib/session-lifecycle";

import { PROJECT, setPolicy } from "./autonomy-helpers";
import { fakeOwners } from "./gate-conformance/owners";
import { admitOperator, commit, finishedSession, freshProject, git, repository, runner } from "./gate-conformance/repository";

const TOKEN = ["ghp", "q7Zt2LmX9vRb4KsW8nYc3HdJ6fGp5TgQ1xVa"].join("_");
const KEY = { "lib/config.ts": `export const GITHUB = "${TOKEN}";\n` };
const CLEAN = { "lib/a.ts": "export const a = 2;\n" };
const PERSON = { id: "u-admin" };

const head = (folder: string) => git(folder, "rev-parse", "HEAD");
const pushOf = (id: string) => getSessionById(id)!.branchPush;
const publishQuestions = (id: string) => listAttentionItems({ projectIds: [PROJECT] }).filter(({ decision }) => decision?.action.type === "record_only" && decision.action.topic === "publish" && decision.action.sessionId === id);
const retry = () => retryRefusedPushes({ runner: runner() });
/** Completed by a person from the session page, as `setStatusAction` does: no check of the app ran for it. */
const completed = (files: Record<string, string>) => {
  const work = finishedSession({ files });
  transitionSession(work.id, "completed", { actorUserId: PERSON.id });
  return work;
};

beforeEach(() => {
  freshProject();
  repository();
  const parent = getParentRepositoryByProjectId(PROJECT)!;
  connectGithubForUserOrg({ userId: PERSON.id, githubOrg: parent.githubOrg, accessToken: "token-admin" });
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("a push of completed work", () => {
  it("sends nothing the app has not checked, and says on the session what happens next", () => {
    const work = completed(CLEAN);
    expect(pushOf(work.id)).toMatchObject({ status: "skipped", reason: "unchecked", actorUserId: PERSON.id, message: NOT_CHECKED_YET });
    const push = vi.fn();
    expect(pushSessionWork(work.id, PERSON.id, push)).toMatchObject({ status: "skipped", reason: "unchecked" });
    expect(push).not.toHaveBeenCalled();
  });

  it("is checked by the app on its next pass and then pushed, at exactly the commit it checked", async () => {
    const work = completed(CLEAN);
    expect(await retry()).toEqual([work.id]);
    expect(getSessionById(work.id)!.publishCheck).toMatchObject({ commit: head(work.folder), effects: [] });
    expect(pushOf(work.id)).toMatchObject({ status: "pushed" });
    // Nothing is left to do on the next pass.
    expect(await retry()).toEqual([]);
  });

  it("sends only the commit it checked: a branch that moved on is checked again first", () => {
    const work = finishedSession({ files: CLEAN });
    recordPublishCheck(work.id, { commit: head(work.folder), from: head(work.folder), effects: [] });
    const sent = vi.fn((_input: { expectedCommit?: string }) => ({ ok: false as const, error: "git_failure" as const, errorDescription: PUSH_BRANCH_MOVED }));
    expect(pushSessionWork(work.id, PERSON.id, sent as never)).toMatchObject({ status: "skipped", reason: "unchecked", message: NOT_CHECKED_YET });
    expect(sent.mock.calls[0][0].expectedCommit).toBe(head(work.folder));
  });

  it("waits for a person's yes to what it publishes, asks for it, and pushes after the person's yes only", async () => {
    const work = completed(KEY);
    await retry();
    expect(pushOf(work.id)).toMatchObject({ status: "skipped", reason: "needs_yes", message: WAITS_FOR_YES });
    const [question] = publishQuestions(work.id);
    expect(question.decision!.mustAsk!.map(({ key }) => key)).toEqual(["secret:lib/config.ts"]);
    expect(question.decision!.action).toMatchObject({ commit: head(work.folder) });
    // Asked once, however many passes come.
    await retry();
    expect(publishQuestions(work.id)).toHaveLength(1);
    admitOperator();
    expect((await answerDecision({ itemId: question.id, user: { id: OPERATOR_USER_ID }, optionId: "allow" })).ok).toBe(false);
    expect(pushOf(work.id)).toMatchObject({ status: "skipped", reason: "needs_yes" });
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    expect(pushOf(work.id)).toMatchObject({ status: "pushed" });
  });

  it("never counts a yes to publish for a merge of the same commit", async () => {
    const work = completed(KEY);
    await retry();
    const [question] = publishQuestions(work.id);
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    const [effect] = question.decision!.mustAsk!;
    expect(mergeYeses(PROJECT, { sessionId: work.id, commit: head(work.folder) }, true).has(effect.fingerprint)).toBe(true);
    expect(mergeYeses(PROJECT, { sessionId: work.id, commit: head(work.folder), tree: "e".repeat(40), base: "b".repeat(40) }, true).has(effect.fingerprint)).toBe(false);
  });

  it("asks a person on the next pass where the push found something without a yes for its commit", async () => {
    const work = finishedSession({ files: KEY });
    // Accepted by an answer about another commit: the check stands, the yes does not count for it.
    const effect = { item: "credentials" as const, key: "secret:lib/config.ts", what: "A changed file would contain what looks like a real GitHub token.", fingerprint: "f".repeat(32), path: "lib/config.ts" };
    recordPublishCheck(work.id, { commit: head(work.folder), from: head(work.folder), effects: [effect] });
    transitionSession(work.id, "completed", { actorUserId: PERSON.id });
    expect(pushOf(work.id)).toMatchObject({ status: "skipped", reason: "needs_yes" });
    expect(publishQuestions(work.id)).toEqual([]);
    await retry();
    expect(publishQuestions(work.id).map(({ decision }) => decision!.mustAsk!.map(({ key }) => key))).toEqual([["secret:lib/config.ts"]]);
  });

  it("keeps it unpublished on that answer, and does not ask again for the same commit", async () => {
    const work = completed(KEY);
    await retry();
    const [question] = publishQuestions(work.id);
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "keep" })).ok).toBe(true);
    await retry();
    expect(pushOf(work.id)).toMatchObject({ status: "skipped", reason: "needs_yes" });
    expect(publishQuestions(work.id)).toHaveLength(1);
  });

  it("counts a yes for one commit only: the same secret at a later commit is asked again", async () => {
    const work = completed(KEY);
    await retry();
    const [first] = publishQuestions(work.id);
    expect((await answerDecision({ itemId: first.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    commit(work.folder, { "lib/b.ts": "export const b = 1;\n" });
    expect(await checkThenPush(work.id, PERSON.id, { runner: runner() })).toMatchObject({ status: "skipped", reason: "needs_yes" });
    expect(publishQuestions(work.id)).toHaveLength(2);
  });

  it("is checked before a person's Push branch too", async () => {
    const work = finishedSession({ files: KEY });
    transitionSession(work.id, "completed");
    expect(await checkThenPush(work.id, PERSON.id, { runner: runner() })).toMatchObject({ status: "skipped", reason: "needs_yes" });
    expect(publishQuestions(work.id)).toHaveLength(1);
  });
});

describe("the questions about finished work carry what accepting it publishes", () => {
  const evaluate = (id: string, check = runner()) => evaluateFinishedSession(id, { runner: check, owner: { oneShot: fakeOwners().oneShot, gitMode: "real" }, startAgent: startAgent as never, gitMode: "real" });

  it("accepted by the app itself, it is pushed at once: its own check of that commit was stored first", async () => {
    const work = finishedSession({ files: CLEAN });
    expect(await evaluate(work.id)).toMatchObject({ action: "accepted" });
    expect(getSessionById(work.id)!.publishCheck).toMatchObject({ commit: head(work.folder), effects: [] });
    expect(pushOf(work.id)).toMatchObject({ status: "pushed" });
  });

  it("when the policy asks anyway: only a person may accept, and the operator's accept is refused", async () => {
    setPolicy("balanced", { sessionAcceptance: "ask" });
    const work = finishedSession({ files: KEY });
    expect(await evaluate(work.id)).toMatchObject({ action: "asked" });
    const [question] = listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ decision }) => decision?.action.type === "accept_work");
    expect(question.decision!.mustAsk!.map(({ key }) => key)).toEqual(["secret:lib/config.ts"]);
    admitOperator();
    expect((await answerDecision({ itemId: question.id, user: { id: OPERATOR_USER_ID }, optionId: "accept" })).ok).toBe(false);
  });

  it("when the app could not check the work at all: what nobody read is the person's to publish", async () => {
    const work = finishedSession({ files: CLEAN });
    const broken = async () => {
      throw new Error("the checkout cannot be read");
    };
    expect(await evaluate(work.id, broken as never)).toMatchObject({ action: "asked" });
    const [question] = listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ decision }) => decision?.action.type === "accept_work");
    expect(question.decision!.mustAsk!.map(({ key }) => key)).toEqual(["unread:change"]);
    admitOperator();
    expect((await answerDecision({ itemId: question.id, user: { id: OPERATOR_USER_ID }, optionId: "accept" })).ok).toBe(false);
  });
});
