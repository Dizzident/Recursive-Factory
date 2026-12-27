/**
 * One hand-back from several owners: one line per request and owner (nothing merged), a marked reversal goes to a
 * person, work is accepted only when every owner saw the checked commit, and re-review keeps the whole change.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const logged = vi.hoisted(() => [] as unknown[][]);
const cut = vi.hoisted(() => ({ throwOn: "" }));
vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/logging/logger", async (original) => {
  const actual = await original<typeof import("@/lib/logging/logger")>();
  return {
    ...actual,
    getLogger: (scope: string) => {
      const logger: Record<string, unknown> = Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [level, (...args: unknown[]) => void logged.push([scope, level, ...args])]));
      logger.withRequestContext = () => logger;
      return logger;
    }
  };
});
// Lets one test make a step after the reversal check throw.
vi.mock("@/lib/playbooks/text", async (original) => {
  const actual = await original<typeof import("@/lib/playbooks/text")>();
  return {
    ...actual,
    truncateAtSentence: (text: string, max: number) => {
      if (cut.throwOn && text.includes(cut.throwOn)) throw new Error("could not cut");
      return actual.truncateAtSentence(text, max);
    }
  };
});

import { evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import { clearFailures } from "@/lib/autonomy/guards";
import { buildOneShotArgs, type ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { createPlaybook, getSessionById, listAttentionItems, listAutopilotAudit, listPlaybookRunsForProject, listPlaybooks } from "@/lib/mock-db";
import { combineOwnerDecisions, ownerMatches, reviewChangeAsOwner, reviewPlanWithOwners } from "@/lib/playbooks/owner-review";
import type { ChangeSet, OwnerDecisionSummary } from "@/lib/playbooks/owner-review";
import { MAX_REASON_CHARS, parseQualityVerdict, parseVerdict } from "@/lib/playbooks/owner-run";
import { QUALITY_MANAGER_TEMPLATE } from "@/lib/playbooks/owner-templates";
import { PROJECT, clearBusyProject, clearQueuedTasks, executingSession, fakeRunner, setPolicy } from "./autonomy-helpers";
import { installOwners } from "./workflows-helpers";

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const MARK = "Reverses an earlier request:";
const SECRET = "sk-ant-abcdefghijklmnopqrstuvwx";

const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "r", alreadyRunning: false }));

beforeEach(() => {
  clearBusyProject();
  clearQueuedTasks();
  setPolicy("balanced");
  startAgent.mockClear();
  logged.length = 0;
  cut.throwOn = "";
});

/** The Quality Manager is not one of the templates `installOwners` installs. */
function addQualityManager() {
  const { templateKey, ...fields } = QUALITY_MANAGER_TEMPLATE;
  expect(createPlaybook({ ...fields, enabled: true, projectId: PROJECT, agentId: "a-fullstack" }, { id: "pb-quality-handback", templateKey }).ok).toBe(true);
}

function owners() {
  installOwners();
  for (const owner of listPlaybooks({ projectIds: [PROJECT] })) clearFailures("playbook", owner.id);
}

type Verdict = Record<string, unknown>;
type Who = "Architect" | "Security" | "Quality Manager";

const whoIs = (input: ClaudeOneShotInput): Who => {
  const prompt = input.systemPrompt ?? "";
  return prompt.includes("docs/quality/") ? "Quality Manager" : prompt.includes("docs/security/") ? "Security" : "Architect";
};

const APPROVE: Verdict = { decision: "approve", summary: "Fine.", unnamedLoosenings: [] };
const changes = (...reasons: string[]): Verdict => ({ decision: "request_changes", summary: "Not yet.", reasons });
const escalate = (summary: string): Verdict => ({ decision: "escalate", summary, recommendation: "Look." });
const finding = (problem: string) => ({ file: "lib/util.ts", line: 3, input: "an empty list", problem, fix: "Guard it." });

