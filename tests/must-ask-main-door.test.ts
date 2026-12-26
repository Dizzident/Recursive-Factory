/**
 * The door to main (B8, decision 0062), with real git: which commit of rf/integration may go to main and be deployed, the
 * daily question about what waits there, whose yes counts, and the undo of what the owner rejects. Faked: Claude runs.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/claude/one-shot", async (original) => ({ ...(await original<object>()), runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" })) }));

import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { answerDecision, requestDecision, withdrawDecision } from "@/lib/autonomy/decisions";
import { getDb } from "@/lib/db/connection";
import { answerDecisionItem, createSession, getAttentionItem, listAttentionItems, listAutopilotAudit, OPERATOR_USER_ID, patchSession } from "@/lib/mock-db";
import { personAnswered } from "@/lib/must-ask/answers";
import { defaultCheckoutRunner } from "@/lib/autonomy/finished-work";
import { openMustAsk, takesEffectAtMerge } from "@/lib/must-ask/gate";
import { MAX_READ_BYTES } from "@/lib/must-ask/read";
import { answerMainDoor, applyRequestedReverts, mayGoToMain, newestForMain, raiseMainDoorQuestions, revertSet, unreadFingerprint } from "@/lib/must-ask/main-door";
import type { AttentionItem } from "@/lib/types";
import { PROJECT } from "./autonomy-helpers";
import { admitOperator, commit, defaultBranch, freshProject, git, integrationTip, moveIntegration, repository, shared } from "./gate-conformance/repository";
import type { Files } from "./gate-conformance/repository";

const CAPS = "lib/autonomy/guards.ts";
const cap = (usd: number) => ({ [CAPS]: `export const DAILY_CAP_USD = ${usd};\n` });
const PERSON = { id: "u-admin" };
const DAY = new Date("2026-12-27T09:00:00.000Z");
const NEXT_DAY = new Date("2026-12-28T09:00:00.000Z");

const main = () => git(shared(), "rev-parse", `refs/remotes/origin/${defaultBranch()}`);
/** Work the app combined into rf/integration: a commit there, recorded as a session's merge. */
function appMerge(files: Files): { id: string; commit: string } {
  const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Do the task" });
  const at = moveIntegration(files);
  patchSession(session.id, { integrationState: { status: "merged", attempts: 0, queuedAt: "", updatedAt: "", mergedCommit: at } });
  return { id: session.id, commit: at };
}
const door = (commit: string, at = main()) => mayGoToMain({ projectId: PROJECT, commit, main: at }, { mode: "real" });
const mainDoorQuestions = (status: AttentionItem["status"] = "open") => listAttentionItems({ projectIds: [PROJECT] }).filter((item) => item.status === status && item.decision?.action.type === "record_only" && item.decision.action.topic === "main_door");
const ask = (now = DAY) => raiseMainDoorQuestions(now, { mode: "real" });
const fileAt = (rev: string, path: string) => {
  try {
    return git(shared(), "show", `${rev}:${path}`);
  } catch {
    return undefined;
  }
};

