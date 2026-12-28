/**
 * The door to main (B8, decision 0062), with real git: which commit of rf/integration may go to main and be deployed, the
 * daily question about what waits there, whose yes counts, and the undo of what the owner rejects. Faked: Claude runs.
 *
 * This file: the exact undo of a no that cannot be taken out alone. Which commit may go to main: tests/must-ask-main-door.test.ts; the day's question and whose yes counts: tests/must-ask-main-door-asked.test.ts.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/claude/one-shot", async (original) => ({ ...(await original<object>()), runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" })) }));

import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { answerDecision, requestDecision } from "@/lib/autonomy/decisions";
import { createImprovementTaskFromPlaybook, listImprovementTasks as listTasks } from "@/lib/mock-db";
import { endNo, newerNo, readRefused, updateRefused, writeNo } from "@/lib/must-ask/held-noes";
import { answerDecisionItem, autopilotActorUserId, connectGithubForUser, createAttentionItem, createSession, getParentRepositoryByProjectId, getAttentionItem, getSessionById, listAttentionItems, listAutopilotAudit, mainDoorRevertsKey, OPERATOR_USER_ID, patchSession, readMetadataValue, updateImprovementTaskStatus, writeMetadataValue } from "@/lib/mock-db";
import { defaultCheckoutRunner } from "@/lib/autonomy/finished-work";
import { HOLDS_REFUSED, undoForNo, answerRefusedUndo, applyRequestedReverts, refusalWorkOpen, undoRefusedOnLine, yesEndsNoes, REVERTED_RULE } from "@/lib/must-ask/main-door";
import { runIntegration } from "@/lib/integration";
import { getProjectIntegrationState, saveProjectIntegrationState } from "@/lib/integration-state";
import { integrationWorktreePath } from "@/lib/git-worktrees";
import { getSystemSettings } from "@/lib/mock-db";
import type { AttentionItem } from "@/lib/types";
import { PROJECT } from "./autonomy-helpers";
import { admitOperator, commit, defaultBranch, git, integrationTip, moveIntegration, shared } from "./gate-conformance/repository";
import { PERSON, main, appMerge, finished, treeOf, door, ask, fileAt, startEachTestWithTheDoorRepository } from "./must-ask-main-door-helpers";

startEachTestWithTheDoorRepository();

// The lead operator session's rule after the review of dca3858e (decision 0066, "One rule for every no"): a no whose
// own undo clashes with later work is undone exactly, with every later step on the same files, never by an agent, and
// a person decides where other finished work comes out with it; the person is always asked where there is no undo.
describe("the exact undo of a no that cannot be taken out alone", () => {
  const SHARED = "lib/shared.ts";
  const REFUSED = "lib/refused.ts";
  const questions = (status: AttentionItem["status"] = "open") => listAttentionItems({ projectIds: [PROJECT] }).filter((item) => item.status === status && item.decision?.action.type === "record_only" && item.decision.action.topic === "refused_undo");
  const requests = () => JSON.parse(readMetadataValue(mainDoorRevertsKey(PROJECT)) ?? "[]") as Array<{ noOf?: object; agentTasks?: string[] }>;
  const passing = { mode: "real" as const, check: async () => true };
  const tip = () => integrationTip()!;
  /** A refused merge, then a later app merge of another session on the same file, with a task of its own. */
  function refusedThenLater() {
    const refused = appMerge({ [SHARED]: "export const shared = 1;\n", [REFUSED]: "export const refused = 1;\n" }, { asMerge: true });
    const later = appMerge({ [SHARED]: "export const shared = 2;\n" }, { asMerge: true });
    const task = createImprovementTaskFromPlaybook({ projectId: PROJECT, title: "Make the shared value two", detail: "Two is right.", recommendation: "Set it to two.", sourceSessionId: "app" })!;
    patchSession(later.id, { dispatchedTaskIds: [task.id] });
    writeNo(PROJECT, { sessionId: refused.id, commit: refused.work, choice: "keep_out", decisionId: "d-refused", at: new Date(Date.now() - 60_000).toISOString(), by: PERSON.id });
    endNo(PROJECT, refused.id, refused.work);
    undoRefusedOnLine(PROJECT, "real");
    expect(requests()).toEqual([expect.objectContaining({ noOf: { sessionId: refused.id, commit: refused.work } })]);
    return { refused, later, task };
  }

  it("asks one question naming the other work, takes both out exactly on the person's yes, files that work anew, and lets main go on", async () => {
    const { refused, later } = refusedThenLater();
    const before = tip();
    expect((await door(before)).allowed).toBe(false);
    expect(await applyRequestedReverts(PROJECT, passing)).toBeUndefined();
    expect(tip()).toBe(before);
    const [question] = questions();
    expect(question.title).toBe("A change you said no to cannot be taken out alone");
    expect(question.detail).toContain("The change you said no to cannot be taken out alone, because later work changed the same files.");
    expect(question.detail).toContain("1 later change would come out with it:\n- Make the shared value two");
    expect(question.decision!.options.map(({ id }) => id)).toEqual(["take_out", "allow", "later"]);
    expect(question.decision!.action).toMatchObject({ steps: [refused.commit, later.commit] });
    // Never an agent: no task was given, and nothing is asked twice.
    expect(requests()[0]!.agentTasks).toBeUndefined();
    await applyRequestedReverts(PROJECT, passing);
    expect(questions()).toHaveLength(1);
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "take_out" })).ok).toBe(true);
    const undone = (await applyRequestedReverts(PROJECT, passing))!;
    expect(fileAt(undone, SHARED)).toBeUndefined();
    expect(fileAt(undone, REFUSED)).toBeUndefined();
    expect(requests()).toEqual([]);
    // Once the undo stands, the other work is told and filed anew without the refused part.
    undoRefusedOnLine(PROJECT, "real");
    const taken = getSessionById(later.id)!.integrationState!.takenOut!;
    expect(taken).toMatchObject({ refused: { sessionId: refused.id, commit: refused.work } });
    expect(listTasks("all").find(({ id }) => id === taken.taskId)!.description).toContain("Make the shared value two");
    expect(await door(undone)).toMatchObject({ allowed: true });
  });

  it("lets the change in after all on the person's answer, with nothing taken out, and main goes on", async () => {
    refusedThenLater();
    await applyRequestedReverts(PROJECT, passing);
    const [question] = questions();
    const said = await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" });
    expect((said as { outcome?: string }).outcome).toContain("That change is no longer refused. It goes live with the rest once nothing else holds it.");
    expect(readRefused(PROJECT)).toEqual([]);
    const at = tip();
    expect(await applyRequestedReverts(PROJECT, passing)).toBeUndefined();
    expect(requests()).toEqual([]);
    expect(fileAt(tip(), REFUSED)).toBe("export const refused = 1;");
    expect(await door(at)).toMatchObject({ allowed: true });
  });

  it("counts only a person's answer, and an answer of the operator does not use up the person's day; a person's Not now does", async () => {
    admitOperator();
    refusedThenLater();
    await applyRequestedReverts(PROJECT, passing);
    const [first] = questions();
    const stored = answerDecisionItem(first.id, { optionId: "take_out", answeredByUserId: OPERATOR_USER_ID, answeredAt: new Date().toISOString() })!;
    for (const optionId of ["take_out", "allow"]) {
      expect(answerRefusedUndo({ ...stored, decision: { ...stored.decision!, answer: { ...stored.decision!.answer!, optionId } } }, optionId, "real")).toContain("Only a person's answer counts");
    }
    const at = tip();
    expect(await applyRequestedReverts(PROJECT, passing)).toBeUndefined();
    expect(tip()).toBe(at);
    expect(readRefused(PROJECT)).toHaveLength(1);
    // Asked again at once.
    const [second] = questions();
    expect(second.id).not.toBe(first.id);
    expect((await answerDecision({ itemId: second.id, user: PERSON, optionId: "later" })).ok).toBe(true);
    await applyRequestedReverts(PROJECT, passing);
    expect(questions()).toEqual([]);
  });

  it("grows to every step since the refused one where the project's checks fail on the exact set, checks that too, and says so", async () => {
    const { refused, later } = refusedThenLater();
    const third = appMerge({ "lib/third.ts": "export const third = 1;\n" }, { asMerge: true });
    let checked = 0;
    // The exact set fails its checks, every step since the refused one passes them.
    const check = async () => ((checked += 1), checked > 1);
    await applyRequestedReverts(PROJECT, { mode: "real", check });
    expect(checked).toBe(2);
    const [question] = questions();
    expect(question.detail).toContain("Taking out less did not pass the project's checks; this take-out passes them.");
    expect((question.decision!.action as { steps: string[] }).steps).toEqual([refused.commit, expect.any(String), third.commit]);
    expect(question.detail).toContain("2 later changes would come out with it");
    await answerDecision({ itemId: question.id, user: PERSON, optionId: "take_out" });
    const undone = (await applyRequestedReverts(PROJECT, { mode: "real", check }))!;
    // The version before the refused step; the checks are not run again for the same set and tip.
    expect(treeOf(undone)).toBe(treeOf(`${refused.commit}^1`));
    expect(checked).toBe(2);
    // Each piece of work reads why it came out, true for it (the review of fddc1633).
    undoRefusedOnLine(PROJECT, "real");
    expect(getSessionById(later.id)!.integrationState!.message).toContain("because it changed the same files.");
    expect(getSessionById(third.id)!.integrationState!.message).toContain("because taking out less did not pass the project's checks.");
  });

  it("checks the undo of the refused step alone too, and asks the person with no undo where every take-out fails its checks (E1)", async () => {
    const refused = appMerge({ [REFUSED]: "export const refused = 1;\n" }, { asMerge: true });
    writeNo(PROJECT, { sessionId: refused.id, commit: refused.work, choice: "keep_out", decisionId: "d-refused", at: new Date(Date.now() - 60_000).toISOString(), by: PERSON.id });
    endNo(PROJECT, refused.id, refused.work);
    undoRefusedOnLine(PROJECT, "real");
    const at = tip();
    const seen: string[] = [];
    expect(await applyRequestedReverts(PROJECT, { mode: "real", check: async (commit) => (seen.push(commit), false) })).toBeUndefined();
    expect(seen).toHaveLength(1);
    expect(tip()).toBe(at);
    const [question] = questions();
    expect(question.decision!.options.map(({ id }) => id)).toEqual(["allow", "later"]);
    expect(question.detail).toContain("would leave a version of the project that does not pass the project's checks");
    expect(listAttentionItems({ projectIds: [PROJECT] }).filter(({ title }) => title === "Work that must not go live needs the operator to take it out")).toHaveLength(1);
    // The failed result counts only while the wait after it lasts (G1 of the review of fddc1633): meanwhile nothing is
    // checked and the question stays; then the undo is checked again.
    expect(requests()).toEqual([expect.objectContaining({ checkTries: { count: 1, at: expect.any(String) } })]);
    await applyRequestedReverts(PROJECT, { mode: "real", check: async (commit) => (seen.push(commit), true) });
    expect(seen).toHaveLength(1);
    expect(questions().map(({ id }) => id)).toEqual([question.id]);
    writeMetadataValue(mainDoorRevertsKey(PROJECT), JSON.stringify(requests().map((entry) => ({ ...entry, checkTries: { count: 1, at: new Date(Date.now() - 2 * 3_600_000).toISOString() } }))));
    // Where it passes, it lands; the checks ran on exactly the commit that landed, and the question goes.
    const undone = await applyRequestedReverts(PROJECT, { mode: "real", check: async (commit) => (seen.push(commit), true) });
    expect(undone).toBe(seen.at(-1));
    expect(fileAt(undone!, REFUSED)).toBeUndefined();
    expect(questions()).toEqual([]);
    // The operator's one-time notice closes with it (the review of aedbc2cc).
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ title }) => title === "Work that must not go live needs the operator to take it out")).toEqual([]);
  });

  describe("the operator's notice that a change must be taken out closes once its no ends (the last look at 68f567bb)", () => {
    const NOTICE = "Work that must not go live needs the operator to take it out";
    const notices = () => listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ title }) => title === NOTICE);
    /** A refused merge whose every undo fails the project's checks: the person is asked with "Let the change in after all", and the operator is told. */
    async function noUndo() {
      const refused = appMerge({ [REFUSED]: "export const refused = 1;\n" }, { asMerge: true });
      writeNo(PROJECT, { sessionId: refused.id, commit: refused.work, choice: "keep_out", decisionId: "d-refused", at: new Date(Date.now() - 60_000).toISOString(), by: PERSON.id });
      endNo(PROJECT, refused.id, refused.work);
      undoRefusedOnLine(PROJECT, "real");
      await applyRequestedReverts(PROJECT, { mode: "real", check: async () => false });
      const [question] = questions();
      expect(question.decision!.options.map(({ id }) => id)).toEqual(["allow", "later"]);
      expect(notices()).toHaveLength(1);
      return { refused, question };
    }

    it("at \"Let the change in after all\", also the notice of an older no to the same change, and no other change's", async () => {
      const { refused, question } = await noUndo();
      // An older no's notice, whose key carries the time of that no, and a notice about another change.
      createAttentionItem({ projectId: PROJECT, severity: "warning", title: NOTICE, detail: "An older no to the same change.", key: `refused-no-undo/${refused.id}/${refused.work.slice(0, 12)}-00000000` });
      createAttentionItem({ projectId: PROJECT, severity: "warning", title: NOTICE, detail: "Another change.", key: `refused-no-undo/${refused.id}/${"0".repeat(12)}-00000000` });
      expect(notices()).toHaveLength(3);
      const said = await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" });
      expect(said).toMatchObject({ ok: true, outcome: expect.stringContaining("That change is no longer refused.") });
      expect(notices().map(({ detail }) => detail)).toEqual(["Another change."]);
    });

    it("at the next run after another yes ended the no", async () => {
      const { refused } = await noUndo();
      expect(yesEndsNoes(PROJECT, refused.id, refused.work, new Date().toISOString(), "real")).toHaveLength(1);
      await applyRequestedReverts(PROJECT, passing);
      expect(requests()).toEqual([]);
      expect(notices()).toEqual([]);
    });
  });

  it("runs the project's checks on the undo in the integration worktree, inside the integration worker", async () => {
    refusedThenLater();
    const scripts: string[] = [];
    const checks = (failing?: "test") => async (input: { command: string; args: string[] }) => {
      if (input.command === "git") return defaultCheckoutRunner(input as never);
      scripts.push(input.args.at(-1)!);
      return { status: input.args.at(-1) === failing ? 1 : 0, stdout: "", stderr: "", timedOut: false };
    };
    await runIntegration(PROJECT, { mode: "real", runner: checks("test") as never, push: vi.fn(() => ({ ok: false as const, errorCode: "git_failure" as const, errorDescription: "no pushes in tests" })) as never });
    expect(scripts).toEqual(expect.arrayContaining(["typecheck", "test"]));
    const [question] = questions();
    expect(question.detail).toContain("does not pass the project's checks");
    // The worktree is back on rf/integration.
    expect(git(integrationWorktreePath(getSystemSettings().sourceCodeRoot, PROJECT), "rev-parse", "HEAD")).toBe(tip());
  });

  it("makes an undo asked for by an earlier answer the no's own, so that it goes to the person and never to an agent", async () => {
    const refused = appMerge({ [SHARED]: "export const shared = 1;\n", [REFUSED]: "export const refused = 1;\n" }, { asMerge: true });
    appMerge({ [SHARED]: "export const shared = 2;\n" }, { asMerge: true });
    writeMetadataValue(mainDoorRevertsKey(PROJECT), JSON.stringify([{ decisionId: "d-earlier", group: 0, files: [REFUSED, SHARED], culprits: [refused.commit], fingerprints: [], what: ["A change."], tries: 0 }]));
    writeNo(PROJECT, { sessionId: refused.id, commit: refused.work, choice: "keep_out", decisionId: "d-refused", at: new Date(Date.now() - 60_000).toISOString(), by: PERSON.id });
    endNo(PROJECT, refused.id, refused.work);
    undoRefusedOnLine(PROJECT, "real");
    expect(requests()).toEqual([expect.objectContaining({ decisionId: "d-earlier", noOf: { sessionId: refused.id, commit: refused.work } })]);
    for (let run = 0; run < 3; run += 1) await applyRequestedReverts(PROJECT, passing);
    expect(requests()[0]!.agentTasks).toBeUndefined();
    expect(questions()).toHaveLength(1);
  });

  it("names the first ten pieces of work by their titles, then how many more", async () => {
    const refused = appMerge({ [SHARED]: "export const shared = 0;\n" }, { asMerge: true });
    for (let n = 1; n <= 12; n += 1) {
      const later = appMerge({ [SHARED]: `export const shared = ${n};\n` }, { asMerge: true });
      const task = createImprovementTaskFromPlaybook({ projectId: PROJECT, title: `Work number ${n}`, detail: "d", recommendation: "r", sourceSessionId: "app" })!;
      patchSession(later.id, { dispatchedTaskIds: [task.id] });
    }
    writeNo(PROJECT, { sessionId: refused.id, commit: refused.work, choice: "keep_out", decisionId: "d-refused", at: new Date(Date.now() - 60_000).toISOString(), by: PERSON.id });
    endNo(PROJECT, refused.id, refused.work);
    undoRefusedOnLine(PROJECT, "real");
    await applyRequestedReverts(PROJECT, passing);
    const [question] = questions();
    expect(question.detail).toContain("12 later changes would come out with it:");
    expect(question.detail).toContain("- Work number 10\n- and 2 more");
    expect(question.detail).not.toContain("Work number 11");
  });

  it("asks again when the work that would come out changed after the question", async () => {
    const { refused, later } = refusedThenLater();
    await applyRequestedReverts(PROJECT, passing);
    const [old] = questions();
    const more = appMerge({ [SHARED]: "export const shared = 3;\n" }, { asMerge: true });
    await answerDecision({ itemId: old.id, user: PERSON, optionId: "take_out" });
    const at = tip();
    expect(await applyRequestedReverts(PROJECT, passing)).toBeUndefined();
    expect(tip()).toBe(at);
    const [fresh] = questions();
    expect(fresh.id).not.toBe(old.id);
    expect(fresh.decision!.action).toMatchObject({ steps: [refused.commit, later.commit, more.commit] });
  });

  it("asks the person also where the app cannot take it out, offers only Let in and Not now, and tells the operator beside it", async () => {
    const refused = appMerge({ [SHARED]: "export const shared = 1;\n" }, { asMerge: true });
    moveIntegration({ [SHARED]: "export const shared = 9;\n" });
    writeNo(PROJECT, { sessionId: refused.id, commit: refused.work, choice: "keep_out", decisionId: "d-refused", at: new Date(Date.now() - 60_000).toISOString(), by: PERSON.id });
    endNo(PROJECT, refused.id, refused.work);
    undoRefusedOnLine(PROJECT, "real");
    await applyRequestedReverts(PROJECT, passing);
    const [question] = questions();
    expect(question.decision!.options.map(({ id }) => id)).toEqual(["allow", "later"]);
    expect(question.detail).toContain("cannot be taken out by the app: a change on the shared version of the project was not made by the app");
    expect(listAttentionItems({ projectIds: [PROJECT] }).filter(({ title }) => title === "Work that must not go live needs the operator to take it out")).toHaveLength(1);
    expect(refusalWorkOpen(PROJECT, tip(), "real")).toBe(true);
    await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" });
    await applyRequestedReverts(PROJECT, passing);
    expect(requests()).toEqual([]);
    expect(readRefused(PROJECT)).toEqual([]);
  });

  it("counts as under way only the work for the refusals the commit holds (L-b)", async () => {
    const one = appMerge({ "lib/one.ts": "export const one = 1;\n" }, { asMerge: true });
    const two = appMerge({ "lib/two.ts": "export const two = 1;\n" }, { asMerge: true });
    for (const [work, id] of [[one, "d-one"], [two, "d-two"]] as const) {
      writeNo(PROJECT, { sessionId: work.id, commit: work.work, choice: "keep_out", decisionId: id, at: new Date(Date.now() - 60_000).toISOString(), by: PERSON.id });
      endNo(PROJECT, work.id, work.work);
    }
    undoRefusedOnLine(PROJECT, "real");
    expect(requests()).toHaveLength(2);
    expect(refusalWorkOpen(PROJECT, tip(), "real")).toBe(true);
    // Only the second one's undo is under way: the tip holds the first too, which nothing takes out.
    const filed = requests();
    const of = (work: { work: string }) => filed.filter((entry) => (entry.noOf as { commit: string }).commit === work.work);
    writeMetadataValue(mainDoorRevertsKey(PROJECT), JSON.stringify(of(two)));
    expect(refusalWorkOpen(PROJECT, tip(), "real")).toBe(false);
    expect(refusalWorkOpen(PROJECT, one.commit, "real")).toBe(false);
    // Only the first one's undo is under way: a commit that holds only the first counts as under way, the tip does not.
    writeMetadataValue(mainDoorRevertsKey(PROJECT), JSON.stringify(of(one)));
    expect(refusalWorkOpen(PROJECT, one.commit, "real")).toBe(true);
    expect(refusalWorkOpen(PROJECT, tip(), "real")).toBe(false);
  });

  it("keeps a refusal a person's later yes ended as a short record, so that an older no carried out later does not bring it back (L-a)", async () => {
    const work = appMerge({ "lib/one.ts": "export const one = 1;\n" }, { asMerge: true });
    const at = (ms: number) => new Date(Date.parse("2026-12-27T10:00:00.000Z") + ms).toISOString();
    expect(writeNo(PROJECT, { sessionId: work.id, commit: work.work, choice: "keep_out", decisionId: "d-1", at: at(0), by: PERSON.id })).toBe(true);
    expect(yesEndsNoes(PROJECT, work.id, work.work, at(2000), "real")).toHaveLength(1);
    expect(readRefused(PROJECT)).toEqual([]);
    // An older no of another question, carried out after the yes: not written, and it counts as overtaken.
    expect(newerNo(PROJECT, { sessionId: work.id, commit: work.work, at: at(1000), decisionId: "d-2" })).toBe(true);
    expect(writeNo(PROJECT, { sessionId: work.id, commit: work.work, choice: "keep_out", decisionId: "d-2", at: at(1000), by: PERSON.id })).toBe(false);
    expect(readRefused(PROJECT)).toEqual([]);
    // A no given after the yes stands.
    expect(writeNo(PROJECT, { sessionId: work.id, commit: work.work, choice: "keep_out", decisionId: "d-3", at: at(3000), by: PERSON.id })).toBe(true);
    expect(readRefused(PROJECT)).toEqual([expect.objectContaining({ decisionId: "d-3" })]);
  });

  it("asks the person where later work put the refused step's files back, which never ends the refusal by itself, and \"Yes, the change stays out\" ends the wait (G1)", async () => {
    const refused = appMerge({ [REFUSED]: "export const refused = 1;\n" }, { asMerge: true });
    appMerge({ [REFUSED]: null }, { asMerge: true });
    writeNo(PROJECT, { sessionId: refused.id, commit: refused.work, choice: "keep_out", decisionId: "d-refused", at: new Date(Date.now() - 60_000).toISOString(), by: PERSON.id });
    endNo(PROJECT, refused.id, refused.work);
    undoRefusedOnLine(PROJECT, "real");
    const at = tip();
    for (let run = 0; run < 2; run += 1) await applyRequestedReverts(PROJECT, passing);
    expect(tip()).toBe(at);
    const [question] = questions();
    expect(questions()).toHaveLength(1);
    expect(question.decision!.options.map(({ id }) => id)).toEqual(["stays_out", "allow", "later"]);
    expect(question.detail).toContain("Every file this change touched is back as it was before it.");
    expect(question.detail).not.toMatch(/cannot be taken out|Until it is out|take it out/);
    // Nothing has to come out, so the operator is not told to take it out.
    expect(listAttentionItems({ projectIds: [PROJECT] }).filter(({ title }) => title === "Work that must not go live needs the operator to take it out")).toEqual([]);
    expect(requests()).toHaveLength(1);
    expect((await door(at)).reasons).toContain(HOLDS_REFUSED);
    // Only a person's answer counts.
    const byOperator = { ...question, decision: { ...question.decision!, answer: { optionId: "stays_out", answeredByUserId: OPERATOR_USER_ID, answeredAt: new Date().toISOString() } } };
    expect(answerRefusedUndo(byOperator, "stays_out", "real")).toContain("Only a person's answer counts");
    expect(readRefused(PROJECT)[0]!.undoneBy).toBeUndefined();
    answerDecisionItem(question.id, { optionId: "stays_out", answeredByUserId: PERSON.id, answeredAt: new Date().toISOString() });
    expect(answerRefusedUndo(getAttentionItem(question.id)!, "stays_out", "real")).toContain("Your answer is saved. At its next run the app looks again");
    expect(readRefused(PROJECT)[0]!.undoneBy).toBeUndefined();
    // Carried out by the next run, which looks at the files again: the refusal stays, resting on the tip looked at now.
    await applyRequestedReverts(PROJECT, passing);
    expect(readRefused(PROJECT)).toEqual([expect.objectContaining({ sessionId: refused.id, undoneBy: at, restsOn: { from: refused.commit, to: at } })]);
    expect(requests()).toEqual([]);
    expect((await door(at)).reasons).not.toContain(HOLDS_REFUSED);
  });

  describe("\"Yes, the change stays out\" rests on the work that put the files back (S1 of the review of aedbc2cc)", () => {
    /** A refused step, later app work that puts its files back, and the person's question about it. */
    async function filesBack(options: { middle?: boolean } = {}) {
      const refused = appMerge({ [REFUSED]: "export const refused = 1;\n" }, { asMerge: true });
      // Between them, where asked: other work on the refused step's file.
      const middle = options.middle ? appMerge({ [REFUSED]: "export const refused = 2;\n" }, { asMerge: true }) : undefined;
      const back = appMerge({ [REFUSED]: null }, { asMerge: true });
      writeNo(PROJECT, { sessionId: refused.id, commit: refused.work, choice: "keep_out", decisionId: "d-refused", at: new Date(Date.now() - 60_000).toISOString(), by: PERSON.id });
      endNo(PROJECT, refused.id, refused.work);
      undoRefusedOnLine(PROJECT, "real");
      await applyRequestedReverts(PROJECT, passing);
      const [question] = questions();
      return { refused, middle, back, question: question! };
    }
    /** The same, with the person's "Yes, the change stays out" carried out. */
    async function restsOnBack(options: { middle?: boolean } = {}) {
      const made = await filesBack(options);
      await staysOut(made.question.id);
      await applyRequestedReverts(PROJECT, passing);
      expect(readRefused(PROJECT)[0]!.restsOn).toEqual({ from: expect.any(String), to: tip() });
      return made;
    }
    const X_FILE = "lib/x.ts";
    const agentTasks = () => listTasks().length;
    const operatorNotices = () => listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ title }) => title === "Work that must not go live needs the operator to take it out");
    /** An undo of `commit` asked for by an answer about it, as the day's question files one. */
    const undoOf = (commit: string) => writeMetadataValue(mainDoorRevertsKey(PROJECT), JSON.stringify([...requests(), { decisionId: `d-undo-${commit.slice(0, 6)}`, group: 0, files: [], culprits: [commit], fingerprints: [], what: ["A change."], tries: 0 }]));
    /** A person's answer goes through the app's handler of it; an operator's is only written on the question. */
    const staysOut = async (id: string, by = PERSON.id) => {
      if (by !== PERSON.id) return answerDecisionItem(id, { optionId: "stays_out", answeredByUserId: by, answeredAt: new Date().toISOString() });
      const answered = await answerDecision({ itemId: id, user: PERSON, optionId: "stays_out" });
      expect(answered).toMatchObject({ ok: true });
      expect(getAttentionItem(id)!.decision!.answer).toMatchObject({ optionId: "stays_out", answeredByUserId: PERSON.id });
    };

    it("looks at the files again when it carries the answer out: where an undo of the later work brought the change back before, nothing is recorded and the person is asked again, with that said", async () => {
      const { back, question } = await filesBack();
      undoOf(back.commit);
      await applyRequestedReverts(PROJECT, passing);
      expect(fileAt(tip(), REFUSED)).toContain("refused = 1");
      await staysOut(question.id);
      // Where the change cannot be taken out now either (here its undo fails the checks), the person is asked again.
      await applyRequestedReverts(PROJECT, { mode: "real" as const, check: async () => false });
      expect(readRefused(PROJECT)[0]!.undoneBy).toBeUndefined();
      expect(readRefused(PROJECT)[0]!.restsOn).toBeUndefined();
      expect((await door(tip())).reasons).toContain(HOLDS_REFUSED);
      expect(questions().some(({ detail }) => detail.includes('Your answer "Yes, the change stays out" was not carried out: not every file the change touched is still as it was before it.'))).toBe(true);
    });

    it("takes the change out itself instead, where the undo of the later work made that possible before the answer was carried out", async () => {
      const { back, question } = await filesBack();
      undoOf(back.commit);
      await applyRequestedReverts(PROJECT, passing);
      await staysOut(question.id);
      await applyRequestedReverts(PROJECT, passing);
      expect(fileAt(tip(), REFUSED)).toBeUndefined();
      expect(readRefused(PROJECT)[0]).toEqual(expect.objectContaining({ undoneBy: tip() }));
      expect(readRefused(PROJECT)[0]!.restsOn).toBeUndefined();
      expect((await door(tip())).reasons).not.toContain(HOLDS_REFUSED);
    });

    it("takes the refused step out too where an owner's undo of the work it rests on would bring the change back: together nothing is left to change, no agent (T1)", async () => {
      const { back } = await restsOnBack();
      const at = tip();
      const tasks = agentTasks();
      // Days later an owner's undo of the work that put the files back is asked for.
      undoOf(back.commit);
      await applyRequestedReverts(PROJECT, passing);
      expect(tip()).toBe(at);
      expect(fileAt(tip(), REFUSED)).toBeUndefined();
      expect(requests()).toEqual([]);
      expect(agentTasks()).toBe(tasks);
      expect((await door(tip())).reasons).not.toContain(HOLDS_REFUSED);
    });

    it("lands the undo of later work with the refused step where that work changed more, and the refusal holds that undo from then on (T1)", async () => {
      const { back } = await restsOnBack();
      const later = appMerge({ [REFUSED]: "export const other = 2;\n", [X_FILE]: "export const x = 1;\n" }, { asMerge: true });
      const tasks = agentTasks();
      // An undo of the work that put the files back and of the later work: alone it would bring the change back.
      writeMetadataValue(mainDoorRevertsKey(PROJECT), JSON.stringify([{ decisionId: "d-both", group: 0, files: [], culprits: [back.commit, later.commit], fingerprints: [], what: ["A change."], tries: 0 }]));
      const undone = await applyRequestedReverts(PROJECT, passing);
      expect(undone).toBe(tip());
      expect(fileAt(tip(), REFUSED)).toBeUndefined();
      expect(fileAt(tip(), X_FILE)).toBeUndefined();
      expect(requests()).toEqual([]);
      expect(agentTasks()).toBe(tasks);
      expect(readRefused(PROJECT)[0]).toEqual(expect.objectContaining({ undoneBy: tip() }));
      expect(readRefused(PROJECT)[0]!.restsOn).toBeUndefined();
      expect((await door(tip())).reasons).not.toContain(HOLDS_REFUSED);
    });

    it("never gives the undo to an agent where both together cannot be taken out, and says so truly: other work between them", async () => {
      const { back } = await restsOnBack({ middle: true });
      const at = tip();
      const tasks = agentTasks();
      undoOf(back.commit);
      await applyRequestedReverts(PROJECT, passing);
      expect(tip()).toBe(at);
      expect(fileAt(tip(), REFUSED)).toBeUndefined();
      expect(agentTasks()).toBe(tasks);
      expect(requests()).toEqual([]);
      expect(operatorNotices().map(({ detail }) => detail)).toEqual([expect.stringContaining("taking it out would bring back another refused change, and the app could not take out both together")]);
      expect(listAutopilotAudit(PROJECT, 50).some((entry) => entry.ruleId === REVERTED_RULE && entry.kind === "blocked")).toBe(true);
    });

    it("never gives the undo to an agent where later work changed the same files and its merge would bring the change back", async () => {
      const { back } = await restsOnBack();
      appMerge({ [REFUSED]: "export const other = 2;\n" }, { asMerge: true });
      const at = tip();
      const tasks = agentTasks();
      undoOf(back.commit);
      await applyRequestedReverts(PROJECT, passing);
      expect(tip()).toBe(at);
      expect(agentTasks()).toBe(tasks);
      expect(requests()).toEqual([]);
      expect(operatorNotices().map(({ detail }) => detail)).toEqual([expect.stringContaining("could not take out both together")]);
    });

    it("waits where git cannot tell whether the undo would take away what a \"Yes, the change stays out\" rests on: neither a clash nor a try", async () => {
      const { refused, back } = await restsOnBack();
      const at = tip();
      updateRefused(PROJECT, { sessionId: refused.id, commit: refused.work }, { restsOn: { from: readRefused(PROJECT)[0]!.restsOn!.from, to: "f".repeat(40) } });
      undoOf(back.commit);
      await applyRequestedReverts(PROJECT, passing);
      expect(tip()).toBe(at);
      expect(requests()).toEqual([expect.objectContaining({ culprits: [back.commit], tries: 0 })]);
      expect((requests()[0] as Record<string, unknown>).clashNoticed).toBeUndefined();
      expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ title }) => title === "An undo on rf/integration waits").map(({ detail }) => detail)).toEqual([expect.stringContaining("could not be read")]);
    });

    it("keeps an earlier \"Take that work out too\" for a set that grew only by the refused step it would otherwise bring back", async () => {
      const { refused, back } = await restsOnBack();
      const later = appMerge({ [REFUSED]: "export const other = 2;\n" }, { asMerge: true });
      // A person's no to the work that put the files back; the question about it was asked and answered for its set
      // without the first refused step.
      writeNo(PROJECT, { sessionId: back.id, commit: back.work, choice: "keep_out", decisionId: "d-back", at: new Date(Date.now() - 60_000).toISOString(), by: PERSON.id });
      endNo(PROJECT, back.id, back.work);
      undoRefusedOnLine(PROJECT, "real");
      const { item } = requestDecision({ projectId: PROJECT, dedupeKey: "refused-undo-earlier", title: "t", question: "q", context: "c", options: [{ id: "take_out", label: "Take that work out too", description: "d" }], ruleId: "owner_review", action: { type: "record_only", topic: "refused_undo", sessionId: back.id, commit: back.work, steps: [back.commit, later.commit] } });
      await answerDecision({ itemId: item.id, user: PERSON, optionId: "take_out" });
      writeMetadataValue(mainDoorRevertsKey(PROJECT), JSON.stringify(requests().map((entry) => ((entry.noOf as { commit: string }).commit === back.work ? { ...entry, asked: { decisionId: item.id, steps: [back.commit, later.commit], tip: tip() } } : entry))));
      const undone = await applyRequestedReverts(PROJECT, passing);
      expect(undone).toBe(tip());
      expect(fileAt(tip(), REFUSED)).toBeUndefined();
      expect(questions()).toEqual([]);
      expect(readRefused(PROJECT).find(({ commit }) => commit === refused.work)).toEqual(expect.objectContaining({ undoneBy: tip() }));
      expect(readRefused(PROJECT).find(({ commit }) => commit === back.work)).toEqual(expect.objectContaining({ undoneBy: tip() }));
      // The refused step that came out with it is no other work: only the later work is filed anew.
      expect(readRefused(PROJECT).find(({ commit }) => commit === back.work)!.undoFiled!.carriers).toEqual([later.id]);
    });

    it("still lets an undo of later work after the tip it rests on land, also where it changes a file of the refused step", async () => {
      const { question } = await filesBack();
      await staysOut(question.id);
      await applyRequestedReverts(PROJECT, passing);
      const later = appMerge({ "lib/later.ts": "export const later = 1;\n", [REFUSED]: "export const other = 2;\n" }, { asMerge: true });
      undoOf(later.commit);
      const undone = await applyRequestedReverts(PROJECT, passing);
      expect(undone).toBe(tip());
      expect(fileAt(tip(), "lib/later.ts")).toBeUndefined();
      expect(fileAt(tip(), REFUSED)).toBeUndefined();
      expect(requests()).toEqual([]);
    });

    /** A person's no to the work that put the files back too, carried out up to its question. */
    async function noToBack(back: { id: string; work: string }) {
      writeNo(PROJECT, { sessionId: back.id, commit: back.work, choice: "keep_out", decisionId: "d-back", at: new Date(Date.now() - 60_000).toISOString(), by: PERSON.id });
      endNo(PROJECT, back.id, back.work);
      undoRefusedOnLine(PROJECT, "real");
      await applyRequestedReverts(PROJECT, passing);
    }
    const both = () => questions().filter(({ title }) => title === "Two changes you said no to leave nothing to take out");

    it("asks the person where a no to the work it rests on leaves nothing to take out, carries out \"Yes, leave it like this\", and no later undo brings either change back (T2)", async () => {
      const { back } = await restsOnBack();
      const at = tip();
      await noToBack(back);
      expect(tip()).toBe(at);
      const [question] = both();
      expect(question!.detail).toContain("You said no to two changes, and later work had already taken the first one out. The files are now as they were before both, so there is nothing left to take out.");
      expect(question!.decision!.question).toBe("May the rest go live like this?");
      expect(question!.decision!.options.map(({ id, label }) => [id, label])).toEqual([["stays_out", "Yes, leave it like this"], ["later", "Not now"]]);
      expect((await door(at)).reasons).toContain(HOLDS_REFUSED);
      await staysOut(question!.id);
      await applyRequestedReverts(PROJECT, passing);
      expect(requests()).toEqual([]);
      expect(readRefused(PROJECT).find(({ commit }) => commit === back.work)).toEqual(expect.objectContaining({ undoneBy: at, restsOn: { from: back.commit, to: at } }));
      expect((await door(at)).reasons).not.toContain(HOLDS_REFUSED);
      // Days later an owner's undo of that work changes nothing: neither change comes back.
      undoOf(back.commit);
      await applyRequestedReverts(PROJECT, passing);
      expect(tip()).toBe(at);
      expect(fileAt(tip(), REFUSED)).toBeUndefined();
      expect(requests()).toEqual([]);
    });

    it("asks again, saying why, where a file changed between the question and the carrying out of \"Yes, leave it like this\" (T2)", async () => {
      const { back } = await restsOnBack();
      await noToBack(back);
      const [question] = both();
      appMerge({ [REFUSED]: "export const other = 2;\n" }, { asMerge: true });
      const at = tip();
      await staysOut(question!.id);
      await applyRequestedReverts(PROJECT, passing);
      expect(tip()).toBe(at);
      expect(readRefused(PROJECT).find(({ commit }) => commit === back.work)!.undoneBy).toBeUndefined();
      expect(questions().some(({ detail }) => detail.includes('Your answer "Yes, leave it like this" was not carried out: the files are no longer as they were before both changes.'))).toBe(true);
      expect((await door(at)).reasons).toContain(HOLDS_REFUSED);
      // About 1.5 s alone, but it makes several merges and undos with real git: past 20 s when the machine is loaded.
    }, 120_000);

    it("says \"Two changes were refused\" where not a person refused both (U3 of the review of dbd3165b)", async () => {
      const { back } = await restsOnBack();
      writeNo(PROJECT, { sessionId: back.id, commit: back.work, choice: "keep_out", decisionId: "d-back", at: new Date(Date.now() - 60_000).toISOString(), by: OPERATOR_USER_ID });
      endNo(PROJECT, back.id, back.work);
      undoRefusedOnLine(PROJECT, "real");
      await applyRequestedReverts(PROJECT, passing);
      const [question] = questions().filter(({ title }) => title === "Two refused changes leave nothing to take out");
      expect(question!.detail).toContain("Two changes were refused, and later work had already taken the first one out.");
      expect(question!.detail).not.toContain("You said no");
    });

    it("refuses at the door where the refused content is back by ordinary work, and the refusal lives again (the door's own look, U1 to U3)", async () => {
      const { refused } = await restsOnBack();
      // Ordinary work of an agent puts the refused file back exactly as the refused change had it.
      appMerge({ [REFUSED]: "export const refused = 1;\n" }, { asMerge: true });
      const at = tip();
      expect((await door(at)).reasons).toContain(HOLDS_REFUSED);
      // Not counted as under way before the next run takes it up, so that main's move says so and a run is due.
      expect(refusalWorkOpen(PROJECT, at, "real")).toBe(false);
      undoRefusedOnLine(PROJECT, "real");
      expect(refusalWorkOpen(PROJECT, at, "real")).toBe(true);
      const entry = readRefused(PROJECT).find(({ commit }) => commit === refused.work)!;
      expect(entry.undoneBy).toBeUndefined();
      expect(entry.restsOn).toBeUndefined();
      expect(requests().some((request) => (request.noOf as { commit: string } | undefined)?.commit === refused.work)).toBe(true);
      expect((await door(at)).reasons).toContain(HOLDS_REFUSED);
    });

    it("lets an ordinary later change to the same file pass: another version is not the refused content", async () => {
      const { refused } = await restsOnBack();
      appMerge({ [REFUSED]: "export const other = 2;\n" }, { asMerge: true });
      const at = tip();
      expect((await door(at)).reasons).not.toContain(HOLDS_REFUSED);
      undoRefusedOnLine(PROJECT, "real");
      expect(readRefused(PROJECT).find(({ commit }) => commit === refused.work)!.restsOn).toEqual(expect.objectContaining({ to: expect.any(String) }));
    });

    it("refuses at the door where git cannot tell whether the refused content is back, and changes nothing about the refusal", async () => {
      const { refused } = await restsOnBack();
      const rest = readRefused(PROJECT)[0]!.restsOn!;
      updateRefused(PROJECT, { sessionId: refused.id, commit: refused.work }, { restsOn: { from: "e".repeat(40), to: rest.to } });
      const at = tip();
      expect((await door(at)).reasons).toContain(HOLDS_REFUSED);
      undoRefusedOnLine(PROJECT, "real");
      expect(readRefused(PROJECT)[0]!.restsOn).toEqual({ from: "e".repeat(40), to: rest.to });
    });

    it("asks the person, never an agent, where a no to work that is live already would bring back a change that stays out (U1)", async () => {
      const { back } = await restsOnBack();
      // The door let it go: main is at the tip, the work that put the files back is live.
      git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, tip());
      const tasks = agentTasks();
      writeNo(PROJECT, { sessionId: back.id, commit: back.work, choice: "keep_out", decisionId: "d-back", at: new Date(Date.now() - 60_000).toISOString(), by: PERSON.id });
      endNo(PROJECT, back.id, back.work);
      undoRefusedOnLine(PROJECT, "real");
      expect(agentTasks()).toBe(tasks);
      expect(questions().some(({ detail }) => detail.includes("taking it out would bring back another refused change, and the app could not take out both together"))).toBe(true);
      expect(operatorNotices()).toHaveLength(1);
      // Asked once: "Not now" promises no new question, and nothing says that finished work waits, since it does not.
      const live = questions().find(({ detail }) => detail.includes("taking it out would bring back another refused change"))!;
      expect(live.decision!.options.find(({ id }) => id === "later")!.description).toBe("Nothing changes: the change stays refused, and stays live until it is taken out. You are not asked about it again.");
      expect(live.detail).toContain("Finished work keeps going live meanwhile");
      expect(live.detail).not.toContain("nothing finished since then goes live");
      // The person reads what they can do.
      expect(undoForNo(PROJECT, { sessionId: back.id, commit: back.work, decisionId: "d-back", at: new Date().toISOString() }, "real")).toMatchObject({ filed: true, said: expect.stringContaining("To keep it out, ask for a new change that takes it out without bringing the other one back") });
      expect(agentTasks()).toBe(tasks);
    });

    it("asks a person once where a no to live work would bring back a change that stays out: after \"Not now\", later runs ask nothing new, and the texts say that finished work keeps going live, as it does (C12 of the review of 2d8752e2)", async () => {
      const { back } = await restsOnBack();
      git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, tip());
      writeNo(PROJECT, { sessionId: back.id, commit: back.work, choice: "keep_out", decisionId: "d-back", at: new Date(Date.now() - 60_000).toISOString(), by: PERSON.id });
      endNo(PROJECT, back.id, back.work);
      undoRefusedOnLine(PROJECT, "real");
      const live = () => listAttentionItems({ projectIds: [PROJECT] }).filter((item) => item.decision?.action.type === "record_only" && item.decision.action.topic === "refused_undo" && item.detail.includes("taking it out would bring back another refused change"));
      expect(live()).toHaveLength(1);
      // While it is open, later runs keep it.
      undoRefusedOnLine(PROJECT, "real");
      expect(live()).toHaveLength(1);
      // An answer that is not a person's keeps nothing, and its reply says so: the person is asked again.
      answerDecisionItem(live()[0]!.id, { optionId: "later", answeredByUserId: OPERATOR_USER_ID, answeredAt: new Date().toISOString() });
      expect(answerRefusedUndo(getAttentionItem(live()[0]!.id)!, "later")).toBe("Only a person's answer counts here, so nothing was changed. The person is asked again.");
      undoRefusedOnLine(PROJECT, "real");
      expect(live()).toHaveLength(2);
      const asked = live().find(({ status }) => status === "open")!;
      const answered = await answerDecision({ itemId: asked.id, user: PERSON, optionId: "later" });
      expect(answered).toMatchObject({ ok: true });
      expect(answerRefusedUndo(getAttentionItem(asked.id)!, "later")).toBe("Nothing changes: the change stays live until it is taken out, and finished work keeps going live. You are not asked about it again; the operator has been told.");
      for (let run = 0; run < 3; run += 1) {
        undoRefusedOnLine(PROJECT, "real");
        await applyRequestedReverts(PROJECT, passing);
        expect(live(), `run ${run + 1}`).toHaveLength(2);
        expect(live().filter(({ status }) => status === "open"), `run ${run + 1}`).toHaveLength(0);
      }
      // As the texts say: nothing is saved that would stop combining, and later finished work may go to main.
      expect(requests()).toEqual([]);
      // A new no to the same change, after a later yes ended the first, is asked anew (the unanchored review of this fix).
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(yesEndsNoes(PROJECT, back.id, back.work, new Date().toISOString(), "real")).toHaveLength(1);
      await new Promise((resolve) => setTimeout(resolve, 5));
      writeNo(PROJECT, { sessionId: back.id, commit: back.work, choice: "keep_out", decisionId: "d-back-2", at: new Date().toISOString(), by: PERSON.id });
      endNo(PROJECT, back.id, back.work);
      undoRefusedOnLine(PROJECT, "real");
      expect(live()).toHaveLength(3);
      // The operator is told of the new no as well: the notice's key carries the time of the no.
      expect(operatorNotices()).toHaveLength(2);
      const again = live().find(({ status }) => status === "open")!;
      // "Let the change in after all" says that the change is live already and stays.
      answerDecisionItem(again.id, { optionId: "allow", answeredByUserId: PERSON.id, answeredAt: new Date().toISOString() });
      expect(answerRefusedUndo(getAttentionItem(again.id)!, "allow", "real")).toBe("That change is no longer refused. It is live already and stays.");
      appMerge({ "lib/other.ts": "export const other = 1;\n" }, { asMerge: true });
      expect(await door(tip())).toMatchObject({ allowed: true, reasons: [] });
    });

    /** The refused file; later work that takes it out and adds another; work after that takes the other out; a person's "stays out" asked. */
    async function backWithAgentUndo() {
      const refused = appMerge({ [REFUSED]: "export const refused = 1;\n" }, { asMerge: true });
      const back = appMerge({ [REFUSED]: null, [X_FILE]: "export const x = 1;\n" }, { asMerge: true });
      appMerge({ [X_FILE]: null }, { asMerge: true });
      writeNo(PROJECT, { sessionId: refused.id, commit: refused.work, choice: "keep_out", decisionId: "d-refused", at: new Date(Date.now() - 60_000).toISOString(), by: PERSON.id });
      endNo(PROJECT, refused.id, refused.work);
      undoRefusedOnLine(PROJECT, "real");
      await applyRequestedReverts(PROJECT, passing);
      const [question] = questions();
      expect(question!.decision!.options.map(({ id }) => id)).toContain("stays_out");
      // Before the answer, an owner's undo of the middle work goes to an agent (later work changed its other file).
      const before = new Set(listTasks("all").map(({ id }) => id));
      undoOf(back.commit);
      await applyRequestedReverts(PROJECT, passing);
      const task = listTasks("all").find(({ id }) => !before.has(id))!;
      expect(task.status).toBe("queued");
      return { refused, back, question: question!, task };
    }

    it("carries out \"Yes, the change stays out\" at once and closes an agent's undo of the work it rests on that no agent has started, with the reason (the review of 27a1fd21)", async () => {
      const { refused, question, task } = await backWithAgentUndo();
      await staysOut(question.id);
      await applyRequestedReverts(PROJECT, passing);
      const entry = readRefused(PROJECT).find(({ commit }) => commit === refused.work)!;
      expect(entry.restsOn).toEqual({ from: expect.any(String), to: tip() });
      expect(listTasks("all").find(({ id }) => id === task.id)!.status).toBe("rejected");
      const closed = listAutopilotAudit(PROJECT, 50).find(({ summary }) => summary === "An agent's undo task was closed: a refused change rests on the work it would take out")!;
      expect(closed.outcome).toContain("taking that later work out would bring the refused change back");
      expect(closed.outcome).toContain(task.id);
      expect((await door(tip())).reasons).not.toContain(HOLDS_REFUSED);
      expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).some(({ title }) => title === "Your answer waits for an agent's work")).toBe(false);
    });

    it("keeps an agent's undo already at work, and its later revert of the work the answer rests on never reaches main: the refusal lives again", async () => {
      const { refused, question, task } = await backWithAgentUndo();
      updateImprovementTaskStatus(task.id, "testing");
      await staysOut(question.id);
      await applyRequestedReverts(PROJECT, passing);
      expect(readRefused(PROJECT).find(({ commit }) => commit === refused.work)!.restsOn).toBeDefined();
      expect(listTasks("all").find(({ id }) => id === task.id)!.status).toBe("testing");
      // The agent's work takes the middle work out, which brings the refused file back exactly.
      appMerge({ [REFUSED]: "export const refused = 1;\n" }, { asMerge: true });
      expect((await door(tip())).reasons).toContain(HOLDS_REFUSED);
      undoRefusedOnLine(PROJECT, "real");
      const entry = readRefused(PROJECT).find(({ commit }) => commit === refused.work)!;
      expect(entry.undoneBy).toBeUndefined();
      expect(entry.restsOn).toBeUndefined();
    });

    it("carries out only a person's answer", async () => {
      const { question } = await filesBack();
      await staysOut(question.id, OPERATOR_USER_ID);
      await applyRequestedReverts(PROJECT, passing);
      expect(readRefused(PROJECT)[0]!.undoneBy).toBeUndefined();
      expect(requests()).toHaveLength(1);
    });
  });

  it("waits after checks that could not be run, with growing waits and the usual notice after the usual tries, and never asks the person because of it (G1)", async () => {
    const refused = appMerge({ [REFUSED]: "export const refused = 1;\n" }, { asMerge: true });
    writeNo(PROJECT, { sessionId: refused.id, commit: refused.work, choice: "keep_out", decisionId: "d-refused", at: new Date(Date.now() - 60_000).toISOString(), by: PERSON.id });
    endNo(PROJECT, refused.id, refused.work);
    undoRefusedOnLine(PROJECT, "real");
    const waits = () => listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ title }) => title === "An undo on rf/integration waits");
    let ran = 0;
    const notRun = { mode: "real" as const, check: async () => ((ran += 1), undefined) };
    const waitOver = (count: number, hours: number) => writeMetadataValue(mainDoorRevertsKey(PROJECT), JSON.stringify(requests().map((entry) => ({ ...entry, checkTries: { count, at: new Date(Date.now() - hours * 3_600_000).toISOString() } }))));
    await applyRequestedReverts(PROJECT, notRun);
    expect(ran).toBe(1);
    // Within the wait nothing is checked.
    await applyRequestedReverts(PROJECT, notRun);
    expect(ran).toBe(1);
    expect(requests()).toEqual([expect.objectContaining({ checkTries: { count: 1, at: expect.any(String) } })]);
    // The wait doubles: after two tries, one hour is not enough, two are.
    waitOver(1, 1.1);
    await applyRequestedReverts(PROJECT, notRun);
    expect(ran).toBe(2);
    waitOver(2, 1.1);
    await applyRequestedReverts(PROJECT, notRun);
    expect(ran).toBe(2);
    expect(waits()).toEqual([]);
    waitOver(2, 2.1);
    await applyRequestedReverts(PROJECT, notRun);
    expect(ran).toBe(3);
    expect(waits()).toHaveLength(1);
    expect(waits()[0]!.detail).toContain("could not be run on the undo (3 tries so far)");
    // Never a question because of it, and nothing is taken as failed.
    expect(questions()).toEqual([]);
    expect((requests()[0] as { checked?: unknown[] }).checked ?? []).toEqual([]);
    waitOver(3, 20.1);
    const undone = await applyRequestedReverts(PROJECT, passing);
    expect(undone).toBe(tip());
    expect(requests()).toEqual([]);
  });

  it("counts a check that timed out, was killed or whose install failed as one that could not be run, never as failed (G1)", async () => {
    // The undo puts the package lock back, so the packages are installed before the checks.
    appMerge({ "package-lock.json": "{}\n" }, { asMerge: true });
    const refused = appMerge({ [SHARED]: "export const shared = 1;\n", "package-lock.json": "{ \"changed\": true }\n" }, { asMerge: true });
    appMerge({ [SHARED]: "export const shared = 2;\n" }, { asMerge: true });
    writeNo(PROJECT, { sessionId: refused.id, commit: refused.work, choice: "keep_out", decisionId: "d-refused", at: new Date(Date.now() - 60_000).toISOString(), by: PERSON.id });
    endNo(PROJECT, refused.id, refused.work);
    undoRefusedOnLine(PROJECT, "real");
    for (const broken of ["timeout", "killed", "install"] as const) {
      const ran: string[] = [];
      const runner = async (input: { command: string; args: string[] }) => {
        if (input.command === "git") return defaultCheckoutRunner(input as never);
        const script = input.args[0] === "ci" ? "install" : input.args.at(-1)!;
        ran.push(script);
        if (broken === "install" && script === "install") return { status: 1, stdout: "", stderr: "", timedOut: false };
        if (broken === "timeout" && script === "test") return { status: null, stdout: "", stderr: "", timedOut: true };
        if (broken === "killed" && script === "test") return { status: null, stdout: "", stderr: "", timedOut: false };
        return { status: 0, stdout: "", stderr: "", timedOut: false };
      };
      writeMetadataValue(mainDoorRevertsKey(PROJECT), JSON.stringify((requests() as Array<Record<string, unknown>>).map(({ checkTries: _tries, checked: _checked, ...entry }) => entry)));
      await runIntegration(PROJECT, { mode: "real", runner: runner as never, push: vi.fn(() => ({ ok: false as const, errorCode: "git_failure" as const, errorDescription: "no pushes in tests" })) as never });
      expect(ran).toContain(broken === "install" ? "install" : "test");
      expect(questions()).toEqual([]);
      expect(requests()).toEqual([expect.objectContaining({ checkTries: { count: 1, at: expect.any(String) } })]);
      expect((requests()[0] as { checked?: unknown[] }).checked ?? []).toEqual([]);
    }
  });

  it("counts an undo that stands on the local rf/integration but is not pushed yet as under way (G3)", async () => {
    const refused = appMerge({ [REFUSED]: "export const refused = 1;\n" }, { asMerge: true });
    writeNo(PROJECT, { sessionId: refused.id, commit: refused.work, choice: "keep_out", decisionId: "d-refused", at: new Date(Date.now() - 60_000).toISOString(), by: PERSON.id });
    endNo(PROJECT, refused.id, refused.work);
    undoRefusedOnLine(PROJECT, "real");
    const pushed = tip();
    const undone = (await applyRequestedReverts(PROJECT, passing))!;
    expect(requests()).toEqual([]);
    // GitHub still has the tip from before the undo: the undo is under way, not something the operator must do.
    expect(refusalWorkOpen(PROJECT, pushed, "real")).toBe(true);
    // Where the local branch no longer holds it (set back), it is not.
    git(shared(), "update-ref", "refs/heads/rf/integration", pushed, undone);
    expect(refusalWorkOpen(PROJECT, pushed, "real")).toBe(false);
  });

  it("pushes rf/integration when an undo landed in a run that stands still for another no (G3)", async () => {
    refusedThenLater();
    const alone = appMerge({ "lib/alone.ts": "export const alone = 1;\n" }, { asMerge: true });
    writeNo(PROJECT, { sessionId: alone.id, commit: alone.work, choice: "keep_out", decisionId: "d-alone", at: new Date(Date.now() - 30_000).toISOString(), by: PERSON.id });
    endNo(PROJECT, alone.id, alone.work);
    const queued = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Other finished work" });
    patchSession(queued.id, { integrationState: { status: "queued", attempts: 0, queuedAt: new Date().toISOString(), updatedAt: new Date().toISOString() } });
    saveProjectIntegrationState(PROJECT, { ...getProjectIntegrationState(PROJECT), mergedSessionIds: [alone.id] });
    connectGithubForUser({ userId: autopilotActorUserId(PROJECT)!, accessToken: "not-a-real-token", organizations: [getParentRepositoryByProjectId(PROJECT)!.githubOrg] });
    const push = vi.fn(() => ({ ok: true as const, value: { pushed: true as const, branch: "rf/integration", commits: 1 } }));
    const runner = async (input: { command: string; args: string[] }) => (input.command === "git" ? defaultCheckoutRunner(input as never) : { status: 0, stdout: "", stderr: "", timedOut: false });
    await runIntegration(PROJECT, { mode: "real", runner: runner as never, push: push as never });
    // The other no still waits for the person, so nothing is combined; the undo that landed is pushed all the same.
    expect(questions()).toHaveLength(1);
    expect(fileAt(tip(), "lib/alone.ts")).toBeUndefined();
    expect(getSessionById(queued.id)!.integrationState!.status).toBe("queued");
    expect(push).toHaveBeenCalledTimes(1);
    expect((push.mock.calls[0] as unknown as [Record<string, unknown>])[0]).toMatchObject({ branch: "rf/integration", expectedCommit: tip() });
  });

  it("writes the undo on every refusal whose step is in the set, and drops their requests and questions at once (L1)", async () => {
    const first = appMerge({ [SHARED]: "export const shared = 1;\n" }, { asMerge: true });
    const second = appMerge({ [SHARED]: "export const shared = 2;\n", [REFUSED]: "export const refused = 1;\n" }, { asMerge: true });
    for (const [work, id] of [[second, "d-second"], [first, "d-first"]] as const) {
      writeNo(PROJECT, { sessionId: work.id, commit: work.work, choice: "keep_out", decisionId: id, at: new Date(Date.now() - 60_000).toISOString(), by: PERSON.id });
      endNo(PROJECT, work.id, work.work);
    }
    undoRefusedOnLine(PROJECT, "real");
    // The second's own undo waits after checks that could not be run, so it is looked at before the first's in each run.
    const waitNow = () => writeMetadataValue(mainDoorRevertsKey(PROJECT), JSON.stringify((requests() as Array<Record<string, unknown>>).map((entry) => ((entry.noOf as { commit: string }).commit === second.work ? { ...entry, checkTries: { count: 1, at: new Date().toISOString() } } : entry))));
    waitNow();
    expect((requests()[0]!.noOf as { commit: string }).commit).toBe(second.work);
    await applyRequestedReverts(PROJECT, passing);
    const [question] = questions();
    expect((question.decision!.action as { commit: string }).commit).toBe(first.work);
    expect((question.decision!.action as { steps: string[] }).steps).toEqual([first.commit, second.commit]);
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "take_out" })).ok).toBe(true);
    const undone = (await applyRequestedReverts(PROJECT, passing))!;
    expect(fileAt(undone, SHARED)).toBeUndefined();
    // Both refusals hold that undo, and the second's request went in the same run.
    expect(readRefused(PROJECT).map(({ commit, undoneBy }) => [commit, undoneBy])).toEqual([[second.work, undone], [first.work, undone]]);
    expect(requests()).toEqual([]);
    expect(questions()).toEqual([]);
    expect((await door(undone)).reasons).not.toContain(HOLDS_REFUSED);
  });

  it("withdraws the question asked where every take-out failed its checks once a later check passes and the set needs another question (G1)", async () => {
    refusedThenLater();
    await applyRequestedReverts(PROJECT, { mode: "real", check: async () => false });
    const [first] = questions();
    expect(first.decision!.options.map(({ id }) => id)).toEqual(["allow", "later"]);
    writeMetadataValue(mainDoorRevertsKey(PROJECT), JSON.stringify((requests() as Array<Record<string, unknown>>).map((entry) => ({ ...entry, checkTries: { count: 2, at: new Date(Date.now() - 3 * 3_600_000).toISOString() } }))));
    await applyRequestedReverts(PROJECT, passing);
    const open = questions();
    expect(open).toHaveLength(1);
    expect(open[0]!.id).not.toBe(first.id);
    expect(open[0]!.decision!.options.map(({ id }) => id)).toEqual(["take_out", "allow", "later"]);
  });

  it("lets in only exactly the commit asked about: an earlier refused commit of the same session stands (the review of fddc1633)", async () => {
    const earlier = appMerge({ "lib/early.ts": "export const early = 1;\n" }, { asMerge: true });
    const later = moveIntegration({ [REFUSED]: "export const refused = 1;\n" });
    const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Do the task" });
    writeNo(PROJECT, { sessionId: session.id, commit: earlier.work, choice: "keep_out", decisionId: "d-early", at: new Date(Date.now() - 120_000).toISOString(), by: PERSON.id });
    writeNo(PROJECT, { sessionId: session.id, commit: later, choice: "keep_out", decisionId: "d-later", at: new Date(Date.now() - 60_000).toISOString(), by: PERSON.id });
    endNo(PROJECT, session.id, earlier.work);
    endNo(PROJECT, session.id, later);
    undoRefusedOnLine(PROJECT, "real");
    await applyRequestedReverts(PROJECT, passing);
    const question = questions().find(({ decision }) => (decision!.action as { commit: string }).commit === later)!;
    answerDecisionItem(question.id, { optionId: "allow", answeredByUserId: PERSON.id, answeredAt: new Date().toISOString() });
    answerRefusedUndo(getAttentionItem(question.id)!, "allow", "real");
    expect(readRefused(PROJECT).map(({ commit }) => commit)).toEqual([earlier.work]);
  });

  it("says that nothing was changed where the time of the answer cannot be read, or the change was taken out meanwhile (the review of fddc1633)", async () => {
    const { refused } = refusedThenLater();
    await applyRequestedReverts(PROJECT, passing);
    const [question] = questions();
    const at = (answeredAt: string) => ({ ...question, decision: { ...question.decision!, answer: { optionId: "allow", answeredByUserId: PERSON.id, answeredByKind: "person" as const, answeredAt } } });
    expect(answerRefusedUndo(at("not a time"), "allow", "real")).toBe("The time of your answer could not be read, so nothing was changed. You are asked again.");
    expect(readRefused(PROJECT)).toHaveLength(1);
    // The undo landed another way: the open question goes, and an answer to it changes nothing and says so.
    answerDecisionItem(question.id, { optionId: "take_out", answeredByUserId: PERSON.id, answeredAt: new Date().toISOString() });
    const undone = (await applyRequestedReverts(PROJECT, passing))!;
    expect(readRefused(PROJECT)).toEqual([expect.objectContaining({ sessionId: refused.id, undoneBy: undone })]);
    expect(answerRefusedUndo(at(new Date().toISOString()), "allow", "real")).toBe("The change was taken out in the meantime, so nothing was changed.");
    expect(readRefused(PROJECT)).toHaveLength(1);
  });

  it("names what comes out by the steps of the set: an earlier merge of a session by its work, a step of no session as another change (L1)", async () => {
    const refused = appMerge({ [SHARED]: "export const shared = 1;\n" }, { asMerge: true });
    const first = appMerge({ [SHARED]: "export const shared = 2;\n" }, { asMerge: true });
    // The app's undo of the first later merge: a step of no session; the first is out already and not named.
    const undo = moveIntegration({ [SHARED]: "export const shared = 1;\n" });
    recordAutopilotEvent({ projectId: PROJECT, ruleId: REVERTED_RULE, kind: "automatic", summary: "Undid work", outcome: "o", refs: { commit: undo, undone: first.commit } });
    // An earlier merge of a session that merged again since, outside the set.
    const earlier = appMerge({ [SHARED]: "export const shared = 3;\n" }, { asMerge: true });
    const again = appMerge({ "lib/elsewhere.ts": "export const elsewhere = 1;\n" }, { asMerge: true });
    const task = createImprovementTaskFromPlaybook({ projectId: PROJECT, title: "Make the shared value three", detail: "d", recommendation: "r", sourceSessionId: "app" })!;
    patchSession(again.id, { dispatchedTaskIds: [task.id], integrationState: { ...getSessionById(again.id)!.integrationState!, earlierMerges: [earlier.commit] } });
    patchSession(earlier.id, { integrationState: undefined });
    writeNo(PROJECT, { sessionId: refused.id, commit: refused.work, choice: "keep_out", decisionId: "d-refused", at: new Date(Date.now() - 60_000).toISOString(), by: PERSON.id });
    endNo(PROJECT, refused.id, refused.work);
    undoRefusedOnLine(PROJECT, "real");
    await applyRequestedReverts(PROJECT, passing);
    const [question] = questions();
    expect((question.decision!.action as { steps: string[] }).steps).toEqual([refused.commit, first.commit, undo, earlier.commit]);
    expect(question.detail).toContain("2 later changes would come out with it:\n- Make the shared value three\n- 1 other change without finished work of their own");
  });

  it("writes the undo on the refusal when it lands, so that it counts also where the files went back further than the refused step (L2)", async () => {
    const earlier = appMerge({ "lib/g.ts": "export const g = 0;\n" }, { asMerge: true });
    const refused = appMerge({ "lib/g.ts": "export const g = 1;\n", [REFUSED]: "export const refused = 1;\n" }, { asMerge: true });
    const undo = moveIntegration({ "lib/g.ts": null });
    recordAutopilotEvent({ projectId: PROJECT, ruleId: REVERTED_RULE, kind: "automatic", summary: "Undid work", outcome: "o", refs: { commit: undo, undone: earlier.commit } });
    writeNo(PROJECT, { sessionId: refused.id, commit: refused.work, choice: "keep_out", decisionId: "d-refused", at: new Date(Date.now() - 60_000).toISOString(), by: PERSON.id });
    endNo(PROJECT, refused.id, refused.work);
    undoRefusedOnLine(PROJECT, "real");
    const undone = (await applyRequestedReverts(PROJECT, passing))!;
    expect(readRefused(PROJECT)).toEqual([expect.objectContaining({ undoneBy: undone })]);
    expect((await door(undone)).reasons).not.toContain(HOLDS_REFUSED);
  });

  it("says so after the usual number of tries where the undo cannot be put on the branch, never silent", async () => {
    const refused = appMerge({ [REFUSED]: "export const refused = 1;\n" }, { asMerge: true });
    writeNo(PROJECT, { sessionId: refused.id, commit: refused.work, choice: "keep_out", decisionId: "d-refused", at: new Date(Date.now() - 60_000).toISOString(), by: PERSON.id });
    endNo(PROJECT, refused.id, refused.work);
    undoRefusedOnLine(PROJECT, "real");
    const waits = () => listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ title }) => title === "An undo on rf/integration waits");
    // The branch moves while the undo is checked: it cannot be put there, and the app tries again at the next run.
    let moved = 0;
    const moving = { mode: "real" as const, check: async () => { moved += 1; moveIntegration({ [`lib/other-${moved}.ts`]: "export const other = 1;\n" }); return true; } };
    expect(await applyRequestedReverts(PROJECT, moving)).toBeUndefined();
    expect(await applyRequestedReverts(PROJECT, moving)).toBeUndefined();
    expect(waits()).toEqual([]);
    expect(requests()).toEqual([expect.objectContaining({ tries: 2 })]);
    expect(await applyRequestedReverts(PROJECT, moving)).toBeUndefined();
    expect(waits()).toHaveLength(1);
    expect(waits()[0]!.detail).toContain("could not be put on rf/integration");
    // It goes on by itself once the branch holds still.
    const undone = await applyRequestedReverts(PROJECT, passing);
    expect(undone).toBe(tip());
    expect(requests()).toEqual([]);
  });

  it("asks the person where the step that brought the refused change in was not made by the app", async () => {
    const byHand = moveIntegration({ [REFUSED]: "export const refused = 1;\n" });
    const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Do the task" });
    writeNo(PROJECT, { sessionId: session.id, commit: byHand, choice: "keep_out", decisionId: "d-refused", at: new Date(Date.now() - 60_000).toISOString(), by: PERSON.id });
    endNo(PROJECT, session.id, byHand);
    undoRefusedOnLine(PROJECT, "real");
    expect(requests()).toEqual([expect.objectContaining({ noOf: { sessionId: session.id, commit: byHand } })]);
    await applyRequestedReverts(PROJECT, passing);
    const [question] = questions();
    expect(question.decision!.options.map(({ id }) => id)).toEqual(["allow", "later"]);
    expect(question.detail).toContain("was not made by the app");
    // "Let in" ends only the refusal: the door's own check of that step stays, and the answer says so.
    answerDecisionItem(question.id, { optionId: "allow", answeredByUserId: PERSON.id, answeredAt: new Date().toISOString() });
    const said = answerRefusedUndo(getAttentionItem(question.id)!, "allow", "real");
    expect(said).toBe("That change is no longer refused. It still does not go live: it came in with a change the app did not make, which the operator has to look at first.");
    expect(said).not.toContain("goes live with the rest");
    expect(readRefused(PROJECT)).toEqual([]);
    await applyRequestedReverts(PROJECT, passing);
    expect(requests()).toEqual([]);
    const verdict = await door(tip());
    expect(verdict.allowed).toBe(false);
    expect(verdict.reasons).not.toContain(HOLDS_REFUSED);
  });

  it("never makes an undo that leaves an undone step's content behind: an undo in the set brings the step it undid in too", async () => {
    const earlier = appMerge({ "lib/g.ts": "export const g = 0;\n" }, { asMerge: true });
    const refused = appMerge({ "lib/g.ts": "export const g = 1;\n", [REFUSED]: "export const refused = 1;\n" }, { asMerge: true });
    // The app's undo of the earlier merge, after the refused one: it puts lib/g.ts back to before that merge.
    const undo = moveIntegration({ "lib/g.ts": null });
    recordAutopilotEvent({ projectId: PROJECT, ruleId: REVERTED_RULE, kind: "automatic", summary: "Undid work", outcome: "o", refs: { commit: undo, undone: earlier.commit } });
    writeNo(PROJECT, { sessionId: refused.id, commit: refused.work, choice: "keep_out", decisionId: "d-refused", at: new Date(Date.now() - 60_000).toISOString(), by: PERSON.id });
    endNo(PROJECT, refused.id, refused.work);
    undoRefusedOnLine(PROJECT, "real");
    const undone = (await applyRequestedReverts(PROJECT, passing))!;
    expect(undone).toMatch(/^[0-9a-f]{40}$/);
    // Taken out to before the earlier merge, whose undo stays on the line: its content does not come back.
    expect(fileAt(undone, "lib/g.ts")).toBeUndefined();
    expect(fileAt(undone, REFUSED)).toBeUndefined();
    expect(questions()).toEqual([]);
  });
});