function claude(map: Partial<Record<Who, Verdict>>, seen: ClaudeOneShotInput[] = []) {
  return async (input: ClaudeOneShotInput) => {
    seen.push(input);
    return { ok: true as const, text: JSON.stringify(map[whoIs(input)] ?? APPROVE), costUsd: 0.01 };
  };
}

const changeOf = (files: string[], commit: string | null = SHA, diffs: Record<string, string> = Object.fromEntries(files.map((file) => [file, "+const a = 1;"]))) => async (): Promise<ChangeSet> => ({
  files,
  diffs,
  ...(commit ? { judged: { commit, tree: commit, from: OTHER } } : {})
});

interface Turn {
  verdicts: Partial<Record<Who, Verdict>>;
  files?: string[];
  /** The commit the owners are shown; `null` for none. */
  judged?: string | null;
  /** The commit the checks run on; `null` for none. */
  head?: string | null;
  changedFiles?: string;
  seen?: ClaudeOneShotInput[];
}

async function finish(turn: Turn) {
  owners();
  const session = executingSession();
  const head = turn.head === undefined ? SHA : turn.head;
  const result = await evaluateFinishedSession(session.id, {
    runner: fakeRunner({ changedFiles: turn.changedFiles, commit: head }).runner,
    hasScript: () => true,
    startAgent: startAgent as never,
    owner: { change: changeOf(turn.files ?? ["lib/util.ts"], turn.judged === undefined ? SHA : turn.judged), oneShot: claude(turn.verdicts, turn.seen) }
  });
  return { session, result };
}

const open = () => listAttentionItems({ status: "open" }).filter((item) => item.kind === "decision");

const asked = (ownerName: string, ...reasons: string[]): OwnerDecisionSummary => ({ ownerId: `id-${ownerName}`, ownerName, decision: "request_changes", summary: "No.", reasons });

describe("requests of several owners stay one line each (nothing is merged)", () => {
  const lines = (...decisions: OwnerDecisionSummary[]) => {
    const combined = combineOwnerDecisions(decisions);
    return combined.status === "changes_requested" ? combined.reasons : [];
  };

  it("keeps identical requests of two owners as two lines", () => {
    expect(lines(asked("Architect", "Add a test."), asked("Security", "Add a test."))).toEqual(["Architect: Add a test.", "Security: Add a test."]);
  });

  it.each([
    ["Require a password.", "Require a token."],
    ["The route will require a password.", "The route will not require a password."],
    ["It must check the role.", "It must not skip no check of the role."]
  ])("keeps %s and %s apart", (first, second) => {
    expect(lines(asked("Architect", first), asked("Security", second))).toHaveLength(2);
  });

  it("trims none of twelve long reasons per owner, nor merges the omitted markers", () => {
    const long = Array.from({ length: 12 }, (_, at) => `${at} ${"x".repeat(MAX_REASON_CHARS - 10)}`);
    expect(lines(asked("Architect", ...long), asked("Security", ...long))).toHaveLength(24);
    for (const marker of ["…[2 more reasons omitted]", "…[2 more findings omitted]"]) {
      expect(lines(asked("Architect", marker), asked("Security", marker))).toEqual([`Architect: ${marker}`, `Security: ${marker}`]);
    }
  });
});

const flagged = (verdict: ReturnType<typeof parseVerdict>) => verdict?.decision === "request_changes" && verdict.reversal === true;
const parsed = (...reasons: string[]) => flagged(parseVerdict(JSON.stringify(changes(...reasons))));