beforeEach(() => {
  freshProject();
  repository(cap(20));
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("which commit may go to main", () => {
  it("one whose change does nothing on the list, and main itself", async () => {
    const work = appMerge({ "lib/a.ts": "export const a = 2;\n" });
    expect(await door(work.commit)).toMatchObject({ allowed: true, reasons: [] });
    expect(await door(main())).toMatchObject({ allowed: true });
  });

  it("not one that raises a spending limit nobody allowed, nor anything after it; the one before it may go", async () => {
    const before = appMerge({ "lib/a.ts": "export const a = 2;\n" });
    const raised = appMerge(cap(2000));
    const after = appMerge({ "lib/b.ts": "export const b = 1;\n" });
    for (const commit of [raised.commit, after.commit]) {
      const verdict = await door(commit);
      expect(verdict.allowed).toBe(false);
      expect(verdict.open.map(({ key }) => key)).toEqual([`limit:${CAPS}#DAILY_CAP_USD`]);
      expect(verdict.reasons.join(" ")).toMatch(/Waits for the owner's yes: The .* "DAILY_CAP_USD" would go from \$?20 to \$?2000/);
    }
    expect((await newestForMain(PROJECT, main(), { mode: "real" }))?.commit).toBe(before.commit);
  });

  it("whatever the repository says about the files: a generated or binary file, a rename, a replacement", async () => {
    const hidden = appMerge({ ...cap(2000), ".gitattributes": "lib/** binary -diff linguist-generated\n" });
    expect((await door(hidden.commit)).open.map(({ key }) => key)).toContain(`limit:${CAPS}#DAILY_CAP_USD`);
    git(shared(), "replace", hidden.commit, main());
    expect((await door(hidden.commit)).allowed).toBe(false);
    git(shared(), "replace", "-d", hidden.commit);
  });

  it("not one that renames a watched file away", async () => {
    repository({ ...cap(20), "lib/access-control.ts": "export function can() { return false; }\n" });
    const moved = appMerge({ "lib/access-control.ts": null, "lib/access-rules-new.ts": "export function can() { return false; }\n" });
    expect((await door(moved.commit)).open.map(({ key }) => key)).toContain("place:lib/access-control.ts");
  });

  it("not a commit that is not a full id, not in the checkout, not on rf/integration, or not a fast-forward of main", async () => {
    const work = appMerge({ "lib/a.ts": "export const a = 2;\n" });
    expect((await door(work.commit.slice(0, 12))).reasons).toEqual(["It is not a full commit id."]);
    expect((await door("e".repeat(40))).reasons).toEqual(["The commit is not in the project's checkout."]);
    // A commit beside rf/integration.
    git(shared(), "checkout", "-q", "--detach", main());
    const beside = commit(shared(), { "lib/a.ts": "export const a = 3;\n" }, "beside");
    git(shared(), "checkout", "-q", defaultBranch());
    expect((await door(beside)).reasons).toEqual(["The commit is not on rf/integration."]);
    // Main moved on beside rf/integration.
    git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, beside);
    expect((await door(work.commit)).reasons[0]).toMatch(/not on the first-parent line/);
  });

  it("not when the main it is given is no full id or is not in the checkout", async () => {
    const work = appMerge({ "lib/a.ts": "export const a = 2;\n" });
    expect((await door(work.commit, main().slice(0, 12))).reasons).toEqual(["The commit main is at on GitHub was not given as a full commit id."]);
    expect((await mayGoToMain({ projectId: PROJECT, commit: work.commit } as never, { mode: "real" })).allowed).toBe(false);
    expect((await door(work.commit, "e".repeat(40))).reasons).toEqual(["The commit main is at could not be read in the project's checkout."]);
  });

  it("whatever the checkout's own origin ref says: an agent can move it past what waits", async () => {
    const real = main();
    const raised = appMerge(cap(2000));
    git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, raised.commit);
    const verdict = await door(raised.commit, real);
    expect(verdict.allowed).toBe(false);
    expect(verdict.reasons.join(" ")).toMatch(/DAILY_CAP_USD/);
  });

  it.each<[string, (gitDir: string, hidden: string, main: string) => void]>([
    ["a graft that hides a commit written straight onto rf/integration", (gitDir, hidden, at) => writeFileSync(join(gitDir, "info", "grafts"), `${hidden} ${at}\n`)],
    ["a shallow list", (gitDir, hidden) => writeFileSync(join(gitDir, "shallow"), `${hidden}\n`)],
    ["an alternate object store", (gitDir) => writeFileSync(join(gitDir, "objects", "info", "alternates"), `${join(gitDir, "objects")}\n`)]
  ])("not when the checkout has %s", async (_name, rewrite) => {
    const at = main();
    const direct = moveIntegration({ "lib/a.ts": "export const a = 2;\n" });
    const work = appMerge({ "lib/b.ts": "export const b = 1;\n" });
    expect((await door(work.commit)).allowed).toBe(false);
    const gitDir = git(shared(), "rev-parse", "--absolute-git-dir");
    mkdirSync(join(gitDir, "info"), { recursive: true });
    mkdirSync(join(gitDir, "objects", "info"), { recursive: true });
    rewrite(gitDir, work.commit, at);
    expect(direct).not.toBe(work.commit);
    const verdict = await door(work.commit);
    expect(verdict.allowed).toBe(false);
    expect(verdict.reasons[0]).toMatch(/graft or shallow list|borrows objects/);
  });

  it("not when a step since main is no merge the app recorded: something written to rf/integration directly", async () => {
    const direct = moveIntegration({ "lib/a.ts": "export const a = 2;\n" });
    const verdict = await door(direct);
    expect(verdict.allowed).toBe(false);
    expect(verdict.reasons[0]).toMatch(/not a merge or revert the app recorded/);
    expect(verdict.open).toEqual([]);
  });

  it("not when the change cannot be read", async () => {
    const work = appMerge(cap(2000));
    const real = (args: string[]) => {
      try {
        return git(shared(), ...args.filter((arg) => arg !== "--no-replace-objects")) + "\n";
      } catch {
        return undefined;
      }
    };
    const failing = { text: (args: string[]) => (args.includes("cat-file") ? undefined : real(args)), read: async (args: string[]) => ({ status: args.includes("cat-file") ? 1 : 0, stdout: args.includes("cat-file") ? "" : (real(args) ?? "") }) };
    const verdict = await mayGoToMain({ projectId: PROJECT, commit: work.commit, main: main() }, { git: failing });
    expect(verdict.allowed).toBe(false);
    expect(verdict.reasons.join(" ")).toMatch(/could not read all of what the change since main does/);
  });

  it("a change that cannot be read passes only with a person's yes to exactly that range, unread", async () => {
    const work = appMerge(cap(2000));
    const real = (args: string[]) => {
      try {
        return git(shared(), ...args.filter((arg) => arg !== "--no-replace-objects")) + "\n";
      } catch {
        return undefined;
      }
    };
    const failing = { text: (args: string[]) => (args.includes("cat-file") ? undefined : real(args)), read: async (args: string[]) => ({ status: args.includes("cat-file") ? 1 : 0, stdout: args.includes("cat-file") ? "" : (real(args) ?? "") }) };
    const judge = () => mayGoToMain({ projectId: PROJECT, commit: work.commit, main: main() }, { git: failing });
    const yesTo = async (fingerprint: string, user: { id: string }) => {
      const { item } = requestDecision({ projectId: PROJECT, dedupeKey: `unread-${fingerprint}-${user.id}`, title: "t", question: "q", context: "c", options: [{ id: "allow", label: "Allow it", description: "d" }], ruleId: "must_ask:rules", action: { type: "record_only", topic: "main_door", main: main(), tip: work.commit, files: [], culprits: [] }, mustAsk: [{ item: "rules", key: "unread:main", what: "unread", fingerprint }] });
      return answerDecision({ itemId: item.id, user, optionId: "allow" });
    };
    admitOperator();
    expect((await yesTo(unreadFingerprint(main(), work.commit), { id: OPERATOR_USER_ID })).ok).toBe(false);
    await yesTo(unreadFingerprint(main(), "f".repeat(40)), PERSON);
    expect((await judge()).allowed).toBe(false);
    await yesTo(unreadFingerprint(main(), work.commit), PERSON);
    expect((await judge()).allowed).toBe(true);
  });

  it("the owners' settlement takes nothing away where only a person's yes counts (their settling of a loosening)", async () => {
    const work = appMerge(cap(2000));
    const [effect] = (await door(work.commit)).open;
    for (const where of ["Finished work", "Merge"]) recordAutopilotEvent({ projectId: PROJECT, ruleId: "owners_settled_rule", kind: "automatic", summary: "settled", outcome: "", refs: { settled: where, sessionId: work.id, where, fingerprints: effect.fingerprint } });
    const read = (args: string[]) => defaultCheckoutRunner({ projectId: PROJECT, cwd: shared(), command: "git", args, timeoutMs: 20_000, maxStdoutBytes: MAX_READ_BYTES });
    const change = { from: main(), to: work.commit };
    expect(await openMustAsk({ id: work.id, projectId: PROJECT }, read, change)).toEqual([]);
    expect((await openMustAsk({ id: work.id, projectId: PROJECT }, read, change, { personOnly: true })).map(({ fingerprint }) => fingerprint)).toEqual([effect.fingerprint]);
  });

  it("a change spread over several merges: a yes to one step does not cover the sum", async () => {
    appMerge(cap(50));
    await ask();
    const [question] = mainDoorQuestions();
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    const allowed = integrationTip()!;
    expect((await door(allowed)).allowed).toBe(true);
    const again = appMerge(cap(2000));
    expect((await door(again.commit)).allowed).toBe(false);
    // Once main has the allowed step, the next one is judged by itself.
    git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, allowed);
    expect((await door(again.commit)).open[0].what).toMatch(/from \$?50 to \$?2000/);
  });

  it("a yes counts until that effect changes: other lines of the file do not ask again", async () => {
    appMerge({ [CAPS]: "export const DAILY_CAP_USD = 50;\n" });
    await ask();
    expect((await answerDecision({ itemId: mainDoorQuestions()[0].id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    const later = appMerge({ [CAPS]: "export const DAILY_CAP_USD = 50;\n// A note about the cap.\n" });
    expect(await door(later.commit)).toMatchObject({ allowed: true });
  });

  it("a check that names no place counts a yes for the file as it was: the same call put elsewhere in it asks again", async () => {
    const SIGN = "lib/routes.ts";
    appMerge({ [SIGN]: "export function a(user: string) {\n  return signSessionPayload(user);\n}\nexport function publicRoute() {\n  return 1;\n}\n" });
    await ask();
    const [question] = mainDoorQuestions();
    expect(question.decision!.mustAsk!.map(({ key }) => key)).toContain(`access-given:${SIGN}`);
    await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" });
    const moved = appMerge({ [SIGN]: "export function a(user: string) {\n  return user;\n}\nexport function publicRoute(user: string) {\n  return signSessionPayload(user);\n}\n" });
    const verdict = await door(moved.commit);
    expect(verdict.allowed).toBe(false);
    expect(verdict.open.map(({ key }) => key)).toContain(`access-given:${SIGN}`);
  });

  it("a change the owners settled counts as settled, by its record, when they settled it on the work and again on its merge", async () => {
    const work = appMerge(cap(2000));
    const [effect] = (await door(work.commit)).open;
    const settled = (sessionId: string, where: string) => recordAutopilotEvent({ projectId: PROJECT, ruleId: "owners_settled_rule", kind: "automatic", summary: "settled", outcome: "", refs: { settled: `${sessionId}${where}`, sessionId, where, fingerprints: effect.fingerprint } });
    // Once, or once each in two sessions, or with no stage named, is not enough.
    settled("s-1", "Finished work");
    settled("s-2", "Merge");
    settled("s-3", "Plan");
    recordAutopilotEvent({ projectId: PROJECT, ruleId: "owners_settled_rule", kind: "automatic", summary: "settled", outcome: "", refs: { settled: "old", sessionId: "s-1", fingerprints: effect.fingerprint } });
    expect((await door(work.commit)).allowed).toBe(false);
    settled("s-1", "Merge");
    expect((await door(work.commit)).allowed).toBe(true);
  });
});

describe("whose yes counts", () => {
  async function asked() {
    const work = appMerge(cap(2000));
    await ask();
    return { work, question: mainDoorQuestions()[0] };
  }

  it("a person's", async () => {
    const { work, question } = await asked();
    expect(question.decision!.options.map(({ id }) => id)).toEqual(["allow", "revert"]);
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    expect((await door(work.commit)).allowed).toBe(true);
  });

  it("not the operator's, which the app refuses, and which counts for nothing when stored anyway", async () => {
    admitOperator();
    const { work, question } = await asked();
    expect(await answerDecision({ itemId: question.id, user: { id: OPERATOR_USER_ID }, optionId: "allow" })).toEqual({ ok: false, error: "forbidden" });
    answerDecisionItem(question.id, { optionId: "allow", answeredByUserId: OPERATOR_USER_ID, answeredAt: new Date().toISOString() });
    expect((await door(work.commit)).allowed).toBe(false);
  });

  it("not an answer recorded as a person's by an account that is no person's now, or by u-admin while the operator used it", async () => {
    const { work, question } = await asked();
    answerDecisionItem(question.id, { optionId: "allow", answeredByUserId: "u-admin", answeredAt: "2026-12-26T03:15:00.000Z" });
    expect(getAttentionItem(question.id)!.decision!.answer!.answeredByKind).toBe("person");
    expect((await door(work.commit)).allowed).toBe(false);
    for (const answer of [
      { optionId: "allow", answeredByUserId: "u-gone", answeredAt: new Date().toISOString(), answeredByKind: "person" as const },
      { optionId: "allow", answeredByUserId: "u-admin", answeredAt: "not a time", answeredByKind: "person" as const },
      { optionId: "allow", answeredByUserId: "u-admin", answeredAt: new Date().toISOString(), answeredByKind: "delegate" as const },
      { optionId: "allow", answeredByUserId: OPERATOR_USER_ID, answeredAt: new Date().toISOString(), answeredByKind: "person" as const }
    ]) {
      expect(personAnswered(answer), JSON.stringify(answer)).toBe(false);
    }
    expect(personAnswered({ optionId: "allow", answeredByUserId: "u-admin", answeredAt: new Date().toISOString(), answeredByKind: "person" })).toBe(true);
  });

  it("not a yes to a question that showed another effect", async () => {
    const { work, question } = await asked();
    getDb().prepare("UPDATE records SET json = json_set(json, '$.decision.mustAsk[0].fingerprint', 'other') WHERE id = ?").run(question.id);
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "allow" })).ok).toBe(true);
    expect((await door(work.commit)).allowed).toBe(false);
  });
});

