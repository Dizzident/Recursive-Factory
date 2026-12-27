/**
 * A merge whose reasons to be held could not all be worked out, with real git (decision 0066, "One place for a held
 * merge"): it is held with the reasons known so far and "The app could not check everything", which no yes answers; it is
 * never combined, no question is put to the person, the app tries again by itself, and after repeated failures it says so
 * once. Faked: every Claude run, and each place that throws when asked to; where a module is loaded before this file's
 * mocks (the test setup loads it), the stored record it reads is broken instead, as a damaged record would be.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const startAgent = vi.hoisted(() => vi.fn(async (input: { sessionId: string; message?: string }) => ({ ok: true as const, runtimeSessionId: `rs-${input.sessionId}`, alreadyRunning: false })));
/** Which place throws in the next run. */
const throws = vi.hoisted(() => ({ at: "" }));
const boom = vi.hoisted(() => (place: string) => {
  if (throws.at === place) throw new Error(`${place} broke`);
});
vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/claude/one-shot", async (original) => ({ ...(await original<object>()), runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" })) }));
vi.mock("@/lib/claude/background-runtime", async (original) => ({ ...(await original<object>()), startAgentInBackground: startAgent }));
vi.mock("@/lib/integration-review", async (original) => {
  const actual = await original<typeof import("@/lib/integration-review")>();
  return {
    ...actual,
    reasonsBeforeOwners: vi.fn((...args: Parameters<typeof actual.reasonsBeforeOwners>) => (boom("before owners"), actual.reasonsBeforeOwners(...args))),
    reviewMergedChange: vi.fn(async (...args: Parameters<typeof actual.reviewMergedChange>) => (boom("review"), actual.reviewMergedChange(...args)))
  };
});
vi.mock("@/lib/autonomy/who-accepted", async (original) => {
  const actual = await original<typeof import("@/lib/autonomy/who-accepted")>();
  return { ...actual, waitsForPerson: vi.fn((...args: Parameters<typeof actual.waitsForPerson>) => (boom("needs a person"), actual.waitsForPerson(...args))) };
});