describe("reading the reversal mark", () => {
  it.each([
    ["at the start", [`${MARK} keep the old name.`]],
    ["in the middle", [`Rename it. This ${MARK.toLowerCase()} see above.`]],
    ["quoted", ["The note says 'Reverses an earlier request' here."]],
    ["in another case", ["REVERSES AN EARLIER REQUEST: undo."]],
    ["split by extra whitespace", ["Reverses   an\n\tearlier\u00a0 request: undo."]],
    ["with invisible characters inside", ["Rev\u200berses an ear\u00adlier re\u034fquest: undo."]],
    ["with invisible characters for spaces", ["Reverses\u200ban\u2060earlier\u200brequest: undo."]],
    ["with Markdown emphasis", ["Reverses an *earlier* request: undo."]],
    ["with bold and code marks", ["**Reverses** an `earlier` _request_: undo."]],
    ["with a hyphen between words", ["Reverses an earlier-request: undo."]],
    ["in fullwidth letters", ["\uff32everses an earlier request: undo."]],
    ["after character 2000", [`${"A sentence. ".repeat(300)}${MARK} undo.`]],
    ["in a reason past the twelfth", [...Array.from({ length: 13 }, (_, at) => `Point ${at}.`), `${MARK} undo.`]]
  ])("flags the mark %s", (_case, reasons) => {
    expect(parsed(...reasons)).toBe(true);
  });

  it("flags nothing without the words, and ignores a flag the model sends", () => {
    expect(parsed("Revert the earlier rename.")).toBe(false);
    expect(flagged(parseVerdict(JSON.stringify({ ...changes("Add a test."), reversal: true })))).toBe(false);
  });

  it.each([
    ["look-alike letters of another alphabet", "R\u0435verses an earlier request: undo."],
    ["an added accent mark", "Reve\u0301rses an earlier request: undo."],
    ["a control character inside a word", "Rev\u0007erses an earlier request: undo."]
  ])("does not match %s (a listed gap)", (_case, reason) => {
    expect(parsed(reason)).toBe(false);
  });

  it("reads a summary that is what gets sent back", () => {
    expect(flagged(parseVerdict(JSON.stringify({ decision: "request_changes", summary: `${MARK} undo.`, reasons: [] })))).toBe(true);
  });

  it("flags two reasons that are the same after the cut when one carries the mark past it, and two marked ones", () => {
    const head = `${"A sentence. ".repeat(300)}`;
    const verdict = parseVerdict(JSON.stringify(changes(head, `${head}${MARK}`)));
    expect(flagged(verdict)).toBe(true);
    expect(parsed(`${MARK} undo.`, `${MARK} undo.`)).toBe(true);
  });

  it.each([
    ["a finding's problem", [finding(`${MARK} this.`)]],
    ["a finding's fix", [{ ...finding("p"), fix: `${MARK} this.` }]],
    ["a finding's input", [{ ...finding("p"), input: `${MARK} this.` }]],
    ["the end of a long field", [finding(`${"word ".repeat(400)}${MARK}`)]],
    ["a finding dropped for lacking evidence", [finding("Real."), { problem: `${MARK} this.` }]],
    ["a finding past the hundredth", [...Array.from({ length: 100 }, () => finding("Real.")), finding(`${MARK} this.`)]]
  ])("flags the Quality Manager's mark in %s", (_case, findings) => {
    const verdict = parseQualityVerdict(JSON.stringify({ decision: "request_changes", summary: "No.", findings }))?.verdict;
    expect(flagged(verdict)).toBe(true);
  });

  it("flags the Quality Manager's mark in a reason, which it never sends back", () => {
    expect(flagged(parseQualityVerdict(JSON.stringify({ ...changes(`${MARK} x.`), findings: [finding("Real.")] }))?.verdict)).toBe(true);
  });
});