describe("how the owner is asked", () => {
  it("once a day, in the day's group of questions that only the owner decides, whatever is combined meanwhile", async () => {
    appMerge(cap(2000));
    await ask();
    expect(mainDoorQuestions()).toHaveLength(1);
    const [question] = mainDoorQuestions();
    expect(question.decision!.batchId).toMatch(/:must-ask$/);
    expect(question.title).toMatch(/^Needs your yes before it goes live \(money and spending limits\)/);
    appMerge(cap(5000));
    await ask(new Date(DAY.getTime() + 3_600_000));
    expect(mainDoorQuestions().map(({ id }) => id)).toEqual([question.id]);
    // The next day it shows what waits then, and the question about an earlier state of it is withdrawn.
    await ask(NEXT_DAY);
    const [next] = mainDoorQuestions();
    expect(next.id).not.toBe(question.id);
    expect(next.detail).toMatch(/from \$?20 to \$?5000/);
    expect(mainDoorQuestions()).toHaveLength(1);
  });

  it("not at all when nothing waits", async () => {
    appMerge({ "lib/a.ts": "export const a = 2;\n" });
    await ask();
    expect(mainDoorQuestions()).toEqual([]);
  });

  it("withdraws a question whose effect no longer waits", async () => {
    appMerge(cap(2000));
    await ask();
    const [question] = mainDoorQuestions();
    appMerge(cap(20));
    await ask(NEXT_DAY);
    expect(mainDoorQuestions()).toEqual([]);
    expect(getAttentionItem(question.id)!.status).not.toBe("open");
  });

  it("asks again about the same merges when their question was withdrawn and the effect waits once more", async () => {
    appMerge(cap(2000));
    await ask();
    const [question] = mainDoorQuestions();
    withdrawDecision(PROJECT, question.decision!.dedupeKey);
    await ask(NEXT_DAY);
    const [again] = mainDoorQuestions();
    expect(again?.id).toBeDefined();
    expect(again.id).not.toBe(question.id);
  });

  it("does not ask again while an undo the owner asked for waits to be made", async () => {
    appMerge(cap(2000));
    await ask();
    const [question] = mainDoorQuestions();
    await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" });
    await ask(NEXT_DAY);
    expect(mainDoorQuestions()).toEqual([]);
  });
});