import { carryPoints } from "@/lib/autonomy/carried-escalations";
import { evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import { resumeIntegrations, runIntegration, UNCHECKED_NOTICE_AFTER } from "@/lib/integration";
import { answerDecision, requestDecision } from "@/lib/autonomy/decisions";
import { getDb } from "@/lib/db/connection";
import { getSessionById, integrationOwnerAnswersKey, listAttentionItems, listPlaybookRuns, listPlaybooks, patchSession, readMetadataValue, setPlaybookBuilderInstructions, setProjectMaxParallelSessions, writeMetadataValue } from "@/lib/mock-db";
import { allowedBy } from "@/lib/must-ask/answers";
import { holdReasonKind } from "@/lib/must-ask/hold-reasons";
import { raiseMainDoorQuestions, setGitHubMainForTests } from "@/lib/must-ask/main-door";
import { PROJECT } from "./autonomy-helpers";
import { fakeOwners } from "./gate-conformance/owners";
import { finishedSession, freshProject, git, githubMainIsMainTip, handOver, integrationTip, moveIntegration, repository, runner, shared } from "./gate-conformance/repository";

beforeEach(() => {
  throws.at = "";
  githubMainIsMainTip();
  startAgent.mockClear();
  freshProject();
  setProjectMaxParallelSessions(PROJECT, 4);
  repository({ "lib/auth/session.ts": "export const sessionHours = 1;\n" });
});
afterEach(() => {
  setGitHubMainForTests(undefined);
  vi.unstubAllEnvs();
});

/** How often an owner was asked at the merge. */
let ownerCalls = 0;
const integrateWith = (owners: ReturnType<typeof fakeOwners>) => runIntegration(PROJECT, { mode: "real", runner: runner(), owner: { oneShot: (input) => ((ownerCalls += 1), owners.oneShot(input)) }, startAgent: startAgent as never, push: vi.fn(() => ({ ok: false as const, errorCode: "git_failure" as const, errorDescription: "no pushes in tests" })) as never });
const integrate = () => integrateWith(fakeOwners());
const state = (id: string) => getSessionById(id)!.integrationState!;
const reasons = (id: string) => state(id).mustAskHeld!.effects.flatMap((effect) => holdReasonKind(effect) ?? []).sort();
const patchState = (id: string, more: object) => patchSession(id, { integrationState: { ...state(id), ...more } });

/** Accepted work whose merge would take hold at once, handed over to be combined. */
async function accepted() {
  const work = finishedSession({ files: { "lib/auth/session.ts": "export const sessionHours = 4;\n" } });
  await evaluateFinishedSession(work.id, { runner: runner(), owner: { oneShot: fakeOwners().oneShot, gitMode: "real" }, startAgent: startAgent as never, gitMode: "real" });
  expect(getSessionById(work.id)!.status).toBe("completed");
  moveIntegration({ "lib/other.ts": "export const other = 1;\n" });
  handOver();
  return work;
}

describe("a merge whose reasons could not all be worked out", () => {
  it.each([
    ["the reasons before the owners, as a whole", "before owners"],
    ["the owners' points left unanswered (a damaged record)", "unanswered"],
    ["what a person kept out and what the last review asked (a damaged record)", "kept out"],
    ["whether it waits for a person", "needs a person"],
    ["the review, anywhere inside it", "review"]
  ])("is held, never combined and asked about, when %s throws: with the reasons known and one no yes answers", async (_name, place) => {
    const work = await accepted();
    // A person kept it out before, and an owner left a point for a person: reasons that do not need the owners.
    patchState(work.id, { personMustAccept: true, reacceptanceRequired: true });
    carryPoints(work.id, [{ ownerId: "o", ownerName: "Security", kind: "escalate", text: "A point for a person." }]);
    if (place === "unanswered") patchSession(work.id, { carriedEscalations: "broken" as never });
    if (place === "kept out") patchState(work.id, { reviewRequests: "broken" });
    const before = integrationTip();
    throws.at = place;
    await integrate();
    expect(state(work.id).status).toBe("awaiting_review");
    expect(integrationTip()).toBe(before);
    const kinds = reasons(work.id);
    expect(kinds).toContain("unchecked");
    expect(kinds).not.toContain("not_reviewed");
    // What was worked out before the failure is kept: never fewer reasons because something threw.
    if (!["before owners", "kept out"].includes(place)) expect(kinds).toContain("kept_out");
    if (!["before owners", "unanswered"].includes(place)) expect(kinds).toContain("unanswered");
    if (["unanswered", "review"].includes(place)) expect(kinds).toContain("needs_person");
    await raiseMainDoorQuestions(new Date(Date.now() + 3 * 86_400_000), { mode: "real" });
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ decision }) => decision?.action.type === "record_only")).toEqual([]);
  });

  // The reviewer's finding 1 on f910d0ed: kept-out work whose review throws twice was combined on the yes to "No owner has looked".
  it("keeps work a person kept out held through two failed reviews, and checks it again by itself", async () => {
    const work = await accepted();
    patchState(work.id, { personMustAccept: true, reacceptanceRequired: true });
    const before = integrationTip();
    throws.at = "review";
    await integrate();
    expect(reasons(work.id)).toEqual(["kept_out", "needs_person", "unchecked"]);
    // Not before an hour has passed; then it is queued by itself.
    resumeIntegrations();
    expect(state(work.id).status).toBe("awaiting_review");
    patchState(work.id, { updatedAt: new Date(Date.now() - 61 * 60_000).toISOString() });
    resumeIntegrations();
    expect(state(work.id).status).toBe("queued");
    await integrate();
    expect(state(work.id).status).toBe("awaiting_review");
    expect(reasons(work.id)).toEqual(["kept_out", "needs_person", "unchecked"]);
    expect(integrationTip()).toBe(before);
    expect(state(work.id).unchecked).toEqual({ failures: 2 });
    // The wait doubles: an hour after the second failure is not enough.
    patchState(work.id, { updatedAt: new Date(Date.now() - 61 * 60_000).toISOString() });
    resumeIntegrations();
    expect(state(work.id).status).toBe("awaiting_review");
    // Once it can be checked, it is held for the person's answer about what was kept out.
    throws.at = "";
    patchState(work.id, { updatedAt: new Date(Date.now() - 121 * 60_000).toISOString() });
    resumeIntegrations();
    await integrate();
    expect(reasons(work.id)).toContain("kept_out");
    expect(reasons(work.id)).not.toContain("unchecked");
    expect(state(work.id).unchecked).toBeUndefined();
  });

  it(`says so once, in a notice, after ${UNCHECKED_NOTICE_AFTER} failures in a row, and keeps trying`, async () => {
    const work = await accepted();
    throws.at = "review";
    const notices = () => listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ title }) => title === "The app could not check a piece of finished work");
    for (let round = 1; round <= UNCHECKED_NOTICE_AFTER + 2; round += 1) {
      if (round > 1) {
        patchState(work.id, { updatedAt: new Date(Date.now() - 2 * 86_400_000).toISOString() });
        resumeIntegrations();
        expect(state(work.id).status).toBe("queued");
      }
      await integrate();
      expect(notices()).toHaveLength(round >= UNCHECKED_NOTICE_AFTER ? 1 : 0);
    }
    expect(notices()[0].detail).not.toMatch(/\bgit\b|terminal|merge it|by hand/i);
  });

  // Team-lead's review of a85b5824, point 2: "Could not check everything" must not wait for good or pay again and again.
  // A step after the owners cannot be made to throw here (the module is loaded before this file's mocks), so an owner
  // who cannot look stands in for the failure after the first owner answered: the same store serves both.
  /** How many owners' answers are kept for the session: the one owner who looked, Security, when the Quality Manager fails. */
  const keptAnswers = (id: string) => Object.keys((JSON.parse(readMetadataValue(integrationOwnerAnswersKey(id)) || "null") as { answers?: object } | null)?.answers ?? {}).length;

  it("stores each owner's answer as it comes, and does not pay for it again on the next try of the same change, until a review finishes", async () => {
    const work = await accepted();
    const stored = () => readMetadataValue(integrationOwnerAnswersKey(work.id)) ?? "";
    ownerCalls = 0;
    await integrateWith(fakeOwners({ quality: "fails" }));
    expect(state(work.id).status).toBe("awaiting_review");
    // The answer of the owner who looked is kept, although the try ended without every owner's answer.
    expect(keptAnswers(work.id)).toBe(1);
    const paid = ownerCalls;
    expect(paid).toBe(2);
    // The next try of the same commit and result asks only the owner who could not look.
    patchState(work.id, { updatedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), heldSince: { ...state(work.id).heldSince!, since: new Date().toISOString() } });
    resumeIntegrations();
    expect(state(work.id).status).toBe("queued");
    await integrateWith(fakeOwners());
    expect(ownerCalls).toBe(paid + 1);
    expect(state(work.id).status).toBe("merged");
    // The review finished: nothing is kept for a later review.
    expect(stored()).toBe("");
  });

  // Team-lead's rule of 2026-12-27: a stored answer is keyed by the whole prompt that owner gets, the commit included.
  describe("an owner's stored answer is not reused for another prompt", () => {
    const security = () => listPlaybooks({ projectIds: [PROJECT] }).find((playbook) => playbook.templateKey === "security-owner")!;
    async function firstTry() {
      const work = await accepted();
      ownerCalls = 0;
      await integrateWith(fakeOwners({ quality: "fails" }));
      expect(keptAnswers(work.id)).toBe(1);
      expect(ownerCalls).toBe(2);
      patchState(work.id, { updatedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(), heldSince: { ...state(work.id).heldSince!, since: new Date().toISOString() } });
      resumeIntegrations();
      expect(state(work.id).status).toBe("queued");
      return work;
    }

    it("asks the owner again when its instructions changed between two tries of the same change", async () => {
      await firstTry();
      getDb().prepare("UPDATE records SET json = json_set(json, '$.instructions', ?) WHERE id = ?").run(`${security().instructions}\nA new rule.`, security().id);
      await integrateWith(fakeOwners());
      expect(ownerCalls).toBe(4);
    });

    // Review of ce0e8fab: the key is the call as it would be sent, documents part included, not a list of fields.
    it("asks the owner again when its accepted instructions to planners and builders changed between two tries, with no person and no new version", async () => {
      await firstTry();
      const content = "# Instructions for planners and builders\n\n- [when: always] Never log a session cookie. (why: it signs a person in)\n";
      const scratch = join(shared(), ".git", "rule-blob.txt");
      writeFileSync(scratch, content);
      const blobId = git(shared(), "hash-object", "-w", "--no-filters", scratch);
      handOver();
      setPlaybookBuilderInstructions(security().id, { path: "docs/security/builder-instructions.md", blobId, content, acceptedAt: new Date().toISOString(), firstAcceptedAt: new Date().toISOString(), sessionId: "s-other" });
      await integrateWith(fakeOwners());
      expect(ownerCalls).toBe(4);
    });

    it("asks the owner again when its owned paths were widened between two tries, also where the change touches none of the new ones", async () => {
      await firstTry();
      getDb().prepare("UPDATE records SET json = json_set(json, '$.ownedPaths', json(?)) WHERE id = ?").run(JSON.stringify([...security().ownedPaths!, "docs/security/extra/**"]), security().id);
      await integrateWith(fakeOwners());
      expect(ownerCalls).toBe(4);
    });

    it("uses the stored answer for exactly the same call, and does all that follows the call again with it", async () => {
      const work = await firstTry();
      const runs = () => listPlaybookRuns(security().id).filter(({ status, owner }) => status === "completed" && owner?.verdict?.decision === "approve").length;
      const before = runs();
      await integrateWith(fakeOwners());
      // One call more, for the owner who could not look; Security's answer is used again, and its run is recorded anew
      // with its verdict, as after a call.
      expect(ownerCalls).toBe(3);
      expect(runs()).toBe(before + 1);
      expect(state(work.id).status).toBe("merged");
    });

    // Team-lead's point 2: the raw answer is stored, and all that follows the call runs again on reuse with this version of
    // the app. A stored text that this version reads otherwise than the one that stored it (here: a wider redaction) is
    // read as this version reads it.
    it("processes a stored answer again with this version of the app, as after an update", async () => {
      const work = await firstTry();
      const key = integrationOwnerAnswersKey(work.id);
      const kept = JSON.parse(readMetadataValue(key)!) as { answers: Record<string, string> };
      const older = JSON.stringify({ decision: "approve", summary: "Fine as stored before an update. password: hunter2hunter2", unnamedLoosenings: [] });
      writeMetadataValue(key, JSON.stringify({ ...kept, answers: Object.fromEntries(Object.keys(kept.answers).map((each) => [each, older])) }));
      await integrateWith(fakeOwners());
      expect(ownerCalls).toBe(3);
      const [run] = listPlaybookRuns(security().id).filter(({ status, owner }) => status === "completed" && owner?.verdict?.summary?.includes("as stored before an update"));
      expect(run).toBeDefined();
      expect(JSON.stringify(run)).not.toContain("hunter2hunter2");
    });

    it.each([
      ["that redaction would change, so that no secret is stored", { decision: "approve", summary: "Fine. password: hunter2hunter2", unnamedLoosenings: [] }],
      ["that is no valid verdict, so that the owner is not left unable to answer for good", { decision: "perhaps", summary: "Hm." }]
    ])("keeps no answer %s", async (_why, said) => {
      const work = await accepted();
      await integrateWith(fakeOwners({ quality: "fails", security: said }));
      expect(keptAnswers(work.id)).toBe(0);
    });

    it("asks the owner again for another commit with the same result", async () => {
      const work = await firstTry();
      // The same files under another commit: the merge's result is the same, the commit is not.
      const head = git(work.folder, "rev-parse", "HEAD");
      const other = git(work.folder, "commit-tree", `${head}^{tree}`, "-p", `${head}^`, "-m", "the same work again");
      git(work.folder, "update-ref", `refs/heads/${work.branch}`, other);
      handOver();
      await integrateWith(fakeOwners());
      expect(ownerCalls).toBe(4);
    });

    it("keeps the owners' stored answers after a person's Not now in the day's question, which tells an owner nothing new", async () => {
      const work = await accepted();
      await integrateWith(fakeOwners({ quality: "fails" }));
      expect(keptAnswers(work.id)).toBe(1);
      const { item } = requestDecision({ projectId: PROJECT, ruleId: "owner_review", dedupeKey: `main_door:${PROJECT}:t`, title: "Changes wait for you", context: "C.", question: "Q?", options: [{ id: "undo-0", label: "Send it back", description: "" }, { id: "later", label: "Not now", description: "" }], action: { type: "record_only", topic: "main_door", main: "e".repeat(40), tip: "f".repeat(40), files: [], culprits: [], groups: [{ files: [], culprits: [], fingerprints: [], held: { sessionId: work.id, tree: "t" } }] } });
      await answerDecision({ itemId: item.id, user: { id: "u-admin" }, optionId: "later" });
      expect(keptAnswers(work.id)).toBe(1);
    });

    it("forgets the owners' stored answers after a person's answer about the session", async () => {
      const work = await accepted();
      await integrateWith(fakeOwners({ quality: "fails" }));
      expect(keptAnswers(work.id)).toBe(1);
      const { item } = requestDecision({ projectId: PROJECT, ruleId: "owner_review", dedupeKey: `integration_review:${work.id}:t`, title: "Finished work waits for you", context: "C.", question: "Q?", options: [{ id: "send_back", label: "Send it back", description: "" }, { id: "keep_out", label: "Keep it out", description: "" }], action: { type: "integration_review", sessionId: work.id, tree: "t" } });
      await answerDecision({ itemId: item.id, user: { id: "u-admin" }, optionId: "keep_out" });
      expect(readMetadataValue(integrationOwnerAnswersKey(work.id)) ?? "").toBe("");
    });
  });

  it(`asks the person after ${UNCHECKED_NOTICE_AFTER} failures in the day's question, with only Send it back and Not now, and says the app could not check it`, async () => {
    const work = await accepted();
    throws.at = "review";
    for (let round = 1; round <= UNCHECKED_NOTICE_AFTER; round += 1) {
      if (round > 1) {
        patchState(work.id, { updatedAt: new Date(Date.now() - 2 * 86_400_000).toISOString() });
        resumeIntegrations();
      }
      await integrate();
      const asked = () => listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ decision }) => decision?.action.type === "record_only");
      await raiseMainDoorQuestions(new Date(Date.now() + round * 86_400_000), { mode: "real" });
      expect(asked()).toHaveLength(round >= UNCHECKED_NOTICE_AFTER ? 1 : 0);
    }
    const [item] = listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ decision }) => decision?.action.type === "record_only");
    expect(item.decision!.options.map(({ id }) => id)).toEqual(["revert", "later"]);
    expect(item.detail).toContain("This cannot be added as it is. The app could not check it");
    expect(item.detail).not.toMatch(/\bgit\b|terminal|merge it|by hand/i);
    // An Allow, were it sent, lets nothing in: no option allows what the app could not check.
    expect(allowedBy(item.decision!, "allow")).toEqual([]);
    expect(await answerDecision({ itemId: item.id, user: { id: "u-admin" }, optionId: "allow" })).toMatchObject({ ok: false });
    startAgent.mockClear();
    const said = await answerDecision({ itemId: item.id, user: { id: "u-admin" }, optionId: "revert" });
    expect((said as { outcome?: string }).outcome).toContain("Sent back to an agent.");
    expect(startAgent.mock.calls.some(([input]) => input.sessionId === work.id)).toBe(true);
  });
});