describe("a marked reversal goes to a person", () => {
  it("combines to an escalation that names the owner and lists every request and concern", () => {
    const combined = combineOwnerDecisions([
      asked("Architect", "Add a test."),
      { ...asked("Security", "Undo the rename."), reversal: true },
      { ownerId: "u", ownerName: "UX Designer", decision: "escalate", summary: "A person should look." }
    ]);
    expect(combined.status).toBe("escalate");
    if (combined.status !== "escalate") return;
    expect(combined.summary).toContain("Security marked a request that reverses an earlier one");
    for (const line of ["Architect: Add a test.", "Security: Undo the rename.", "UX Designer: A person should look."]) expect(combined.summary).toContain(line);
  });

  it("asks about finished work instead of sending it back, suggesting nothing", async () => {
    const { session, result } = await finish({ verdicts: { Security: changes(`${MARK} undo the rename.`) }, files: ["lib/github.ts"] });
    expect(result.action).toBe("asked");
    expect(startAgent).not.toHaveBeenCalled();
    const [decision] = open();
    expect(decision.decision?.ruleId).toBe("owner_review");
    expect(decision.detail).toContain("Security marked a request that reverses");
    expect(decision.detail).toContain("Security: Reverses an earlier request: undo the rename.");
    expect(decision.recommendation).toContain("No suggested answer");
    expect(getSessionById(session.id)?.status).toBe("executing");
    expect(getSessionById(session.id)?.reviewRecord?.ownersApproved).toBe(false);
  });

  it.each([
    ["a protected file", { files: ["lib/autonomy/policy.ts"] }, "This work changes something only you may allow"],
    ["a protected file the checkout lists", { files: ["lib/mock-db.ts"], changedFiles: "lib/autonomy/policy.ts\n" }, "This work changes something only you may allow"]
  ])("keeps the protected-file question for %s", async (_case, turn, text) => {
    await finish({ verdicts: { Security: changes(`${MARK} undo.`) }, ...turn });
    const [decision] = open();
    expect(decision.decision?.ruleId).toBe("hard_stop:policy_change");
    expect(decision.detail).toContain(text);
    expect(decision.detail).toContain("marked a request that reverses");
    expect(startAgent).not.toHaveBeenCalled();
  });

  it("keeps the protected-file question for a mark only the Quality Manager made", async () => {
    addQualityManager();
    await finish({
      verdicts: { "Quality Manager": { decision: "request_changes", summary: "No.", findings: [finding(`${MARK} this.`)] } },
      files: ["lib/autonomy/policy.ts"]
    });
    expect(open()[0].decision?.ruleId).toBe("hard_stop:policy_change");
    expect(open()[0].detail).toContain("Quality Manager marked a request that reverses");
  });

  // A verdict that is not one of the three leaves the review "unavailable".
  const OTHER_VERDICTS: [string, Verdict, string][] = [
    ["escalates", escalate("ESCALATION-TEXT"), "ESCALATION-TEXT"],
    ["is unavailable", { decision: "nonsense" }, "Architect"]
  ];

  it.each(OTHER_VERDICTS)("sends both back, and asks nobody yet, when one owner asks for changes and another %s", async (_case, architect, shown) => {
    const { session, result } = await finish({ verdicts: { Architect: architect, Security: changes("Use the helper.") }, files: ["lib/mock-db.ts"] });
    expect(result.action).toBe("owner_changes_requested");
    const [{ message }] = startAgent.mock.calls[0] as unknown as [{ message: string }];
    expect(message).toContain("Security: Use the helper.");
    expect(message).toContain(shown);
    expect(open()).toEqual([]);
    expect(getSessionById(session.id)?.carriedEscalations).toMatchObject([{ ownerName: "Architect", text: expect.stringContaining(shown) }]);
  });

  it.each(OTHER_VERDICTS)("keeps it a protected-file question, asked at once, when one owner asks for changes and another %s", async (_case, architect, shown) => {
    const { result } = await finish({ verdicts: { Architect: architect, Security: changes("Use the helper.") }, files: ["lib/autonomy/policy.ts", "lib/mock-db.ts"] });
    expect(result.action).toBe("asked");
    expect(startAgent).not.toHaveBeenCalled();
    expect(open()[0].decision?.ruleId).toBe("hard_stop:policy_change");
    for (const text of [shown, "Use the helper."]) expect(open()[0].detail).toContain(text);
  });

  it("asks at once when only the Quality Manager asks for changes to a protected file and another owner escalates", async () => {
    addQualityManager();
    const { result } = await finish({
      verdicts: { Architect: escalate("ESCALATION-TEXT"), "Quality Manager": { decision: "request_changes", summary: "No.", findings: [finding("Broken.")] } },
      files: ["lib/autonomy/policy.ts", "lib/mock-db.ts"]
    });
    expect(result.action).toBe("asked");
    expect(startAgent).not.toHaveBeenCalled();
    expect(open()[0].decision?.ruleId).toBe("hard_stop:policy_change");
    expect(open()[0].detail).toContain("ESCALATION-TEXT");
  });

  const planInput = { projectId: PROJECT, sessionId: "s-x", planText: "Edit lib/project-user-runtime.ts and add a column", brief: "", riskReasons: ["it touches data migrations"] };

  it("asks about a plan without reasons to revise it with, keeping the requests in the summary", async () => {
    owners();
    const review = await reviewPlanWithOwners(planInput, { oneShot: claude({ Security: changes(`${MARK} undo.`), Architect: APPROVE }) });
    expect(review.status).toBe("needs_user");
    if (review.status !== "needs_user") return;
    expect(review.reasons).toBeUndefined();
    expect(review.summary).toContain("Security marked a request that reverses");
    expect(review.summary).toContain("Security: Reverses an earlier request: undo.");
  });

  it("keeps the requests and the escalation together on a plan", async () => {
    owners();
    const review = await reviewPlanWithOwners(planInput, { oneShot: claude({ Security: changes(`${MARK} undo.`), Architect: escalate("PICK-ONE") }) });
    if (review.status !== "needs_user") throw new Error(review.status);
    expect(review.reasons).toBeUndefined();
    for (const text of ["marked a request that reverses", "PICK-ONE", "Security: Reverses an earlier request: undo."]) expect(review.summary).toContain(text);
  });
});

