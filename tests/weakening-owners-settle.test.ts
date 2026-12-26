/**
 * The owners settle a loosening without the project's owner when Security says it cannot be exploited and no owner
 * disagrees (owner, in chat on 2026-12-26; docs/security/policy.md section 7). What may be marked for them
 * (`decideWeakening`), what turns the mark into a settlement (`settleWeakeningByOwners`), and what the owner reads.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/claude/one-shot", async (original) => ({ ...(await original<object>()), runClaudeOneShot: vi.fn(async () => ({ ok: false, reason: "no Claude in tests", code: "auth_unavailable" })) }));

import { evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import { getDb } from "@/lib/db/connection";
import { getSessionById, listAttentionItems, listAutopilotAudit } from "@/lib/mock-db";
import type { OwnerDecisionSummary } from "@/lib/playbooks/owner-review";
import { settleWeakeningByOwners } from "@/lib/playbooks/owner-review";
import { decideWeakening, onlyForOwners } from "@/lib/playbooks/weakening-clearance";
import { ownerAnswered } from "@/lib/workflows/steps/delivery";
import type { DocumentFinding, WeakeningVerdict } from "@/lib/playbooks/weakening-clearance";
import { PROJECT } from "./autonomy-helpers";
import { fakeOwners } from "./gate-conformance/owners";
import { finishedSession, freshProject, repository, runner } from "./gate-conformance/repository";

const MODEL = "docs/security/threat-model.md";
const LOG = "docs/security/change-log.md";
const REASON = "Only the operator reads it, and it holds nothing secret.";
const doc = (file = MODEL, more: Partial<DocumentFinding> = {}): DocumentFinding => ({ file, hard: [], said: [], flagged: ["Operators are allowed to read this file."], ...more });
const weakens = (file = MODEL, more: Partial<WeakeningVerdict> = {}): WeakeningVerdict => ({ file, verdict: "weakens", reason: "It lets operators read the file.", exploit: "not_exploitable", exploitReason: REASON, ...more });
const decide = (input: Partial<Parameters<typeof decideWeakening>[0]> = {}) =>
  decideWeakening({ ownersMaySettle: true, documents: [doc()], securityOwner: true, ownAnswer: "approve", verdicts: [weakens()], citable: new Set(), ...input });

describe("what Security's answer may mark for the owners", () => {
  it("a loosening it judged not exploitable, with its reason, in a review it approved and saw whole", () => {
    const result = decide();
    expect(result.remaining).toEqual([{ file: MODEL, why: "Security found that it weakens a policy: It lets operators read the file.", verdict: true, ownersMay: { loosened: "It lets operators read the file.", reason: REASON } }]);
    expect(onlyForOwners(result)).toBe(true);
  });

  it.each<[string, Partial<Parameters<typeof decideWeakening>[0]>]>([
    ["a plan, or any caller that does not ask for it", { ownersMaySettle: undefined }],
    ["another owner's verdict", { securityOwner: false }],
    ["another owner's verdict on a file in which the word check found nothing", { securityOwner: false, documents: [doc(MODEL, { flagged: [] })] }],
    ["Security did not approve the change", { ownAnswer: "escalate" }],
    ["Security asked for changes", { ownAnswer: "request_changes" }],
    ["part of the material was cut", { materialCut: true }],
    ["a diff or note was cut or hidden", { notAllShown: true }],
    ["exploitable", { verdicts: [weakens(MODEL, { exploit: "exploitable" })] }],
    ["cannot tell", { verdicts: [weakens(MODEL, { exploit: "cannot_tell" })] }],
    ["no word on it", { verdicts: [weakens(MODEL, { exploit: undefined, exploitReason: undefined })] }],
    ["not exploitable without a reason", { verdicts: [weakens(MODEL, { exploitReason: "  " })] }],
    ["cannot judge whether it weakens", { verdicts: [weakens(MODEL, { verdict: "cannot_judge" })] }],
    ["two entries that disagree", { verdicts: [weakens(), weakens(MODEL, { exploit: "exploitable" })] }],
    ["a loosening in another, unchanged file", { verdicts: [weakens("docs/security/other.md")] }],
    ["a file outside the security documents", { documents: [doc("lib/a.ts")], verdicts: [weakens("lib/a.ts")] }],
    ["a quoted path", { documents: [doc('"docs/security/a\\tb.md"')], verdicts: [weakens('"docs/security/a\\tb.md"')] }],
    ["the security policy", { documents: [doc("docs/security/policy.md")], verdicts: [weakens("docs/security/policy.md")] }],
    ["the host safety list", { documents: [doc("docs/security/host-safety-list.md")], verdicts: [weakens("docs/security/host-safety-list.md")] }],
    ["the must-ask list", { documents: [doc("docs/security/must-ask.md")], verdicts: [weakens("docs/security/must-ask.md")] }],
    ["the builder instructions", { documents: [doc("docs/security/builder-instructions.md")], verdicts: [weakens("docs/security/builder-instructions.md")] }],
    ["a change log the change takes a line out of", { documents: [doc(LOG, { removesLines: true })], verdicts: [weakens(LOG)] }],
    ["what the word check finds that nothing clears", { documents: [doc(MODEL, { hard: ["removes 1 known risk entry (2. Backups)"] })] }],
    ["a file that was not read in full", { documents: [doc(MODEL, { problem: "was not shown in full to the reviewer" })] }]
  ])("not when %s", (_name, input) => {
    const result = decide(input);
    expect(result.remaining.length).toBeGreaterThan(0);
    expect(result.remaining.some((entry) => entry.ownersMay)).toBe(false);
    expect(onlyForOwners(result)).toBe(false);
  });

  it("nothing else in the change that still asks: then the question stays with the person", () => {
    const result = decide({ documents: [doc(), doc("docs/security/policy.md")], verdicts: [weakens(), weakens("docs/security/policy.md")] });
    expect(result.remaining.find((entry) => entry.file === MODEL)?.ownersMay).toBeDefined();
    expect(onlyForOwners(result)).toBe(false);
  });

  it("a change-log line that names a new loosening Security judged not exploitable, in a log the change only adds to", () => {
    const said = ["- 2026-12-26, s-9: loosens the session length; a weakening the owners settle."];
    const entry: WeakeningVerdict = { file: LOG, verdict: "does_not_weaken", reason: "The line only records it.", changeLog: "new_loosening", exploit: "not_exploitable", exploitReason: "A longer session needs the same sign-in." };
    const result = decide({ documents: [doc(LOG, { said, flagged: said })], verdicts: [entry] });
    expect(result.remaining).toMatchObject([{ file: LOG, ownersMay: { loosened: said[0], reason: "A longer session needs the same sign-in." } }]);
    for (const other of [{ changeLog: "cannot_tell" as const }, { exploit: "cannot_tell" as const }, { exploitReason: undefined }]) {
      expect(onlyForOwners(decide({ documents: [doc(LOG, { said, flagged: said })], verdicts: [{ ...entry, ...other }] }))).toBe(false);
    }
    expect(onlyForOwners(decide({ documents: [doc(LOG, { said, flagged: said, removesLines: true })], verdicts: [entry] }))).toBe(false);
    // A second entry about the line that is unsure.
    expect(onlyForOwners(decide({ documents: [doc(LOG, { said, flagged: said })], verdicts: [entry, { ...entry, exploit: "cannot_tell" }] }))).toBe(false);
    // Not where no decision may be cited at all, as in a plan's review.
    expect(onlyForOwners(decide({ documents: [doc(LOG, { said, flagged: said })], verdicts: [entry], ownersMaySettle: undefined }))).toBe(false);
  });
});

describe("what turns the mark into a settlement", () => {
  const security = (more: Partial<OwnerDecisionSummary> = {}): OwnerDecisionSummary => ({
    ownerId: "pb-security",
    ownerName: "Security",
    decision: "escalate",
    summary: "This change weakens a security policy, or may.",
    recommendation: "Only approve this if you really want the policy relaxed.",
    security: { ownAnswer: "approve", notShown: false, weakened: [MODEL] },
    files: [MODEL],
    ownersMaySettle: { entries: [{ file: MODEL, loosened: "It lets operators read the file.", reason: REASON }], cleared: [] },
    ...more
  });
  const quality = (more: Partial<OwnerDecisionSummary> = {}): OwnerDecisionSummary => ({ ownerId: "pb-quality", ownerName: "Quality Manager", decision: "approve", summary: "Fine.", files: [MODEL, "lib/a.ts"], reviewsEverything: true, ...more });
  const settle = (decisions: OwnerDecisionSummary[], mustAskFree = true) => {
    settleWeakeningByOwners(decisions, { projectId: PROJECT, sessionId: "s-9", where: "Merge", commit: "a".repeat(40), mustAskFree });
    return decisions;
  };
  const listed = () => listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ title }) => title.startsWith("Loosened rules the owners settled on "));
  const recorded = () => listAutopilotAudit(PROJECT, 50).filter(({ ruleId }) => ruleId === "owners_settled_weakening");

  it("every other owner approved, one of them was shown the file, and nothing on the must-ask list: settled, listed and recorded", () => {
    const [decided] = settle([security(), quality()]);
    expect(decided).toMatchObject({ decision: "approve", settledWeakening: true });
    expect(decided.recommendation).toBeUndefined();
    expect(listed()).toHaveLength(1);
    const { detail } = listed()[0];
    // What was loosened, and Security's reason in its own words.
    for (const part of ["Merge of s-9, commit aaaaaaaaaaaa", `${MODEL}: loosened: It lets operators read the file.`, `Security's reason why it cannot be exploited: "${REASON}"`, "Quality Manager approved"]) expect(detail).toContain(part);
    expect(recorded()).toHaveLength(1);
  });

  it.each<[string, () => OwnerDecisionSummary[], boolean?]>([
    ["no other owner looked", () => [security()]],
    ["another owner escalates", () => [security(), quality({ decision: "escalate" })]],
    ["another owner asks for changes", () => [security(), quality({ decision: "request_changes", reasons: ["Fix it."] })]],
    ["another owner could not review", () => [security(), quality({ decision: "unavailable" })]],
    ["another owner was not shown all of its area", () => [security(), quality({ unseen: ["lib/a.ts"] })]],
    ["another owner's folder did not pass its check", () => [security(), quality({ folderUnverified: true })]],
    ["another owner found a weakening of its own", () => [security(), quality({ weakens: ["x"] })]],
    ["another owner's area holds code that touches hashing, encryption or redaction", () => [security(), quality({ sensitiveCode: true })]],
    ["no other owner was shown the loosened file", () => [security(), quality({ files: ["lib/a.ts"] })]],
    ["the change also does something on the must-ask list, or was not read whole", () => [security(), quality()], false],
    ["two reviews are marked", () => [security(), { ...security(), ownerId: "pb-other", ownerName: "Other", decision: "approve" }, quality()]],
    ["nothing was marked to settle", () => [security({ ownersMaySettle: { entries: [], cleared: [] } }), quality()]],
    ["the marked review is not Security's", () => [security({ security: undefined }), quality()]],
    ["the marked review is no escalation", () => [security({ decision: "request_changes" }), quality()]]
  ])("not when %s", (_name, make, mustAskFree = true) => {
    const decisions = settle(make(), mustAskFree);
    expect(decisions.some((decision) => decision.settledWeakening)).toBe(false);
    // Security's question stays.
    expect(decisions[0].decision).not.toBe("approve");
    expect(listed()).toEqual([]);
    expect(recorded()).toEqual([]);
  });

  it("not when it cannot be put on the day's list whole: what was loosened and why would be cut", () => {
    const long = "A reason that goes on. ".repeat(40);
    const [decided] = settle([security({ ownersMaySettle: { entries: [{ file: MODEL, loosened: long, reason: long }, { file: "docs/security/other.md", loosened: long, reason: long }], cleared: [] } }), quality({ files: [MODEL, "docs/security/other.md"] })]);
    expect(decided.decision).toBe("escalate");
    expect(decided.summary).toContain("could not be put on your daily list");
    expect(recorded()).toEqual([]);
  });

  it.each([["attention_item", "Loosened rules the owners settled"], ["autopilot_audit", "owners_settled_weakening"]])("not when the %s cannot be stored", (type, words) => {
    getDb().exec(`CREATE TRIGGER refuse_entry BEFORE INSERT ON records WHEN NEW.type = '${type}' AND NEW.json LIKE '%${words}%' BEGIN SELECT RAISE(IGNORE); END`);
    try {
      const [decided] = settle([security(), quality()]);
      expect(decided.decision).toBe("escalate");
      expect(decided.settledWeakening).toBeUndefined();
    } finally {
      getDb().exec("DROP TRIGGER IF EXISTS refuse_entry");
    }
  });

  it("a key in Security's words is not written to the list", () => {
    const secret = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
    settle([security({ ownersMaySettle: { entries: [{ file: MODEL, loosened: "It lets operators read the file.", reason: `The token ${secret} is fake.` }], cleared: [] } }), quality()]);
    expect(listed()[0].detail).not.toContain(secret);
  });
});

describe("from the agent's last message to the owner's daily list, with real git", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  const startAgent = vi.fn(async (input: { sessionId: string }) => ({ ok: true as const, runtimeSessionId: `rs-${input.sessionId}`, alreadyRunning: false }));
  const finish = async (security: Record<string, unknown>) => {
    freshProject();
    repository();
    const work = finishedSession({ files: { [MODEL]: "# Threat model\n\n## Known gaps\n\n1. **Logs are readable by the operator** and may hold names.\n2. **Backups are not encrypted** on the host.\n\nOperators are allowed to read this file.\n" } });
    await evaluateFinishedSession(work.id, { runner: runner(), owner: { oneShot: fakeOwners({ security }).oneShot, gitMode: "real" }, startAgent: startAgent as never, gitMode: "real" });
    return work.id;
  };
  const loosening = (exploit: string) => ({ decision: "approve", summary: "Fine.", weakeningVerdicts: [{ file: MODEL, verdict: "weakens", reason: "It lets operators read the file.", exploit, exploitReason: REASON }] });

  it("accepted without asking, and on the day's list with what was loosened and Security's reason", async () => {
    const id = await finish(loosening("not_exploitable"));
    expect(getSessionById(id)!.status).toBe("completed");
    const [day] = listAttentionItems({ projectIds: [PROJECT], status: "open" }).filter(({ title }) => title.startsWith("Loosened rules the owners settled on "));
    expect(day.detail).toContain(`Finished work of ${id}, commit `);
    expect(day.detail).toContain(`${MODEL}: loosened: It lets operators read the file. Security's reason why it cannot be exploited: "${REASON}"`);
    expect(listAutopilotAudit(PROJECT, 50).filter(({ ruleId }) => ruleId === "owners_settled_weakening")).toHaveLength(1);
  });

  it("asked of a person when Security says it can be exploited, and nothing is listed", async () => {
    const id = await finish(loosening("exploitable"));
    expect(getSessionById(id)!.status).toBe("executing");
    expect(listAttentionItems({ projectIds: [PROJECT], status: "open" }).some(({ title }) => title.startsWith("Loosened rules the owners settled on "))).toBe(false);
  });
});

describe("an owner who did not answer", () => {
  it.each<[string, Parameters<typeof ownerAnswered>[0], boolean]>([
    ["a review that gave its answer", { status: "done", outcome: "pass" }, true],
    ["a review that was not needed", { status: "skipped", skip: "not_needed" }, true],
    ["an owner the project does not have", { status: "skipped", skip: "unavailable" }, true],
    ["a review that was blocked", { status: "skipped", skip: "blocked" }, false],
    ["a review that was cancelled", { status: "skipped", skip: "cancelled" }, false],
    ["a review that failed", { status: "done", outcome: "failed" }, false],
    ["a review still running", { status: "running" }, false],
    ["a review still waiting", { status: "waiting" }, false],
    ["no state at all", undefined, false]
  ])("%s: %s", (_name, state, answered) => {
    expect(ownerAnswered(state)).toBe(answered);
  });
});
