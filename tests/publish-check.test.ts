/**
 * One check before any push of completed work (point 1 of the review of batch 2): nothing is pushed while something a
 * push publishes has no person's yes for exactly the commit the app checked, whichever route completes or pushes the
 * work, and nobody is left untold. Real git; the push to GitHub is the test runtime's own (no network).
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const startAgent = vi.hoisted(() => vi.fn(async (input: { sessionId: string }) => ({ ok: true as const, runtimeSessionId: `rs-${input.sessionId}`, alreadyRunning: false })));
vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/claude/one-shot", async (original) => ({ ...(await original<object>()), runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" })) }));
vi.mock("@/lib/claude/background-runtime", async (original) => ({ ...(await original<object>()), startAgentInBackground: startAgent }));

import { answerDecision } from "@/lib/autonomy/decisions";
import { evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import { checkThenPush, retryRefusedPushes } from "@/lib/autonomy/publish-check";
import { PUSH_BRANCH_MOVED } from "@/lib/git-network";
import { connectGithubForUserOrg, deleteGithubConnection, inviteUser, getParentRepositoryByProjectId, getSessionById, listAttentionItems, listAutopilotAudit, OPERATOR_USER_ID, patchSession, pushSessionWork } from "@/lib/mock-db";
import { runAutopilotScan } from "@/lib/autonomy/autopilot";
import { CANNOT_CHECK, NOT_CHECKED_YET, recordPublishCheck, WAITS_FOR_YES } from "@/lib/must-ask/publish";
import { mergeYeses } from "@/lib/must-ask/spent";
import { mustAskEffects, type ChangedFile } from "@/lib/must-ask/effects";
import { diffHardStopPaths } from "@/lib/playbooks/owner-review";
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
const notices = (id: string) => listAttentionItems({ projectIds: [PROJECT] }).filter((item) => item.kind !== "decision" && item.link?.endsWith(`/sessions/${id}`));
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

  it("keeps it unpublished on that answer, says so and how to publish it later, and does not ask again for the same commit", async () => {
    const work = completed(KEY);
    await retry();
    const [question] = publishQuestions(work.id);
    const answer = await answerDecision({ itemId: question.id, user: PERSON, optionId: "keep" });
    expect(answer).toMatchObject({ ok: true, outcome: expect.stringMatching(/^Kept unpublished: nothing was pushed/) });
    expect(pushOf(work.id)).toMatchObject({ status: "skipped", reason: "kept" });
    await retry();
    expect(pushOf(work.id)).toMatchObject({ status: "skipped", reason: "kept" });
    expect(pushOf(work.id)!.message).toMatch(/chose to keep this work unpublished on \d{4}-\d{2}-\d{2}\. It stays unpublished\. To publish it later, press "Push branch"/);
    expect(pushOf(work.id)!.message).not.toBe(WAITS_FOR_YES);
    expect(publishQuestions(work.id)).toHaveLength(1);
    // "Push branch" pressed again asks anew.
    expect(await checkThenPush(work.id, PERSON.id, { runner: runner(), again: true })).toMatchObject({ status: "skipped", reason: "needs_yes" });
    expect(publishQuestions(work.id).filter(({ status }) => status === "open")).toHaveLength(1);
    expect(publishQuestions(work.id)).toHaveLength(2);
  });

  // Review of 06371662: a session completed again without a new commit keeps the person's answer for that commit.
  it("still keeps it unpublished when the session is completed again without a new commit, and asks nothing", async () => {
    const work = completed(KEY);
    await retry();
    const [question] = publishQuestions(work.id);
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "keep" })).ok).toBe(true);
    // As accepting the work again pushes it (lib/session-lifecycle.ts).
    expect(pushSessionWork(work.id, PERSON.id)).toMatchObject({ status: "skipped", reason: "kept" });
    expect(pushOf(work.id)!.message).toMatch(/chose to keep this work unpublished on/);
    // A record from before the answer held (as older code wrote it) is put right by the pass, which asks nothing.
    patchSession(work.id, { branchPush: { ...pushOf(work.id)!, reason: "needs_yes", message: WAITS_FOR_YES } });
    await retry();
    expect(pushOf(work.id)).toMatchObject({ status: "skipped", reason: "kept" });
    expect(publishQuestions(work.id)).toHaveLength(1);
    // A new commit asks again.
    commit(work.folder, { "lib/b.ts": "export const b = 1;\n" });
    await checkThenPush(work.id, PERSON.id, { runner: runner() });
    expect(pushOf(work.id)).toMatchObject({ status: "skipped", reason: "needs_yes" });
    expect(publishQuestions(work.id).filter(({ status }) => status === "open")).toHaveLength(1);
  });

  // Review of 6dbdf79e: closing the person's question for good is the person's to do.
  it("lets only a person keep it unpublished", async () => {
    const work = completed(KEY);
    await retry();
    const [question] = publishQuestions(work.id);
    admitOperator();
    expect((await answerDecision({ itemId: question.id, user: { id: OPERATOR_USER_ID }, optionId: "keep" })).ok).toBe(false);
    expect(publishQuestions(work.id)[0].status).toBe("open");
    expect(pushOf(work.id)).toMatchObject({ reason: "needs_yes" });
  });

  // Review of 6dbdf79e: the held merge allowed and made first, then "Publish it".
  it("pushes on a person's yes that comes after the work was merged", async () => {
    const work = completed(KEY);
    await retry();
    const [question] = publishQuestions(work.id);
    patchSession(work.id, { integrationState: { ...(getSessionById(work.id)!.integrationState ?? {}), status: "merged" } as never });
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    expect(pushOf(work.id)).toMatchObject({ status: "pushed" });
  });

  // Review of 6dbdf79e: the branch moved on after the check; the question about the older commit goes, with its reason.
  it("checks a newer commit of the branch again and withdraws the question about the older one", async () => {
    const work = completed(KEY);
    await retry();
    const old = head(work.folder);
    const [question] = publishQuestions(work.id);
    commit(work.folder, { "lib/config.ts": "export const GITHUB = process.env.GITHUB_TOKEN;\n" }, "Read the key from the environment");
    await retry();
    expect(publishQuestions(work.id).find(({ id }) => id === question.id)!.status).toBe("dismissed");
    expect(listAutopilotAudit(PROJECT, 50).some(({ ruleId, summary }) => ruleId === "publish_question_withdrawn" && summary.includes(old.slice(0, 12)) && summary.includes(head(work.folder).slice(0, 12)))).toBe(true);
    expect(getSessionById(work.id)!.publishCheck!.commit).toBe(head(work.folder));
    // The token is still in the history the push publishes: asked again, about the newer commit.
    const open = publishQuestions(work.id).filter(({ status }) => status === "open");
    expect(open.map(({ decision }) => (decision!.action as { commit: string }).commit)).toEqual([head(work.folder)]);
  });

  it("withdraws the question about the older commit when \"Push branch\" is pressed before the app's next pass (review of 2f2218d7)", async () => {
    const work = completed(KEY);
    await retry();
    const old = head(work.folder);
    const [question] = publishQuestions(work.id);
    commit(work.folder, { "lib/b.ts": "export const b = 1;\n" });
    await checkThenPush(work.id, PERSON.id, { runner: runner(), again: true });
    expect(publishQuestions(work.id).find(({ id }) => id === question.id)!.status).toBe("dismissed");
    expect(listAutopilotAudit(PROJECT, 50).some(({ ruleId, summary }) => ruleId === "publish_question_withdrawn" && summary.includes(old.slice(0, 12)))).toBe(true);
    // So "Keep it unpublished" on the older question no longer writes over what happens to the newer commit.
    const before = getSessionById(work.id)!.branchPush;
    expect(await answerDecision({ itemId: question.id, user: PERSON, optionId: "keep" })).toMatchObject({ alreadyAnswered: true });
    expect(getSessionById(work.id)!.branchPush).toEqual(before);
  });

  it("withdraws every open question about the older commit, also one asked again after Push branch", async () => {
    const work = completed(KEY);
    await retry();
    const old = head(work.folder);
    const [first] = publishQuestions(work.id);
    expect((await answerDecision({ itemId: first.id, user: PERSON, optionId: "keep" })).ok).toBe(true);
    await checkThenPush(work.id, PERSON.id, { runner: runner(), again: true });
    expect(publishQuestions(work.id).filter(({ status }) => status === "open")).toHaveLength(1);
    commit(work.folder, { "lib/b.ts": "export const b = 1;\n" });
    await retry();
    expect(publishQuestions(work.id).filter(({ status, decision }) => status === "open" && (decision!.action as { commit: string }).commit === old)).toEqual([]);
  });

  it("uses the connection of the account that asked for the push where the person who says yes has none", async () => {
    const work = completed(KEY);
    await retry();
    const [question] = publishQuestions(work.id);
    const other = inviteUser("second-person@example.com", "admin");
    expect((await answerDecision({ itemId: question.id, user: { id: other.id }, optionId: "allow" })).ok).toBe(true);
    expect(pushOf(work.id)).toMatchObject({ status: "pushed" });
  });

  it("tells a person in a notice where nobody's connection can push after their yes", async () => {
    const work = completed(KEY);
    await retry();
    const [question] = publishQuestions(work.id);
    deleteGithubConnection(PERSON.id, getParentRepositoryByProjectId(PROJECT)!.githubOrg);
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    expect(pushOf(work.id)).toMatchObject({ reason: "no_github_connection" });
    expect(notices(work.id).map(({ title }) => title)).toEqual([expect.stringContaining("no GitHub connection")]);
  });

  it("tells a person in a notice at the third pass that cannot tell which commit to check, and not before", async () => {
    const work = completed(CLEAN);
    const gone = runner({ gitFails: "rev-parse" });
    for (const pass of [1, 2]) {
      await retryRefusedPushes({ runner: gone });
      expect(notices(work.id), `pass ${pass}`).toEqual([]);
      expect(pushOf(work.id)).toMatchObject({ reason: "unchecked", tries: pass });
    }
    await retryRefusedPushes({ runner: gone });
    expect(notices(work.id)).toHaveLength(1);
    expect(pushOf(work.id)).toMatchObject({ reason: "unchecked", message: CANNOT_CHECK });
    await retryRefusedPushes({ runner: gone });
    expect(notices(work.id)).toHaveLength(1);
    // Once git can tell again, it is checked and pushed.
    await retry();
    expect(pushOf(work.id)).toMatchObject({ status: "pushed" });
  });

  it("is pushed by the periodic scan where it waited for the app's check", async () => {
    const work = completed(CLEAN);
    expect(pushOf(work.id)).toMatchObject({ reason: "unchecked" });
    await runAutopilotScan();
    expect(pushOf(work.id)).toMatchObject({ status: "pushed" });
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

  // Review of the join (publish-check.ts checkThenPush): only what a push publishes waits for it. A change on the rest of
  // the must-ask list (a protected file, a check script) is asked about at the merge or the deploy, not before the push.
  const ONLY_LATER: Record<string, string> = { "lib/autonomy/policy.ts": "export const MORE = true;\n", "package.json": '{"name":"x","scripts":{"test":"echo"}}\n' };
  for (const [file, text] of Object.entries(ONLY_LATER)) {
    it(`pushes a change to ${file} alone on the app's pass and raises no question about publishing it`, async () => {
      const work = completed({ [file]: text });
      await retry();
      expect(publishQuestions(work.id)).toEqual([]);
      expect(pushOf(work.id)).toMatchObject({ status: "pushed" });
    });

    it(`pushes a change to ${file} alone on "Push branch" and raises no question about publishing it`, async () => {
      const work = finishedSession({ files: { [file]: text } });
      transitionSession(work.id, "completed");
      expect(await checkThenPush(work.id, PERSON.id, { runner: runner() })).toMatchObject({ status: "pushed" });
      expect(publishQuestions(work.id)).toEqual([]);
    });
  }

  it("still waits for a secret and for what it could not read, also beside a protected file, and asks only about those", async () => {
    const lines = "some words of a document\n".repeat(400_000);
    const work = finishedSession({ files: { ...KEY, "docs/huge.md": lines, ...ONLY_LATER } });
    transitionSession(work.id, "completed");
    expect(await checkThenPush(work.id, PERSON.id, { runner: runner() })).toMatchObject({ status: "skipped", reason: "needs_yes", message: WAITS_FOR_YES });
    const [question] = publishQuestions(work.id);
    expect(question.decision!.mustAsk!.map(({ key }) => key).sort()).toEqual(["secret:lib/config.ts", "unread:docs/huge.md"]);
    await retry();
    expect(pushOf(work.id)).toMatchObject({ status: "skipped", reason: "needs_yes" });
    expect(publishQuestions(work.id)).toHaveLength(1);
  });

  it("says the truth when a person keeps it unpublished after its push got through: nothing is taken back and the push stays on record", async () => {
    const work = completed(KEY);
    await retry();
    const [question] = publishQuestions(work.id);
    // Pushed another way, at exactly the commit the app checked, before the person answers the question.
    patchSession(work.id, { branchPush: { status: "pushed", branch: work.branch, commits: 1, message: `Pushed 1 commit to ${work.branch}.`, at: new Date(Date.now() + 1000).toISOString() } });
    const pushed = pushOf(work.id)!;
    const answer = await answerDecision({ itemId: question.id, user: PERSON, optionId: "keep" });
    expect(answer.ok).toBe(true);
    expect(JSON.stringify(answer)).toMatch(/Already on GitHub: this commit was pushed before your answer/);
    expect(JSON.stringify(answer)).not.toMatch(/nothing was pushed/i);
    expect(pushOf(work.id)).toEqual(pushed);
    expect(listAutopilotAudit(PROJECT, 50).some(({ ruleId }) => ruleId === "publish_kept_after_push")).toBe(true);
  });

  it("still keeps a commit unpublished where the push that got through was of an earlier commit", async () => {
    const work = completed(CLEAN);
    await retry();
    expect(pushOf(work.id)).toMatchObject({ status: "pushed" });
    commit(work.folder, KEY);
    expect(await checkThenPush(work.id, PERSON.id, { runner: runner() })).toMatchObject({ status: "skipped", reason: "needs_yes" });
    const [question] = publishQuestions(work.id);
    // A record of the earlier push left on the session (as when the push of the newer commit could not be recorded), or a
    // check that moved on to another commit, says nothing about the commit asked about.
    const check = getSessionById(work.id)!.publishCheck!;
    patchSession(work.id, { branchPush: { status: "pushed", branch: work.branch, commits: 1, message: "Pushed 1 commit.", at: new Date(Date.parse(check.at) - 1000).toISOString() } });
    expect(JSON.stringify(await answerDecision({ itemId: question.id, user: PERSON, optionId: "keep" }))).toMatch(/Kept unpublished/);
    expect(pushOf(work.id)).toMatchObject({ status: "skipped", reason: "kept" });
    expect(await checkThenPush(work.id, PERSON.id, { runner: runner(), again: true })).toMatchObject({ status: "skipped", reason: "needs_yes" });
    const [again] = publishQuestions(work.id).filter(({ status }) => status === "open");
    patchSession(work.id, { publishCheck: { ...check, commit: "c".repeat(40) }, branchPush: { status: "pushed", branch: work.branch, commits: 1, message: "Pushed 1 commit.", at: new Date(Date.parse(check.at) + 60_000).toISOString() } });
    expect(JSON.stringify(await answerDecision({ itemId: again.id, user: PERSON, optionId: "keep" }))).toMatch(/Kept unpublished/);
    expect(pushOf(work.id)).toMatchObject({ status: "skipped", reason: "kept" });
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

  // Review of 6dbdf79e: the question asked before the app could check the work claims nothing about publishing; the push
  // that accepting it starts is refused until the app has checked that version.
  it("when the app could not check the work at all: accepting it publishes nothing the app has not checked", async () => {
    const work = finishedSession({ files: CLEAN });
    const broken = async () => {
      throw new Error("the checkout cannot be read");
    };
    expect(await evaluate(work.id, broken as never)).toMatchObject({ action: "asked" });
    const [question] = listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ decision }) => decision?.action.type === "accept_work");
    expect(question.decision!.mustAsk).toBeUndefined();
    expect(question.detail).not.toMatch(/publish/i);
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "accept" })).ok).toBe(true);
    expect(pushOf(work.id)).toMatchObject({ status: "skipped", reason: "unchecked", message: NOT_CHECKED_YET });
  });
});

// Review of 6dbdf79e: taking the check out again needs a person, whichever of its two files is changed.
describe("the check before a push cannot be taken out without a person", () => {
  const root = resolve(__dirname, "..");
  const text = (path: string) => readFileSync(join(root, path), "utf8");
  const changed = (path: string, from: string, to: string): ChangedFile => {
    const before = text(path);
    expect(before.split(from)).toHaveLength(2);
    return { path, before: { mode: "100644", id: "a".repeat(40), text: before }, after: { mode: "100644", id: "b".repeat(40), text: before.replace(from, to) } };
  };

  it("in the code that refuses the push", () => {
    const effects = mustAskEffects([changed("lib/mock-db.ts", `if ("refused" in allowed) {`, `if (false) {`)]);
    expect(effects.map(({ key }) => key)).toContainEqual(expect.stringMatching(/pushSessionWork/));
  });

  it("in the code that checks and asks", () => {
    expect(diffHardStopPaths(["lib/autonomy/publish-check.ts"])).toEqual(["lib/autonomy/publish-check.ts"]);
    expect(mustAskEffects([changed("lib/must-ask/publish.ts", "if (openAtPush(session).length)", "if (Math.random() > 2)")]).map(({ item }) => item)).toContain("rules");
  });
});