describe("undoing what the owner rejects", () => {
  async function rejected(extra: () => void = () => undefined) {
    const raised = appMerge({ ...cap(2000), "lib/uses.ts": "export const use = 1;\n" });
    extra();
    await ask();
    const [question] = mainDoorQuestions();
    return { raised, question };
  }

  it("reverts it on rf/integration with one commit of its own, and later work that built on it; other work stays", async () => {
    const { raised, question } = await rejected(() => {
      appMerge({ "lib/uses.ts": "export const use = 2;\n" });
      appMerge({ "lib/b.ts": "export const b = 1;\n" });
    });
    expect(question.detail).toMatch(/Undoing it also takes out later work that changed the same files/);
    const tip = integrationTip()!;
    expect((await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" })).ok).toBe(true);
    const undone = applyRequestedReverts(PROJECT, { mode: "real" })!;
    expect(git(shared(), "rev-parse", `${undone}^1`)).toBe(tip);
    expect(integrationTip()).toBe(undone);
    expect(fileAt(undone, CAPS)).toBe(fileAt(main(), CAPS));
    expect(fileAt(undone, "lib/uses.ts")).toBeUndefined();
    expect(fileAt(undone, "lib/b.ts")).toBe("export const b = 1;");
    expect(git(shared(), "log", "-1", "--format=%B", undone)).toContain(`RF-Undone-For-Decision: ${question.id}`);
    expect(listAutopilotAudit(PROJECT, 50).some((entry) => entry.ruleId === "must_ask_reverted" && entry.refs?.commit === undone)).toBe(true);
    // The undo is a step the app made, and what it leaves may go live.
    expect(await door(undone)).toMatchObject({ allowed: true });
    expect(raised.commit).not.toBe(undone);
  });

  it("keeps later work on a shared file where git can: only the step that brought it in is reverted", async () => {
    const lines = (first: string, last: string) => [first, ...Array.from({ length: 20 }, (_, at) => `- line ${at}`), last, ""].join("\n");
    moveIntegration({ "PLAN.md": lines("- a", "- z") });
    git(shared(), "update-ref", `refs/remotes/origin/${defaultBranch()}`, integrationTip()!);
    const raised = appMerge({ ...cap(2000), "PLAN.md": lines("- a, raised", "- z") });
    const later = appMerge({ "PLAN.md": lines("- a, raised", "- z, later") });
    await ask();
    const [question] = mainDoorQuestions();
    await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" });
    const undone = applyRequestedReverts(PROJECT, { mode: "real" })!;
    expect(fileAt(undone, CAPS)).toBe(fileAt(main(), CAPS));
    expect(fileAt(undone, "PLAN.md")).toBe(lines("- a", "- z, later").trimEnd());
    expect(git(shared(), "log", "-1", "--format=%B", undone)).toContain(`Undone: ${raised.commit.slice(0, 12)} (${raised.id})`);
    expect(git(shared(), "log", "-1", "--format=%B", undone)).not.toContain(later.id);
    expect(await door(undone)).toMatchObject({ allowed: true });
  });

  it("is open to the operator, which may send work back", async () => {
    admitOperator();
    const { question } = await rejected();
    expect((await answerDecision({ itemId: question.id, user: { id: OPERATOR_USER_ID }, optionId: "revert" })).ok).toBe(true);
    expect(applyRequestedReverts(PROJECT, { mode: "real" })).toBeDefined();
  });

  it("does not loop: the undo raises no question, and a request carried out once is not carried out again", async () => {
    const { question } = await rejected();
    await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" });
    const undone = applyRequestedReverts(PROJECT, { mode: "real" });
    expect(undone).toBeDefined();
    expect(applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
    answerMainDoor(getAttentionItem(question.id)!, "revert", () => undefined);
    expect(applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
    expect(integrationTip()).toBe(undone);
    await ask(NEXT_DAY);
    expect(mainDoorQuestions()).toEqual([]);
  });

  it("a revert of the undo brings the effect back: it is asked about again, saying so, and not undone by itself", async () => {
    const { question } = await rejected();
    await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" });
    const undone = applyRequestedReverts(PROJECT, { mode: "real" })!;
    const back = appMerge(cap(2000));
    expect((await door(back.commit)).allowed).toBe(false);
    await ask(NEXT_DAY);
    const [again] = mainDoorQuestions();
    expect(again.id).not.toBe(question.id);
    expect(again.detail).toMatch(/It was undone before on an answer/);
    expect(applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
    expect(integrationTip()).toBe(back.commit);
    expect(undone).not.toBe(back.commit);
  });

  it("tells a person after three failed tries, and tries no more", async () => {
    const { question } = await rejected();
    await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" });
    // rf/integration no longer builds on main: the steps since main cannot be read, so no undo can be made.
    const tree = git(shared(), "rev-parse", "HEAD^{tree}");
    const orphan = git(shared(), "-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", tree, "-m", "unrelated");
    git(shared(), "update-ref", "refs/heads/rf/integration", orphan);
    const failed = () => listAttentionItems({ projectIds: [PROJECT] }).filter(({ title }) => title === "The app could not undo work you rejected");
    for (const _ of [1, 2]) expect(applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
    expect(failed()).toEqual([]);
    expect(applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
    expect(failed()).toHaveLength(1);
    expect(failed()[0].detail).toContain("could not be read");
    applyRequestedReverts(PROJECT, { mode: "real" });
    expect(failed()).toHaveLength(1);
    expect(integrationTip()).toBe(orphan);
  });

  it("makes no commit when what was rejected is gone already", async () => {
    const { question } = await rejected();
    appMerge({ ...cap(20), "lib/uses.ts": null });
    const tip = integrationTip();
    await answerDecision({ itemId: question.id, user: PERSON, optionId: "revert" });
    expect(applyRequestedReverts(PROJECT, { mode: "real" })).toBeUndefined();
    expect(integrationTip()).toBe(tip);
  });

  it("takes out each file back to before the first undone step that changed it", () => {
    const steps = ["s1", "s2", "s3", "s4", "s5"];
    const files = new Map([
      ["s1", ["x.ts"]],
      ["s2", ["cap.ts"]],
      ["s3", ["x.ts", "y.ts"]],
      ["s4", ["y.ts", "cap.ts"]],
      ["s5", ["z.ts"]]
    ]);
    const undo = revertSet(steps, files, { files: ["cap.ts"], culprits: [] });
    expect(undo.steps).toEqual(["s2", "s4"]);
    expect([...undo.files]).toEqual([
      ["cap.ts", "s2"],
      ["y.ts", "s4"]
    ]);
    // A later step that changed a file an undone one changed is undone too, transitively.
    const more = revertSet(["a", "b", "c"], new Map([["a", ["cap.ts", "p.ts"]], ["b", ["p.ts", "q.ts"]], ["c", ["q.ts"]]]), { files: ["cap.ts"], culprits: [] });
    expect(more.steps).toEqual(["a", "b", "c"]);
  });
});

describe("what stops the merge itself", () => {
  it.each([
    ["docs/security/must-ask.md", true],
    ["AGENTS.md", true],
    ["docs/architecture/builder-instructions.md", true],
    [".github/workflows/ci.yml", true],
    ["scripts/deploy-web.sh", true],
    ["scripts/host-updater.sh", true],
    ["package.json", true],
    ["tests/setup.ts", true],
    ["vitest.config.ts", true],
    ["Dockerfile", true],
    ["sub/.gitattributes", true],
    ['"lib/a\\tb.ts"', true],
    [undefined, true],
    ["lib/autonomy/guards.ts", false],
    ["lib/must-ask/gate.ts", false],
    ["docker-compose.yml", false],
    ["tests/gate-conformance/plan.test.ts", false],
    ["app/(workspace)/admin/actions.ts", false],
    // Look-alikes of the files that do.
    ["lib/docs/a.ts", false],
    ["lib/AGENTS.ts", false],
    ["lib/scripts/run.ts", false]
  ])("%s: %s", (path, atMerge) => {
    expect(takesEffectAtMerge({ path, key: `place:${path}` })).toBe(atMerge);
  });

  it("a secret in the code, and a file that could not be read, wherever they are: pushing rf/integration publishes them", () => {
    for (const key of ["secret:lib/config.ts", "unread:lib/a.ts", "unread:change"]) expect(takesEffectAtMerge({ path: "lib/config.ts", key })).toBe(true);
    // Look-alikes of the keys.
    for (const key of ["secrets:lib/config.ts", "place:lib/secret.ts", "limit:lib/unread.ts"]) expect(takesEffectAtMerge({ path: "lib/config.ts", key })).toBe(false);
  });
});