describe("the raw text read for the mark", () => {
  const RAW = `${MARK} keep the key ${SECRET} where it was.`;

  const everything = (seen: ClaudeOneShotInput[]) =>
    JSON.stringify([
      logged,
      listPlaybookRunsForProject(PROJECT),
      listAttentionItems({}),
      listAutopilotAudit(PROJECT),
      seen.map((input) => [input.prompt, input.systemPrompt])
    ]);

  it("is in no CLI session transcript: every owner run tells the CLI not to keep one", async () => {
    owners();
    const seen: ClaudeOneShotInput[] = [];
    await reviewPlanWithOwners({ projectId: PROJECT, sessionId: "s-x", planText: "Edit lib/project-user-runtime.ts", brief: "", riskReasons: [] }, { oneShot: claude({}, seen) });
    const session = executingSession();
    const files = ["lib/project-user-runtime.ts", "lib/util.ts"];
    const planRuns = seen.length;
    for (const match of ownerMatches(PROJECT, files)) await reviewChangeAsOwner(session.id, match, await changeOf(files)(), { oneShot: claude({}, seen) });
    // Both kinds of review ran.
    expect(planRuns).toBeGreaterThan(0);
    expect(seen.length).toBeGreaterThan(planRuns);
    for (const input of seen) expect(buildOneShotArgs(input)).toContain("--no-session-persistence");
  });

  it("reaches no log, run record, decision, audit entry, session or later prompt", async () => {
    const seen: ClaudeOneShotInput[] = [];
    const { session, result } = await finish({ verdicts: { Security: changes(RAW) }, files: ["lib/project-user-runtime.ts"], seen });
    expect(result.action).toBe("asked");
    // A later round, whose prompts are built from what was stored.
    owners();
    const [match] = ownerMatches(PROJECT, ["lib/project-user-runtime.ts"]);
    await reviewChangeAsOwner(session.id, match, await changeOf(["lib/project-user-runtime.ts"])(), { oneShot: claude({}, seen) });
    const all = everything(seen) + JSON.stringify(getSessionById(session.id));
    expect(all).not.toContain(SECRET);
    // The redacted form is what is stored and shown.
    expect(open()[0].detail).toContain("keep the key [REDACTED]");
    expect(JSON.stringify(listPlaybookRunsForProject(PROJECT))).toContain("keep the key [REDACTED]");
    expect(logged.length).toBeGreaterThan(0);
  });

  it("is absent from the question a person is asked about finished work", async () => {
    const { result } = await finish({ verdicts: { Security: changes(RAW) }, files: ["lib/project-user-runtime.ts"] });
    expect(result.action).toBe("asked");
    const [item] = open();
    expect(item.decision?.question).toBeTruthy();
    expect(item.detail).toContain("keep the key [REDACTED]");
    // The whole item: title, question, detail, recommendation and answers.
    expect(JSON.stringify(item)).not.toContain(SECRET);
  });

  it("is absent from a plan review's summary", async () => {
    owners();
    const review = await reviewPlanWithOwners({ projectId: PROJECT, sessionId: "s-x", planText: "Edit lib/project-user-runtime.ts", brief: "", riskReasons: [] }, { oneShot: claude({ Security: changes(RAW) }) });
    if (review.status !== "needs_user") throw new Error(review.status);
    expect(review.summary).toContain("keep the key [REDACTED]");
    expect(JSON.stringify([review, logged])).not.toContain(SECRET);
  });

  it("reaches none of them when a later step throws", async () => {
    cut.throwOn = "keep the key";
    const seen: ClaudeOneShotInput[] = [];
    const { result } = await finish({ verdicts: { Security: changes(RAW) }, files: ["lib/project-user-runtime.ts"], seen });
    expect(result.action).toBe("asked");
    expect(logged.some((entry) => JSON.stringify(entry).includes("could not cut"))).toBe(true);
    expect(everything(seen)).not.toContain(SECRET);
  });
});

