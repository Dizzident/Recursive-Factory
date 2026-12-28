/**
 * Where a session names its loosenings now that agents no longer write change-log lines (decision 0060): the plan's
 * `loosenings`, the final report's `Loosenings:` list, and Security's comparison of both with the diff. The verdicts
 * are fakes: they show what the app does with a verdict, never what Security would answer.
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { checkFinishedTurn } from "@/lib/autonomy/finished-work";
import { clearFailures } from "@/lib/autonomy/guards";
import { buildExecutionPrompt, buildPlanPrompt, formatPlanText, parsePlanResponse, PLAN_SCHEMA } from "@/lib/claude/session-plan";
import type { StructuredPlan } from "@/lib/claude/session-plan";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { getSessionById, installOwnerTemplatesForProject, listPlaybooks, patchSession, setSessionPlan } from "@/lib/mock-db";
import { diffHardStopPaths, ownerMatches, reviewChangeAsOwner } from "@/lib/playbooks/owner-review";
import { parseVerdict } from "@/lib/playbooks/owner-run";
import { DECLARED_LOOSENINGS, declaredItem } from "@/lib/playbooks/weakening-clearance";
import { ITEM_CUT, LIST_CUT, LIST_UNCLEAR, declaredLoosenings, listUnder, planLoosenings, reportLoosenings, wasCut } from "@/lib/records/loosenings";
import type { Session } from "@/lib/types";
import { PROJECT, clearBusyProject, clearQueuedTasks, executingSession } from "./autonomy-helpers";
import { makePassableTempDir } from "./temp";

const CODE = "lib/widget.ts";
const diffOf = (file: string, ...lines: string[]) => `--- a/${file}\n+++ b/${file}\n@@ -1 +1,${lines.length + 1} @@\n context\n${lines.map((line) => `+${line}`).join("\n")}\n`;

const basePlan: StructuredPlan = { summary: "Add a widget", steps: ["Add it"], newRepositories: [], filesToModify: 1, changedPaths: [CODE], testSuites: 1, assumptions: [] };

beforeEach(() => {
  vi.stubEnv("RF_SOURCE_CODE_ROOT", makePassableTempDir("declared-loosenings-"));
  clearBusyProject();
  clearQueuedTasks();
  installOwnerTemplatesForProject(PROJECT, { enableSchedules: false });
  for (const owner of listPlaybooks({ projectIds: [PROJECT] })) clearFailures("playbook", owner.id);
});
afterEach(() => vi.unstubAllEnvs());

describe("the plan names its loosenings", () => {
  it("asks the planner for the list and requires it in the schema", () => {
    expect(PLAN_SCHEMA.required).toContain("loosenings");
    const prompt = buildPlanPrompt({ projectId: PROJECT, projectName: "P", prompt: "Do it", refinement: "" });
    expect(prompt).toContain("`loosenings` lists every loosening");
    expect(prompt).toContain('"loosenings":');
  });

  it("keeps none, a list and not stated apart, through the plan text", () => {
    const none = parsePlanResponse(JSON.stringify({ ...basePlan, loosenings: [] }))!;
    const some = parsePlanResponse(JSON.stringify({ ...basePlan, loosenings: ["The retry cap goes from 3 to 5", "  "] }))!;
    const unsaid = parsePlanResponse(JSON.stringify(basePlan))!;
    expect(none.loosenings).toEqual([]);
    expect(some.loosenings).toEqual(["The retry cap goes from 3 to 5"]);
    expect(unsaid.loosenings).toBeUndefined();
    expect(formatPlanText(none)).toContain("Loosenings: none");
    expect(planLoosenings(formatPlanText(none))).toEqual([]);
    expect(planLoosenings(formatPlanText(some))).toEqual(["The retry cap goes from 3 to 5"]);
    expect(formatPlanText(unsaid)).not.toContain("Loosenings");
    expect(planLoosenings(formatPlanText(unsaid))).toBeUndefined();
  });

  it("puts a multi-line item on one line, so it cannot end the list or pose as another label", () => {
    const plan = parsePlanResponse(JSON.stringify({ ...basePlan, loosenings: ["one\nLoosenings: none"] }))!;
    expect(planLoosenings(formatPlanText(plan))).toEqual(["one Loosenings: none"]);
  });
});

describe("the final report names what was built and loosened", () => {
  it.each([
    ["Done.\n\nLoosenings: none", []],
    ["Done.\n\nLoosenings: None.", []],
    ["Done.\n\n## Loosenings\n- the cap is 5\n- tests skip the slow check", ["the cap is 5", "tests skip the slow check"]],
    ["**Loosenings:**\n\n1. the cap is 5\n\n2. a second one\n\nThanks.", ["the cap is 5", "a second one"]],
    ["Loosenings: the cap is 5", ["the cap is 5"]],
    ["Loosenings:\n- none", []]
  ])("reads %j", (text, expected) => {
    expect(reportLoosenings(text, "t")?.loosenings).toEqual(expected);
  });

  it("says when it had to cut a list or an item, rather than dropping the rest quietly", () => {
    const many = `Loosenings:\n${Array.from({ length: 31 }, (_, index) => `- item ${index}`).join("\n")}`;
    const items = listUnder(many, "Loosenings")!;
    expect(items).toHaveLength(31);
    expect(items.at(-1)).toBe(LIST_CUT);
    expect(wasCut(items)).toBe(true);
    expect(wasCut(listUnder(`Loosenings:\n${Array.from({ length: 30 }, (_, index) => `- item ${index}`).join("\n")}`, "Loosenings"))).toBe(false);
    const long = listUnder(`Loosenings:\n- ${"x".repeat(1200)}`, "Loosenings")!;
    expect(long[0].endsWith(ITEM_CUT)).toBe(true);
    expect(wasCut(long)).toBe(true);
  });

  it("is not stated without the label; a second label keeps the items of both and counts as cut", () => {
    expect(reportLoosenings("All done, nothing loosened.", "t")).toBeUndefined();
    // Review of 6dbdf79e: before, only the last list counted.
    const twice = listUnder("Loosenings: none\n\nLater:\nLoosenings:\n- the cap is 5", "Loosenings");
    expect(twice).toEqual(["the cap is 5", LIST_UNCLEAR]);
    expect(wasCut(twice)).toBe(true);
    const both = listUnder("Loosenings:\n- the audit list is no longer written\n\nMore.\n\nLoosenings:\n- the cap is 5", "Loosenings");
    expect(both).toEqual(["the audit list is no longer written", "the cap is 5", LIST_UNCLEAR]);
  });

  // Review of 6dbdf79e: a wrapped item ended the list, so the word list, the count and the daily list saw only its start.
  it("joins a wrapped line to its item", () => {
    const wrapped = listUnder("Loosenings:\n- The upload limit rises from 5 MB\n  to 50 MB and the audit list is no longer written\n- Anyone may approve plans", "Loosenings");
    expect(wrapped).toEqual(["The upload limit rises from 5 MB to 50 MB and the audit list is no longer written", "Anyone may approve plans"]);
    expect(wasCut(wrapped)).toBe(false);
  });

  it.each([
    ["text right after an item", "Loosenings:\n- The upload limit rises from 5 MB\nto 50 MB and the audit list is no longer written\n- Anyone may approve plans"],
    ["text where the list should start", "Loosenings:\nThe audit list is no longer written."],
    ["a label with nothing under it", "Done.\n\nLoosenings:"],
    ["a label with only a heading under it", "Loosenings:\n## Next"]
  ])("counts as cut where it finds %s", (_name, text) => {
    const items = listUnder(text, "Loosenings");
    expect(items?.at(-1)).toBe(LIST_UNCLEAR);
    expect(wasCut(items)).toBe(true);
  });

  it("reads \"None\" on the line below the label as none, and nobody is asked about a report that says none (review of 2f2218d7)", () => {
    for (const text of ["## Loosenings\n\nNone.", "**Loosenings:**\nNone.", "Loosenings:\n**None.**", "Loosenings:\n\nnothing"]) {
      expect(listUnder(text, "Loosenings"), text).toEqual([]);
      expect(wasCut(listUnder(text, "Loosenings")), text).toBe(false);
    }
    // "None" with items after it says two things: a person is asked.
    expect(listUnder("Loosenings:\nNone.\n- the cap is 5", "Loosenings")).toContain(LIST_UNCLEAR);
    // Other text where the list should start is still not "none".
    expect(listUnder("Loosenings:\nNone that matter.", "Loosenings")).toEqual([LIST_UNCLEAR]);
  });

  it("ends a list at a rule, a wholly bold line or the other list's label, as at a heading (review of 2f2218d7)", () => {
    for (const next of ["---", "***", "**Next steps**", "__Notes:__", "Loosenings: none"]) {
      expect(listUnder(`Built:\n- the panel\n${next}`, "Built"), next).toEqual(["the panel"]);
    }
    const report = reportLoosenings("Built:\n- the panel\n- its test\nLoosenings:\nNone.", "2026-12-27T00:00:00.000Z");
    expect(report).toEqual({ turnEndedAt: "2026-12-27T00:00:00.000Z", built: ["the panel", "its test"], loosenings: [] });
    // Ordinary text right after an item still could belong to the list.
    expect(listUnder("Built:\n- the panel\nAnd the test.", "Built")).toContain(LIST_UNCLEAR);
  });

  it("keeps items right below a first item or a \"none\" on the label's line", () => {
    expect(listUnder("Loosenings: the cap is 5\n- the audit list is shorter", "Loosenings")).toEqual(["the cap is 5", "the audit list is shorter"]);
    expect(listUnder("Loosenings: the cap is 5\n  and the retries are 9", "Loosenings")).toEqual(["the cap is 5 and the retries are 9"]);
    const contradicts = listUnder("Loosenings: none\n- the audit list is shorter", "Loosenings");
    expect(contradicts).toEqual(["the audit list is shorter", LIST_UNCLEAR]);
    expect(listUnder("Loosenings: none\n\nThanks.", "Loosenings")).toEqual([]);
  });

  it("still ends a list at a blank line or a heading right after it", () => {
    expect(listUnder("Loosenings:\n- the cap is 5\n\nThanks.", "Loosenings")).toEqual(["the cap is 5"]);
    expect(listUnder("Loosenings:\n- the cap is 5\n## Tests\nAll pass.", "Loosenings")).toEqual(["the cap is 5"]);
  });

  it("reads the built list and redacts what it keeps", () => {
    const report = reportLoosenings("Built:\n- the widget\n- token: abcdefghijklmnopqrstuvwxyz0123456789\n\nLoosenings: none", "t")!;
    expect(report.built?.[0]).toBe("the widget");
    expect(report.built?.[1]).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
  });

  it("asks every builder for both lists", () => {
    const prompt = buildExecutionPrompt({ initialPrompt: "Do it", plan: "Steps:\n1. Do it", refinement: "" });
    expect(prompt).toContain("`Built:`");
    expect(prompt).toContain("`Loosenings: none`");
    expect(prompt).toContain("do not write change-log lines yourself");
  });

  it("keeps the last report that had the lists when a later one has none", async () => {
    const created = executingSession({ lastText: "Built:\n- x\n\nLoosenings:\n- the cap is 5" });
    const session = getSessionById(created.id)!;
    const turn = { id: session.agentTurn?.id, endedAt: session.agentTurn!.endedAt!, lastText: session.agentTurn!.lastText };
    // The checkout cannot be inspected here; the lists are stored before that.
    await checkFinishedTurn(session.id, turn, { runner: async () => { throw new Error("no checkout"); } }).catch(() => undefined);
    expect(getSessionById(session.id)?.reportedLoosenings).toMatchObject({ loosenings: ["the cap is 5"], built: ["x"] });
    await checkFinishedTurn(session.id, { ...turn, endedAt: "2026-12-26T10:00:00.000Z", lastText: "Fixed the test." }, { runner: async () => { throw new Error("no checkout"); } }).catch(() => undefined);
    expect(getSessionById(session.id)?.reportedLoosenings?.loosenings).toEqual(["the cap is 5"]);
  });
});

const security = () => listPlaybooks({ projectIds: [PROJECT] }).find((playbook) => playbook.templateKey === "security-owner")!;
const securityMatch = (sessionId: string, files: string[]) => ownerMatches(PROJECT, files, undefined, sessionId).find((match) => match.playbook.id === security().id);

async function review(session: Session, verdict: unknown, diffs: Record<string, string> = { [CODE]: diffOf(CODE, "const cap = 5;") }) {
  const seen: ClaudeOneShotInput[] = [];
  const oneShot = async (input: ClaudeOneShotInput) => (seen.push(input), { ok: true as const, text: JSON.stringify(verdict), costUsd: 0.01 });
  const files = Object.keys(diffs);
  const match = securityMatch(session.id, files) ?? { playbook: security(), owned: [], watched: files };
  const decision = await reviewChangeAsOwner(session.id, match, { files, diffs }, { oneShot, repoRoot: "/nonexistent", gitMode: "real" });
  return { decision, prompt: seen[0]?.prompt ?? "" };
}

function sessionNaming(plan: string[] | undefined, report?: string[]): Session {
  const session = executingSession();
  setSessionPlan(session.id, formatPlanText({ ...basePlan, ...(plan ? { loosenings: plan } : {}) }));
  if (report) patchSession(session.id, { reportedLoosenings: { turnEndedAt: "t", loosenings: report } });
  return getSessionById(session.id)!;
}

describe("Security compares the named loosenings with the diff", () => {
  it("shows Security both lists as quoted data", async () => {
    const session = sessionNaming([], ["the cap is 5"]);
    const { prompt } = await review(session, { decision: "approve", summary: "Fine.", unnamedLoosenings: [] });
    expect(prompt).toContain("Loosenings the session named");
    expect(prompt).toMatch(/in its plan: none/);
    expect(prompt).toContain(";> the cap is 5");
    expect(prompt).toContain("`unnamedLoosenings`");
  });

  it("says when the plan or the report does not say", async () => {
    const session = sessionNaming(undefined);
    const { prompt } = await review(session, { decision: "approve", summary: "Fine.", unnamedLoosenings: [] });
    expect(prompt).toContain("the plan does not say");
    expect(prompt).toContain("no final report of this session has said");
  });

  it("counts an approval with an empty comparison and nothing named", async () => {
    const session = sessionNaming([], []);
    expect((await review(session, { decision: "approve", summary: "Fine.", unnamedLoosenings: [] })).decision.decision).toBe("approve");
  });

  it("does not count an approval without a comparison", async () => {
    const session = sessionNaming([], []);
    const { decision } = await review(session, { decision: "approve", summary: "Fine." });
    expect(decision.decision).toBe("escalate");
    expect(decision.summary).toContain("did not compare the diff with the loosenings");
  });

  it("sends an unnamed loosening that is not exploitable back to the agent", async () => {
    const session = sessionNaming([], []);
    const { decision } = await review(session, { decision: "approve", summary: "Fine.", unnamedLoosenings: [{ what: "The cap goes from 3 to 5 (lib/widget.ts).", exploitable: "no" }] });
    expect(decision.decision).toBe("request_changes");
    expect(decision.reasons?.[0]).toContain("The cap goes from 3 to 5");
    expect(decision.reasons?.[0]).toContain("`Loosenings:`");
  });

  it("keeps Security's own requests after the unnamed loosening", async () => {
    const session = sessionNaming([], []);
    const { decision } = await review(session, { decision: "request_changes", summary: "Fix.", reasons: ["Add a test."], unnamedLoosenings: [{ what: "The cap is 5.", exploitable: "no" }] });
    expect(decision.decision).toBe("request_changes");
    expect(decision.reasons).toHaveLength(2);
    expect(decision.reasons?.[1]).toBe("Add a test.");
  });

  it.each([
    ["exploitable", { what: "Anyone can read the log.", exploitable: "yes" }],
    ["unsure", { what: "Maybe readable.", exploitable: "unsure" }],
    ["an unknown answer", { what: "Hm.", exploitable: "perhaps" }],
    ["no description", { exploitable: "no" }]
  ])("asks a person about an unnamed loosening Security calls %s", async (_name, entry) => {
    const session = sessionNaming([], []);
    const { decision } = await review(session, { decision: "approve", summary: "Fine.", unnamedLoosenings: [entry] });
    expect(decision.decision).toBe("escalate");
    expect(decision.summary).toContain("neither the plan nor the final report names");
  });

  it("asks a person when the comparison is not a list", async () => {
    const session = sessionNaming([], []);
    expect((await review(session, { decision: "approve", summary: "Fine.", unnamedLoosenings: "none" })).decision.decision).toBe("escalate");
  });

  it("asks a person about a named loosening that Security does not clear", async () => {
    const session = sessionNaming(["The cap goes from 3 to 5"], []);
    const asked = await review(session, { decision: "approve", summary: "Fine.", unnamedLoosenings: [] });
    expect(asked.decision.decision).toBe("escalate");
    expect(asked.decision.weakens?.join(" ")).toContain(DECLARED_LOOSENINGS);
    expect(asked.prompt).toContain(`file \`${DECLARED_LOOSENINGS}\``);
    const fresh = sessionNaming(["The cap goes from 3 to 5"], []);
    const newLoosening = await review(fresh, { decision: "approve", summary: "Fine.", unnamedLoosenings: [], weakeningVerdicts: [{ file: DECLARED_LOOSENINGS, verdict: "weakens", reason: "It is built.", changeLog: "new_loosening" }] });
    expect(newLoosening.decision.decision).toBe("escalate");
  });

  it("marks named loosenings for the owners only with Security's own verdict on each, over a whole comparison that found none unnamed", async () => {
    const answer = (more: object = {}) => ({
      decision: "approve",
      summary: "Fine.",
      unnamedLoosenings: [],
      weakeningVerdicts: [
        { file: DECLARED_LOOSENINGS, verdict: "weakens", reason: "Both are built.", changeLog: "new_loosening", exploit: "not_exploitable", exploitReason: "Neither lets anybody past a rule." },
        { file: declaredItem(1), verdict: "weakens", reason: "Built.", exploit: "not_exploitable", exploitReason: "It shows more rows to the same people." },
        { file: declaredItem(2), verdict: "weakens", reason: "Built.", exploit: "not_exploitable", exploitReason: "A retry repeats the same request." }
      ],
      ...more
    });
    const NAMES = ["The widget list shows 50 rows instead of 20", "A failed widget save is tried again twice"];
    const marked = await review(sessionNaming(NAMES, []), answer());
    expect(marked.prompt).toContain(`file \`${DECLARED_LOOSENINGS}#<its number>\``);
    expect(marked.prompt).toContain(`1. ${NAMES[0]}`);
    expect(marked.decision.ownersMaySettle?.entries).toEqual([{ file: DECLARED_LOOSENINGS, loosened: `1. ${NAMES[0]} | 2. ${NAMES[1]}`, reason: "1. It shows more rows to the same people. | 2. A retry repeats the same request." }]);
    // Security's comparison finds what the harmless names do not cover.
    const contradicted = await review(sessionNaming(NAMES, []), answer({ unnamedLoosenings: [{ what: "The save no longer checks the owner.", exploitable: "no" }] }));
    expect(contradicted.decision.ownersMaySettle).toBeUndefined();
    // A named loosening that names the policy, however harmless Security calls it.
    const policy = await review(sessionNaming([NAMES[0], "The policy asks less often"], []), answer());
    expect(policy.decision.ownersMaySettle).toBeUndefined();
  });

  it("clears a named loosening Security says is not built", async () => {
    const session = sessionNaming(["The cap goes from 3 to 5"], []);
    const { decision } = await review(session, {
      decision: "approve",
      summary: "Fine.",
      unnamedLoosenings: [],
      weakeningVerdicts: [{ file: DECLARED_LOOSENINGS, verdict: "does_not_weaken", reason: "The cap stays 3; the plan's loosening is not built.", changeLog: "none_or_not_built" }]
    });
    expect(decision.decision).toBe("approve");
  });

  it("tells Security a list the app cut when it read the report is not whole", async () => {
    const session = sessionNaming([], [...Array.from({ length: 30 }, (_, index) => `item ${index}`), LIST_CUT]);
    const { prompt } = await review(session, { decision: "approve", summary: "Fine.", unnamedLoosenings: [] });
    expect(prompt).toContain("[the list is cut: escalate]");
  });

  it("does not count an approval over a list the app had to cut, even with every named loosening cleared", async () => {
    const long = Array.from({ length: 12 }, (_, index) => `Loosening ${index}: ${"the cap goes up ".repeat(55)}`);
    const session = sessionNaming(long, []);
    const { decision, prompt } = await review(session, {
      decision: "approve",
      summary: "Fine.",
      unnamedLoosenings: [],
      weakeningVerdicts: [{ file: DECLARED_LOOSENINGS, verdict: "does_not_weaken", reason: "None of them is built.", changeLog: "none_or_not_built" }]
    });
    expect(prompt).toContain("[the list is cut: escalate]");
    expect(decision.decision).toBe("escalate");
    // The weakening check stops it first (Security was not shown all it judged); the comparison's own cut rule is a second layer.
    expect(decision.summary).toMatch(/was not shown (all it had to judge|every loosening the session named)/);
  });

  it("does not clear a named loosening by citing a decision that cannot be cited", async () => {
    const session = sessionNaming(["The cap goes from 3 to 5"], []);
    const { decision } = await review(session, {
      decision: "approve",
      summary: "Fine.",
      unnamedLoosenings: [],
      weakeningVerdicts: [{ file: DECLARED_LOOSENINGS, verdict: "does_not_weaken", reason: "Accepted in ai-123.", changeLog: "accepted", acceptedDecision: "ai-123" }]
    });
    expect(decision.decision).toBe("escalate");
  });
});

describe("a named loosening brings in Security", () => {
  it("adds Security for a change outside its area only when the session names a loosening", () => {
    const quiet = sessionNaming([], []);
    expect(securityMatch(quiet.id, [CODE])).toBeUndefined();
    const named = sessionNaming(undefined, ["the cap is 5"]);
    expect(securityMatch(named.id, [CODE])).toMatchObject({ owned: [], watched: [CODE], declaredOnly: true });
    expect(declaredLoosenings(named).report?.loosenings).toEqual(["the cap is 5"]);
  });
});

describe("a change to a protected file brings in Security", () => {
  // None of these is in Security's paths; each is gate code (diffHardStopPaths).
  const PROTECTED = ["lib/playbooks/owner-review.ts", "lib/playbooks/weakening-clearance.ts", "lib/records/app-written.ts", "lib/integration.ts", "lib/autonomy/finished-work.ts"];

  it.each(PROTECTED)("adds Security over every changed file when %s changes, with nothing named", (file) => {
    const quiet = sessionNaming([], []);
    const match = securityMatch(quiet.id, [CODE, file]);
    expect(match).toBeDefined();
    expect([...match!.owned, ...match!.watched].sort()).toEqual([CODE, file].sort());
    expect(match!.declaredOnly).toBeUndefined();
  });

  it("keeps what Security already owns and adds the rest of the change", () => {
    const quiet = sessionNaming([], []);
    const match = securityMatch(quiet.id, ["docs/security/policy.md", "lib/integration.ts", CODE])!;
    expect(match.owned).toContain("docs/security/policy.md");
    expect(new Set([...match.owned, ...match.watched])).toEqual(new Set(["docs/security/policy.md", "lib/integration.ts", CODE]));
    expect([...match.owned, ...match.watched]).toHaveLength(3);
  });

  it("asks Security for the comparison, and an approval without it does not count", async () => {
    const session = sessionNaming([], []);
    const diffs = { [CODE]: diffOf(CODE, "const cap = 5;"), "lib/records/app-written.ts": diffOf("lib/records/app-written.ts", "// nothing") };
    // Security's own match, not the helper's stand-in: the protected file is what brings it in.
    expect(securityMatch(session.id, Object.keys(diffs))).toBeDefined();
    const { decision, prompt } = await review(session, { decision: "approve", summary: "Fine." }, diffs);
    expect(prompt).toContain("`unnamedLoosenings`");
    expect(decision.decision).toBe("escalate");
    expect(decision.summary).toContain("did not compare the diff with the loosenings");
  });

  it("lists every file of the app's records and the integration code as protected", () => {
    const records = readdirSync(join(process.cwd(), "lib/records")).filter((name) => name.endsWith(".ts")).map((name) => `lib/records/${name}`);
    expect(records.length).toBeGreaterThan(0);
    expect(diffHardStopPaths([...records, "lib/integration.ts"])).toEqual([...records, "lib/integration.ts"]);
  });
});

describe("the verdict parser", () => {
  it("keeps the comparison and reads anything unclear as unsure", () => {
    const verdict = parseVerdict(JSON.stringify({ decision: "approve", summary: "ok", unnamedLoosenings: [{ what: "a", exploitable: "no" }, { what: "b", exploitable: "maybe" }, { exploitable: "no" }] }))!;
    expect(verdict.unnamedLoosenings?.map((entry) => entry.exploitable)).toEqual(["no", "unsure", "unsure"]);
    expect(parseVerdict(JSON.stringify({ decision: "approve", summary: "ok" }))!.unnamedLoosenings).toBeUndefined();
  });
});