describe("accepting only what every owner saw", () => {
  const both = { files: ["lib/mock-db.ts"], verdicts: {} };

  it("accepts when every owner was shown the checked commit, and records their approval", async () => {
    const { session, result } = await finish(both);
    expect(result.action).toBe("accepted");
    expect(getSessionById(session.id)?.reviewRecord?.ownersApproved).toBe(true);
  });

  it.each([
    ["another commit", { judged: OTHER }],
    ["no commit", { judged: null }],
    ["a commit while the checked one is unknown", { head: null }],
    ["no commit while the checked one is unknown", { judged: null, head: null }]
  ])("asks a person when the owners were shown %s", async (_case, turn) => {
    const { session, result } = await finish({ ...both, ...turn });
    expect(result.action).toBe("asked");
    expect(getSessionById(session.id)?.status).toBe("executing");
    expect(open()[0].detail).toContain("cannot tell that every owner reviewed the commit");
    expect(open()[0].recommendation).toContain("No suggested answer");
    expect(getSessionById(session.id)?.reviewRecord?.ownersApproved ?? false).toBe(false);
  });

  it("asks no new question where no owner reviewed", async () => {
    const session = executingSession();
    const result = await evaluateFinishedSession(session.id, { runner: fakeRunner().runner, hasScript: () => true });
    expect(result.action).toBe("accepted");
  });
});

describe("a second review round", () => {
  it("is still shown the whole change, including a new change to a protected file", async () => {
    owners();
    const session = executingSession();
    const files = ["lib/mock-db.ts", "lib/autonomy/policy.ts"];
    const diffs = { "lib/mock-db.ts": "+const FIRST_ROUND = 1;", "lib/autonomy/policy.ts": "+const NEW_PROTECTED_CHANGE = 2;" };
    const seen: ClaudeOneShotInput[] = [];
    const [match] = ownerMatches(PROJECT, ["lib/mock-db.ts"]);
    const previous = { requests: "Architect: Change lib/mock-db.ts.", replies: ["Done."] };
    const decision = await reviewChangeAsOwner(session.id, match, await changeOf(files, SHA, diffs)(), { oneShot: claude({}, seen) }, "", previous);
    expect(seen[0].prompt).toContain("Change lib/mock-db.ts.");
    for (const text of [...files, "FIRST_ROUND", "NEW_PROTECTED_CHANGE"]) expect(seen[0].prompt).toContain(text);
    expect(decision.judgedCommit).toBe(SHA);
  });
});
