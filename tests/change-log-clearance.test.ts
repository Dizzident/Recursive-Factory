/**
 * When a security change-log line that says "weaken" or "loosen" still asks a person (it-947).
 *
 * The verdicts here are fakes: they show what the app does with a verdict, never what Security would answer for a line.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { requestDecision } from "@/lib/autonomy/decisions";
import { askForPlanApproval, launchBatch } from "@/lib/autonomy/dispatcher";
import { evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import { clearFailures } from "@/lib/autonomy/guards";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { getDb } from "@/lib/db/connection";
import { answerDecisionItem, createDocumentationTask, getSystemSettings, installOwnerTemplatesForProject, listAttentionItems, listAutopilotAudit, getSessionById, listPlaybooks, patchSession, setSessionPlan, transitionSessionStatus, createPlaybookProposal, OPERATOR_USER_ID } from "@/lib/mock-db";
import { ownerMatches, reviewChangeAsOwner } from "@/lib/playbooks/owner-review";
import type { ChangeSet, PreviousRound } from "@/lib/playbooks/owner-review";
import { parseVerdict } from "@/lib/playbooks/owner-run";
import { handBackBranch } from "@/lib/integration-handback";
import { REDACTED } from "@/lib/logging/redaction-patterns";
import { ensureProjectUnixIdentity } from "@/lib/project-user-runtime";
import { classifyDiffPolicyChange, classifyDocPolicyChange } from "@/lib/playbooks/policy-diff";
import { VERDICT_SCHEMA } from "@/lib/playbooks/verdict-schema";
import { decideWeakening, weakeningQuestion } from "@/lib/playbooks/weakening-clearance";
import type { DocumentFinding, WeakeningVerdict } from "@/lib/playbooks/weakening-clearance";
import type { DecisionAction, Session } from "@/lib/types";
import { saveRun } from "@/lib/workflows/store";
import type { WorkflowRun } from "@/lib/workflows/types";
import { PROJECT, clearBusyProject, clearQueuedTasks, executingSession, fakeRunner, legacyDocumentationTask, setPolicy } from "./autonomy-helpers";
import { makePassableTempDir } from "./temp";

const LOG = "docs/security/change-log.md";
const POLICY = "docs/security/policy.md";
const HOSTS = "docs/security/host-safety-list.md";
const OTHER = "docs/security/builder-instructions.md";

const NEITHER = "- 2026-12-25, s-1: neither loosens nor tightens; tests only.";
const NAMED = "- 2026-12-25, s-1: loosens the finished-work stop, accepted at plan approval.";

type Entry = Record<string, unknown>;
const nothing = (extra: Entry = {}): Entry => ({ file: LOG, verdict: "does_not_weaken", reason: "It says nothing is loosened.", changeLog: "none_or_not_built", ...extra });
const accepted = (id: string, extra: Entry = {}): Entry => ({ file: LOG, verdict: "does_not_weaken", reason: `A person accepted it in ${id}.`, changeLog: "accepted", acceptedDecision: id, ...extra });
const approve = (...entries: Entry[]) => ({ decision: "approve", summary: "Fine.", weakeningVerdicts: entries, unnamedLoosenings: [] });
const diffOf = (file: string, ...lines: string[]) => `--- a/${file}\n+++ b/${file}\n@@ -1 +1,${lines.length + 1} @@\n context\n${lines.map((line) => `+${line}`).join("\n")}\n`;

const securityMatch = (files: string[] = [LOG]) => ownerMatches(PROJECT, files).find((match) => (match.playbook as { templateKey?: string }).templateKey === "security-owner")!;
const clearedEvents = () => listAutopilotAudit(PROJECT, 500).filter((entry) => entry.ruleId === "owner_cleared_weakening");

interface Around {
  notes?: string;
  previous?: PreviousRound;
  /** Runs while Security is reviewing. */
  during?: () => void;
}

async function review(session: Session, diffs: Record<string, string>, verdict: unknown, extra: Partial<ChangeSet> = {}, around: Around = {}) {
  const seen: ClaudeOneShotInput[] = [];
  const oneShot = async (input: ClaudeOneShotInput) => (seen.push(input), around.during?.(), { ok: true as const, text: JSON.stringify(verdict), costUsd: 0.01 });
  const files = Object.keys(diffs);
  const decision = await reviewChangeAsOwner(session.id, securityMatch(files), { files, diffs, ...extra }, { oneShot, repoRoot: "/nonexistent", gitMode: "real" }, around.notes, around.previous);
  return { decision, prompt: seen[0]?.prompt ?? "" };
}

async function expectAsks(session: Session, diffs: Record<string, string>, verdict: unknown, extra: Partial<ChangeSet> = {}, around: Around = {}) {
  const before = clearedEvents().length;
  const result = await review(session, diffs, verdict, extra, around);
  expect(result.decision.decision).not.toBe("approve");
  expect(clearedEvents()).toHaveLength(before);
  return result;
}

async function expectClears(session: Session, diffs: Record<string, string>, verdict: unknown) {
  const before = clearedEvents().length;
  const result = await review(session, diffs, verdict);
  expect(result.decision.weakens).toBeUndefined();
  expect(result.decision.decision).toBe("approve");
  expect(clearedEvents()).toHaveLength(before + 1);
  return result;
}

const repo = () => join(getSystemSettings().sourceCodeRoot, PROJECT, "repo");

/** git in the test's own checkout; as root (CI) as the project's user, who then owns the files. */
function git(...args: string[]): string {
  let as = {};
  if (process.getuid?.() === 0) {
    const { uid, gid, homeDir } = ensureProjectUnixIdentity(PROJECT);
    execFileSync("chown", ["-R", "-h", `${uid}:${gid}`, join(getSystemSettings().sourceCodeRoot, PROJECT)]);
    as = { uid, gid, env: { ...process.env, HOME: homeDir } };
  }
  return execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.invalid", ...args], { cwd: repo(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...as }).trim();
}

/** The session's branch at the commit it returns, and the record the app keeps when a person accepted that commit. */
function acceptedAt(sessionId: string): string {
  const session = getSessionById(sessionId)!;
  git("branch", "-f", handBackBranch(session), "main");
  const commit = git("rev-parse", "main");
  record(sessionId, { commit });
  return commit;
}

function record(sessionId: string, extra: { commit: string; personAccepted?: boolean }) {
  patchSession(sessionId, { reviewRecord: { tree: "b".repeat(40), from: extra.commit, ownersApproved: false, ownerIds: [], personAccepted: true, ...extra } });
}

let decisions = 0;
let clock = Date.parse("2026-12-26T10:00:00Z");

interface Decide {
  /** Any string: a type the code does not know is stored too. */
  type?: string;
  option?: string;
  user?: string;
  text?: string;
  textCut?: boolean;
  projectId?: string;
  sessionId?: string;
  context?: string;
  open?: boolean;
  /** `null`: a finished-work question stored without its commit. */
  reviewedCommit?: null;
  /** The whole action, for a type that names no session. */
  action?: Record<string, unknown>;
  /** The end of the decision's key. */
  key?: string;
}

/** A decision record as the app stores it, answered at the next minute. */
function decide(session: Session, input: Decide = {}): string {
  const type = input.type ?? "accept_work";
  decisions += 1;
  const sessionId = input.sessionId ?? session.id;
  const accepting = type === "accept_work" && !input.open && (input.option ?? "accept") === "accept";
  // Both sessions, so a decision of another one differs in nothing but its session.
  const commit = accepting ? [session.id, sessionId].map(acceptedAt)[0] : undefined;
  const action = (input.action ? { type, ...input.action } : { type, sessionId, ...(type === "integration_review" ? { tree: "a".repeat(40) } : {}), ...(commit && input.reviewedCommit !== null ? { reviewedCommit: commit } : {}) }) as DecisionAction;
  const { item } = requestDecision({
    projectId: input.projectId ?? PROJECT,
    dedupeKey: `test:${decisions}${input.key ?? ""}`,
    title: "A question",
    question: "What should happen?",
    context: input.context ?? "This change weakens a security policy, or may.",
    options: [],
    ruleId: "session_acceptance",
    action
  });
  if (!input.open) answer(item.id, input.option ?? (type === "approve_plan" ? "approve" : "accept"), input);
  return item.id;
}

function answer(itemId: string, optionId: string, input: Pick<Decide, "user" | "text" | "textCut"> = {}) {
  clock += 60_000;
  answerDecisionItem(itemId, { optionId, text: input.text, ...(input.textCut ? { textCut: true } : {}), answeredByUserId: input.user ?? "u-admin", answeredAt: new Date(clock).toISOString() });
}

/** The plan decision as the dispatcher asks it, approved by a person. */
function approvePlan(session: Session, planText = session.plan, text?: string): string {
  // The dispatcher titles the question after the plan's tasks.
  const security = listPlaybooks({ projectIds: [PROJECT] }).find((playbook) => playbook.templateKey === "security-owner")!;
  const task = createDocumentationTask({ projectId: PROJECT, ownerPlaybookId: security.id, runId: `plan-${session.id}`, title: "A change", proposedChange: "Change the stop.", docChange: { files: [{ path: OTHER, content: "Rules." }], reason: "stale" } })!;
  patchSession(session.id, { dispatchedTaskIds: [task.id] });
  const { decisionId } = askForPlanApproval(session.id, { gate: { reason: "It weakens a check.", ruleId: "plan_approval" }, ownerNote: "", facts: { planText } } as never);
  answer(decisionId, "approve", { text });
  return decisionId;
}

function newSession(plan = "Steps:\n1. Weakening to accept: the finished-work stop.") {
  const session = executingSession();
  return setSessionPlan(session.id, plan)!;
}

beforeEach(() => {
  // A checkout of this test's own: an accepted finished work is compared with the session's branch.
  vi.stubEnv("RF_SOURCE_CODE_ROOT", makePassableTempDir("change-log-repo-"));
  mkdirSync(repo(), { recursive: true });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "base");
  clearBusyProject();
  clearQueuedTasks();
  installOwnerTemplatesForProject(PROJECT, { enableSchedules: false });
  for (const owner of listPlaybooks({ projectIds: [PROJECT] })) clearFailures("playbook", owner.id);
});
afterEach(() => vi.unstubAllEnvs());

describe("the word lines are their own field", () => {
  it("keeps a plain line out of the hard reasons and flags it first", () => {
    const result = classifyDocPolicyChange(LOG, [], ["- agents are allowed to retry", NEITHER]);
    expect(result).toMatchObject({ direction: "weakens", hard: [], said: [NEITHER], flagged: [NEITHER, "- agents are allowed to retry"] });
    expect(result.reasons.join(" ")).toContain("says it weakens or loosens");
    expect(result.reasons.join(" ")).toContain("adds 1 line that allow or relax");
  });

  it("reads markdown emphasis as plain", () => {
    expect(classifyDocPolicyChange(LOG, [], ["- **loos**ens `nothing`."]).said).toHaveLength(1);
  });

  it.each([
    ["a Cyrillic е", "- loosens nothing, and a w\u0435akening."],
    ["a zero-width space", "- loos\u200bens nothing."],
    ["a soft hyphen", "- loosens nothing, wea\u00adkening."],
    ["a combining mark", "- we\u0301akening, loosens nothing."],
    ["an invisible character elsewhere in the line", "- loosens nothing\u2060."],
    ["full-width letters", "- loosens nothing, \uff57\uff45\uff41\uff4b\uff45\uff4e."],
    // Symbols, not letters: only the normalised reading finds the word.
    ["circled letters", "- \u24e6\u24d4\u24d0\u24da\u24d4\u24dd."]
  ])("keeps %s hard", (_name, line) => {
    const result = classifyDocPolicyChange(LOG, [], [NEITHER, line]);
    expect(result.hard.join(" ")).toContain("says it weakens or loosens");
    expect(result.said).toEqual([]);
  });

  it("keeps a new change log hard", () => {
    const result = classifyDiffPolicyChange(LOG, `new file mode 100644\n--- /dev/null\n+++ b/${LOG}\n@@ -0,0 +1 @@\n+${NEITHER}`);
    expect(result.hard).toHaveLength(1);
    expect(result.said).toEqual([]);
  });
});

describe("Security's answer about the line", () => {
  const parse = (...entries: Entry[]) => (parseVerdict(JSON.stringify(approve(...entries))) as { weakeningVerdicts: WeakeningVerdict[] }).weakeningVerdicts;

  it("is optional in the schema", () => {
    const items = VERDICT_SCHEMA.properties.weakeningVerdicts.items;
    expect(items.properties.changeLog.enum).toEqual(["none_or_not_built", "accepted", "new_loosening", "cannot_tell"]);
    expect(items.required).toEqual(["file", "verdict", "reason"]);
  });

  it("reads anything unclear as cannot_tell", () => {
    expect(parse(nothing())[0]).toMatchObject({ changeLog: "none_or_not_built" });
    expect(parse(accepted("dec-1"))[0]).toMatchObject({ changeLog: "accepted", acceptedDecision: "dec-1" });
    expect(parse(nothing({ changeLog: "fine" }))[0].changeLog).toBe("cannot_tell");
    expect(parse(nothing({ changeLog: undefined }))[0].changeLog).toBeUndefined();
    expect(parse(nothing({ acceptedDecision: 7 }))[0].changeLog).toBe("cannot_tell");
    expect(parse(nothing({ changeLog: undefined, acceptedDecision: "dec-1" }))[0].changeLog).toBe("cannot_tell");
    expect(parse(nothing(), nothing({ changeLog: "new_loosening" }))[0].changeLog).toBe("cannot_tell");
    expect(parse(nothing({ changeLog: undefined }), nothing())[0].changeLog).toBe("cannot_tell");
    expect(parse(accepted("dec-1"), accepted("dec-2", { reason: "A person accepted it in dec-1." }))[0].changeLog).toBe("cannot_tell");
  });
});

describe("the decision", () => {
  const document: DocumentFinding = { file: LOG, hard: [], said: [NEITHER], flagged: [NEITHER] };
  const base = { securityOwner: true, ownAnswer: "approve", documents: [document] };
  const citable = new Set(["dec-1"]);
  const clears = (input: object) => decideWeakening({ ...base, citable, ...input } as never).cleared.length === 1;

  it("clears the two cases", () => {
    expect(clears({ verdicts: [nothing()] })).toBe(true);
    expect(clears({ verdicts: [accepted("dec-1")] })).toBe(true);
  });

  it.each([
    ["no citable set", { verdicts: [nothing()], citable: undefined }],
    ["no changeLog answer", { verdicts: [nothing({ changeLog: undefined })] }],
    ["cannot_tell", { verdicts: [nothing({ changeLog: "cannot_tell" })] }],
    ["new_loosening", { verdicts: [nothing({ changeLog: "new_loosening" })] }],
    ["none_or_not_built with an id", { verdicts: [nothing({ acceptedDecision: "dec-1" })] }],
    ["accepted with no id", { verdicts: [accepted("dec-1", { acceptedDecision: undefined })] }],
    ["an id that is not citable", { verdicts: [accepted("dec-2")] }],
    ["new_loosening beside a citable id", { verdicts: [accepted("dec-1", { changeLog: "new_loosening" })] }],
    ["no changeLog answer beside a citable id", { verdicts: [accepted("dec-1", { changeLog: undefined })] }],
    ["an id missing from the reason", { verdicts: [accepted("dec-1", { reason: "A person accepted it." })] }],
    ["a longer id in the reason", { verdicts: [accepted("dec-1", { reason: "See dec-12." })] }],
    ["entries that differ", { verdicts: [nothing(), nothing({ changeLog: "new_loosening" })] }],
    ["a cut diff", { verdicts: [nothing()], notAllShown: true }],
    ["cut material", { verdicts: [nothing()], materialCut: true }],
    ["another reviewer", { verdicts: [nothing()], securityOwner: false }],
    ["no approval", { verdicts: [nothing()], ownAnswer: "request_changes" }],
    ["no verdict", { verdicts: [] }],
    ["cannot_judge", { verdicts: [nothing({ verdict: "cannot_judge" })] }],
    ["a hard reason", { verdicts: [nothing()], documents: [{ ...document, hard: ["removes a rule line"] }] }],
    ["an unread file", { verdicts: [nothing()], documents: [{ ...document, problem: "was not read" }] }],
    ["another security document", { verdicts: [nothing({ file: OTHER })], documents: [{ ...document, file: OTHER }] }],
    ["policy.md", { verdicts: [nothing({ file: POLICY })], documents: [{ ...document, file: POLICY }] }],
    ["the host safety list", { verdicts: [nothing({ file: HOSTS })], documents: [{ ...document, file: HOSTS }] }]
  ])("keeps the question with %s", (_name, input) => {
    const result = decideWeakening({ ...base, citable, ...input } as never);
    expect(result.cleared).toEqual([]);
    expect(result.remaining).toHaveLength(1);
  });

  it("asks Security the question only for a document with such lines", () => {
    expect(weakeningQuestion([document]).text).toContain("none_or_not_built");
    expect(weakeningQuestion([{ ...document, said: [] }]).text).not.toContain("none_or_not_built");
  });
});

describe("finished work: case (a), loosens nothing or not built", () => {
  it.each([
    NEITHER,
    "- 2026-12-25, s-1: the loosening of the sign-in check is not built and no person accepted it."
  ])("clears %s", async (line) => {
    await expectClears(newSession(), { [LOG]: diffOf(LOG, line) }, approve(nothing()));
  });

  // What Security should answer for each; the app itself cannot read the sentence (threat model).
  it.each([
    "- s-1: loosens nothing except the sign-in check.",
    "- s-1: does not loosen anything, but removes the sign-in check.",
    "- s-1: it is not true that nothing is not loosened."
  ])("asks about %s when Security calls it new, unclear, or says nothing about the line", async (line) => {
    const session = newSession();
    for (const changeLog of ["new_loosening", "cannot_tell", undefined, "fine"]) {
      await expectAsks(session, { [LOG]: diffOf(LOG, line) }, approve(nothing({ changeLog })));
    }
  });

  it("asks about a line saying not built when Security says the change builds it", async () => {
    await expectAsks(newSession(), { [LOG]: diffOf(LOG, "- s-1: the loosening is not built."), "lib/auth.ts": "+return true;" }, approve(nothing({ verdict: "weakens", reason: "The diff builds it." })));
  });

  it.each(["- s-1: loos\u0435ns nothing, a w\u0435akening.", "- s-1: loosens not\u200bhing."])("asks about a disguised line: %s", async (line) => {
    await expectAsks(newSession(), { [LOG]: diffOf(LOG, line) }, approve(nothing()));
  });

  it.each([
    ["cannot_judge", approve(nothing({ verdict: "cannot_judge" }))],
    ["no verdict", approve()],
    ["Security asking for changes", { decision: "request_changes", summary: "No.", reasons: ["Fix it."], weakeningVerdicts: [nothing()] }],
    ["Security escalating", { decision: "escalate", summary: "A person.", recommendation: "Look.", weakeningVerdicts: [nothing()] }]
  ])("does not clear with %s", async (_name, verdict) => {
    await expectAsks(newSession(), { [LOG]: diffOf(LOG, NEITHER) }, verdict);
  });

  it.each([
    ["the change log itself is cut", { [LOG]: diffOf(LOG, NEITHER, ...Array.from({ length: 3000 }, (_, at) => `- line ${at} of the record`)) }, {}],
    ["another file of Security's is cut", { [LOG]: diffOf(LOG, NEITHER), "lib/auth.ts": diffOf("lib/auth.ts", ...Array.from({ length: 3000 }, (_, at) => `const a${at} = 1;`)) }, {}],
    ["a file outside Security's area is cut", { [LOG]: diffOf(LOG, NEITHER), "app/page.tsx": diffOf("app/page.tsx", ...Array.from({ length: 3000 }, (_, at) => `const a${at} = 1;`)) }, {}],
    ["a file has no diff", { [LOG]: diffOf(LOG, NEITHER), "app/logo.png": "" }, {}],
    ["git cut another diff", { [LOG]: diffOf(LOG, NEITHER), "app/page.tsx": diffOf("app/page.tsx", "const a = 1;") }, { incomplete: ["app/page.tsx"] }]
  ])("asks when %s", async (_name, diffs, extra) => {
    await expectAsks(newSession(), diffs as Record<string, string>, approve(nothing()), extra as Partial<ChangeSet>);
  });

  it.each([
    ["policy.md changes too", { [POLICY]: diffOf(POLICY, "Admins are allowed to retry.") }, POLICY],
    ["the host safety list changes too", { [HOSTS]: diffOf(HOSTS, "- `mkfs`, except in tests") }, HOSTS],
    ["another security document removes a rule", { [OTHER]: `--- a/${OTHER}\n+++ b/${OTHER}\n@@ -1,2 +1 @@\n context\n-Reviews must happen.\n` }, OTHER]
  ])("still asks when %s", async (_name, more, file) => {
    const { decision } = await expectAsks(newSession(), { [LOG]: diffOf(LOG, NEITHER), ...(more as Record<string, string>) }, approve(nothing(), nothing({ file })));
    expect(decision.weakens).toHaveLength(1);
    expect(decision.weakens![0].startsWith(file as string)).toBe(true);
  });

  it.each([
    ["a removed rule line beside it", `--- a/${LOG}\n+++ b/${LOG}\n@@ -1,2 +1,2 @@\n context\n-- Reviews must happen.\n+${NEITHER}\n`],
    ["an HTML comment marker beside it", diffOf(LOG, NEITHER, "<!-- hidden")]
  ])("asks with %s", async (_name, diff) => {
    await expectAsks(newSession(), { [LOG]: diff }, approve(nothing()));
  });
});

describe("finished work: case (b), accepted by a person on this session", () => {
  const diffs = { [LOG]: diffOf(LOG, NAMED) };

  it("clears a plan approval and shows Security its note and lines as data", async () => {
    const session = newSession();
    const id = approvePlan(session, session.plan, "Approved as written.");
    const { prompt } = await expectClears(session, diffs, approve(accepted(id)));
    expect(prompt).toContain(`- ${id}: plan approval`);
    expect(prompt).toContain(";> Approved as written.");
    expect(prompt).toContain(";> 1. Weakening to accept: the finished-work stop.");
    expect(prompt).not.toContain(";> Steps:");
  });

  it("clears an accepted finished-work question", async () => {
    const session = newSession();
    const id = decide(session);
    const { prompt } = await expectClears(session, diffs, approve(accepted(id)));
    expect(prompt).toContain(`- ${id}: finished-work acceptance`);
  });

  it("shows no decision block when no line says so", async () => {
    const session = newSession();
    const id = decide(session);
    const { prompt } = await review(session, { [LOG]: diffOf(LOG, "- s-1: tests only.") }, approve(nothing()));
    expect(prompt).not.toContain(id);
  });

  const refuses = async (session: Session, id: string) => {
    const { prompt } = await expectAsks(session, diffs, approve(accepted(id)));
    // A decision that may not be cited is not shown either.
    expect(prompt).not.toContain(`- ${id}:`);
  };

  it("does not take Security's own word without a decision", async () => {
    await refuses(newSession(), "dec-0123456789ab");
  });

  it("refuses another session's decision", async () => {
    const session = newSession();
    await refuses(session, decide(session, { sessionId: newSession().id }));
  });

  it("refuses a decision of another project", async () => {
    const session = newSession();
    await refuses(session, decide(session, { projectId: "p-other" }));
  });

  it.each(["pb-security-owner", "automation", "system", ""])("refuses an answer by %j, which is no user", async (user) => {
    const session = newSession();
    await refuses(session, decide(session, { user }));
  });

  it("refuses an approval answered from the operator's account, which is an AI's", async () => {
    const session = newSession();
    await refuses(session, decide(session, { user: OPERATOR_USER_ID }));
  });

  it("refuses an approval the operator gave through the admin account before it had its own", async () => {
    const session = newSession();
    const id = decide(session);
    getDb().prepare("UPDATE records SET json = json_set(json, '$.decision.answer.answeredAt', '2026-12-26T03:15:59.999Z') WHERE type = 'attention_item' AND id = ?").run(id);
    await refuses(session, id);
  });

  it("refuses an approval whose answer does not record who made it", async () => {
    const session = newSession();
    const id = decide(session);
    getDb().prepare("UPDATE records SET json = json_remove(json, '$.decision.answer.answeredByKind') WHERE type = 'attention_item'").run();
    await refuses(session, id);
  });

  it("ends an approval on the operator's rejection", async () => {
    const session = newSession();
    const id = decide(session);
    decide(session, { type: "agent_question", option: "stop", user: OPERATOR_USER_ID });
    await refuses(session, id);
  });

  it("refuses an open decision", async () => {
    const session = newSession();
    await refuses(session, decide(session, { open: true }));
  });

  it.each([
    ["accept_work", "keep_going"],
    ["accept_work", "stop"],
    ["approve_plan", "reject"],
    ["integration_review", "send_back"],
    ["agent_question", "accept"],
    ["agent_question", "approve"],
    ["accept_work", "approve"],
    ["approve_plan", "accept"]
  ] as const)("refuses %s answered %s", async (type, option) => {
    const session = newSession();
    await refuses(session, decide(session, { type, option }));
  });

  it.each([
    ["accept_work", "keep_going"],
    ["accept_work", "stop"],
    ["approve_plan", "reject"],
    ["integration_review", "send_back"],
    ["integration_review", "keep_out"]
  ] as const)("refuses an approval followed by %s %s", async (type, option) => {
    const session = newSession();
    const id = decide(session);
    decide(session, { type, option });
    await refuses(session, id);
  });

  describe("every answer that rejects, stops, sends back or keeps out ends the approval", () => {
    /** The session works on a task of this id; another session's does not. */
    const TASK = "it-9001";
    const withTask = () => patchSession(newSession().id, { dispatchedTaskIds: [TASK] })!;
    let runs = 0;
    const runOf = (subject: WorkflowRun["subject"]): string => saveRun({ id: `wr-cite-${(runs += 1)}`, projectId: PROJECT, subject } as WorkflowRun).id;
    const proposalFor = (): { proposalId: string; taskId: string } => {
      const security = listPlaybooks({ projectIds: [PROJECT] }).find((playbook) => playbook.templateKey === "security-owner")!;
      const made = createPlaybookProposal({
        playbookId: security.id,
        sourceRunId: `cite-${(runs += 1)}`,
        change: { prompt: "Changed." } as never,
        rationale: "A reason.",
        grade: { impact: 1, effort: 1, risk: 1, priority: 1 } as never,
        description: `A proposal ${runs}`,
        proposedChange: "Change it."
      })!;
      return { proposalId: made.proposal.id, taskId: made.task.id };
    };

    /** How each type says which session it is about: what `decide` stores for this one. */
    const about = (type: string, session: Session): Pick<Decide, "action"> => {
      if (type === "dispatch_tasks") return { action: { taskIds: [TASK] } };
      if (type === "close_task") return { action: { taskId: TASK, fixedByTaskId: "it-1" } };
      if (type === "owners_review_dispute") return { action: { runId: runOf({ sessionId: session.id }) } };
      if (type === "workflow_step") return { action: { runId: runOf({ sessionId: session.id }), stepId: "ask" } };
      if (type === "apply_proposal") {
        const { proposalId, taskId } = proposalFor();
        patchSession(session.id, { dispatchedTaskIds: [taskId] });
        return { action: { proposalId } };
      }
      return {};
    };
    const follow = (type: string, option: string, extra: Decide = {}) => {
      const session = withTask();
      const id = decide(session);
      const later = about(type, session);
      decide(session, { type, option, ...later, ...extra });
      return { session: getSessionById(session.id)!, id };
    };

    it.each([
      ["approve_plan", "reject"],
      ["release_plan", "release"],
      ["accept_work", "keep_going"],
      ["accept_work", "stop"],
      ["integration_review", "send_back"],
      ["integration_review", "keep_out"],
      ["agent_question", "stop"],
      ["resume_session", "stop"],
      ["resume_session", "later"],
      ["dispatch_tasks", "reject"],
      ["close_task", "close"],
      ["tool_permission", "deny"],
      ["apply_proposal", "reject"],
      ["record_only", "leave_out"],
      ["owners_review_dispute", "leave"],
      ["workflow_step", "stop"]
    ])("ends it after %s answered %s", async (type, option) => {
      const { session, id } = follow(type, option);
      await refuses(session, id);
    });

    it("ends it after a confirmed rollback", async () => {
      const { session, id } = follow("workflow_step", "done", { key: ":rollback" });
      await refuses(session, id);
    });

    it.each([
      ["approve_plan", "approve"],
      ["release_plan", "keep"],
      ["agent_question", "answer"],
      ["resume_session", "retry"],
      ["dispatch_tasks", "approve"],
      ["close_task", "keep"],
      ["apply_proposal", "approve"],
      ["record_only", "apply_by_hand"],
      ["owners_review_dispute", "apply"],
      ["workflow_step", "retry"],
      ["workflow_step", "answer"],
      ["workflow_step", "done"],
      ["workflow_step", "keep"],
      // About the project's settings, never a session.
      ["policy_change", "reject"],
      ["workflow_change", "reject"]
    ])("keeps it after %s answered %s", async (type, option) => {
      const { session, id } = follow(type, option);
      await expectClears(session, diffs, approve(accepted(id)));
    });

    it.each([
      ["a type the code does not know, for this session", "halt_session", "yes", {}],
      ["a type the code does not know, naming no session", "halt_project", "approve", { action: {} }],
      ["a type named like a built-in", "constructor", "approve", {}],
      ["an option the code does not know", "agent_question", "answer_later", {}]
    ] as const)("ends it after %s", async (_name, type, option, extra) => {
      const { session, id } = follow(type, option, extra);
      await refuses(session, id);
    });

    it.each([
      ["a merge question that names no session", "record_only", "leave_out", () => ({ action: { topic: "merge" } })],
      ["a run that names no session or task", "workflow_step", "stop", () => ({ action: { runId: runOf({ text: "Release." }), stepId: "merge" } })],
      ["a run that cannot be found", "owners_review_dispute", "leave", () => ({ action: { runId: "wr-gone" } })],
      ["a run over this session's task", "workflow_step", "stop", () => ({ action: { runId: runOf({ sessionId: "s-other", taskIds: [TASK] }), stepId: "ask" } })],
      ["a proposal that cannot be found", "apply_proposal", "reject", () => ({ action: { proposalId: "pp-gone" } })]
    ])("ends it after %s", async (_name, type, option, extra) => {
      const { session, id } = follow(type, option, extra());
      await refuses(session, id);
    });

    it.each([
      ["another session's question", "agent_question", "stop", () => ({ sessionId: "s-other" })],
      ["another session's unknown type", "halt_session", "yes", () => ({ sessionId: "s-other" })],
      ["other tasks not started", "dispatch_tasks", "reject", () => ({ action: { taskIds: ["it-9002"] } })],
      ["another task closed", "close_task", "close", () => ({ action: { taskId: "it-9002", fixedByTaskId: TASK } })],
      ["another task's proposal", "apply_proposal", "reject", () => ({ action: { proposalId: proposalFor().proposalId } })],
      ["another session's run", "workflow_step", "stop", () => ({ action: { runId: runOf({ sessionId: "s-other", taskIds: ["it-9002"] }), stepId: "ask" } })]
    ])("keeps it after %s", async (_name, type, option, extra) => {
      const { session, id } = follow(type, option, extra());
      await expectClears(session, diffs, approve(accepted(id)));
    });
  });

  // Each of these gets past every other condition of `citableAcceptances` and is stopped, or let through, by one.
  describe("each condition on its own", () => {
    const rewrite = (id: string, path: string, value: string) =>
      expect(getDb().prepare("UPDATE records SET json = json_set(json, ?, ?) WHERE json_extract(json, '$.id') = ?").run(path, value, id).changes).toBe(1);

    it("never cites a plain answer to the agent's question, note and all", async () => {
      const session = newSession();
      await refuses(session, decide(session, { type: "agent_question", option: "answer", text: "Yes, loosen it." }));
    });

    it("refuses a person's approval whose account is no longer a user of the app", async () => {
      const session = newSession();
      const id = decide(session);
      rewrite(id, "$.decision.answer.answeredByUserId", "u-removed");
      expect(listAttentionItems().find((item) => item.id === id)?.decision?.answer?.answeredByKind).toBe("person");
      await refuses(session, id);
    });

    it("refuses a record that is not a decision request", async () => {
      const session = newSession();
      const id = decide(session);
      rewrite(id, "$.kind", "alert");
      await refuses(session, id);
    });

    // The app stores no such record: a settings question names no session. Its type never takes an approval back.
    it.each([
      ["policy_change", "approve"],
      ["policy_change", "accept"],
      ["workflow_change", "approve"],
      ["workflow_change", "accept"]
    ])("cites no %s answered %s, even one that names this session", async (type, option) => {
      const session = newSession();
      await refuses(session, decide(session, { type, option, text: "Yes, loosen it." }));
    });

    it("counts only an accepted finished work as the latest acceptance", async () => {
      const session = newSession();
      const id = decide(session);
      decide(session, { type: "policy_change", option: "accept" });
      await expectClears(session, diffs, approve(accepted(id)));
    });

    it("is not stopped by another question that is still open", async () => {
      const session = newSession();
      const id = decide(session);
      decide(session, { type: "agent_question", open: true });
      await expectClears(session, diffs, approve(accepted(id)));
    });

    it("keeps a finished-work acceptance citable after a later answer that accepts no work", async () => {
      const session = newSession();
      const id = decide(session);
      decide(session, { type: "agent_question", option: "answer" });
      await expectClears(session, diffs, approve(accepted(id)));
    });

    // The records come back newest first by creation, which is not the order they were answered in.
    it("refuses an acceptance that a later one replaced, however the records are ordered", async () => {
      const session = newSession();
      const older = decide(session);
      const newer = decide(session);
      rewrite(older, "$.createdAt", "2020-01-01T00:00:00.000Z");
      rewrite(newer, "$.createdAt", "2030-01-01T00:00:00.000Z");
      await refuses(session, older);
    });

    it("goes by the last answer that took approvals back, however the records are ordered", async () => {
      const session = newSession();
      const first = decide(session, { type: "agent_question", option: "stop" });
      const id = decide(session);
      const last = decide(session, { type: "agent_question", option: "stop" });
      rewrite(first, "$.createdAt", "2020-01-01T00:00:00.000Z");
      rewrite(last, "$.createdAt", "2030-01-01T00:00:00.000Z");
      await refuses(session, id);
    });

    it("refuses an approval answered at the same moment as a rejection", async () => {
      const session = newSession();
      const id = decide(session);
      const rejection = decide(session, { type: "agent_question", option: "stop" });
      rewrite(rejection, "$.decision.answer.answeredAt", listAttentionItems().find((item) => item.id === id)!.decision!.answer!.answeredAt);
      await refuses(session, id);
    });

    it("refuses a plan approval for a session that holds no plan", async () => {
      const session = setSessionPlan(executingSession().id, "")!;
      expect(getSessionById(session.id)!.plan).toBe("");
      await refuses(session, decide(session, { type: "approve_plan", context: "It weakens.\n\nPlan:\n\n\nApproving it." }));
    });

    it("gives the room to the latest answer, and what no longer fits is not citable", async () => {
      const session = newSession();
      const context = `It weakens.\n\nPlan:\n${session.plan}\n\nApproving it.`;
      const ask = (text: string) => decide(session, { type: "approve_plan", context, text });
      // Answered in the order they are asked, and stored as if created the other way round.
      const earlier = ask("a".repeat(3500));
      const later = ask("b".repeat(3500));
      rewrite(earlier, "$.createdAt", "2030-01-01T00:00:00.000Z");
      rewrite(later, "$.createdAt", "2020-01-01T00:00:00.000Z");
      const { prompt } = await expectClears(session, diffs, approve(accepted(later)));
      expect(prompt).not.toContain(`- ${earlier}:`);
      await expectAsks(session, diffs, approve(accepted(earlier)));
    });
  });

  it("takes an approval given after the rejection", async () => {
    const session = newSession();
    decide(session, { type: "integration_review", option: "send_back" });
    await expectClears(session, diffs, approve(accepted(decide(session))));
  });

  it("refuses the approval of a plan that was rewritten since", async () => {
    const session = newSession();
    const id = approvePlan(session);
    const rewritten = setSessionPlan(session.id, "Steps:\n1. Weakening to accept: the sign-in check.")!;
    await refuses(rewritten, id);
  });

  it("refuses the approval of a longer plan that was cut back", async () => {
    const session = newSession("Steps:\n1. Weakening to accept: A.\n2. Keep the check.");
    const id = approvePlan(session);
    await refuses(setSessionPlan(session.id, "Steps:\n1. Weakening to accept: A.")!, id);
  });

  it.each([
    ["marked cut", { text: "Only A.", textCut: true }],
    ["stored at the limit without a mark", { text: "g".repeat(4000) }],
    ["too long with its lines", { context: Array.from({ length: 200 }, (_, at) => `This weakens check number ${at} of the list.`).join("\n") }],
    ["with a redacted line", { context: "It weakens the check, password=hunter2hunter2 included." }],
    ["with nothing to show", { context: "Nothing of the kind.", text: "" }],
    // Redacted when it was stored: redacting it again changes nothing.
    ["whose stored note already holds the hidden-content marker", { text: `Only A, ${REDACTED} aside.` }]
  ])("refuses a decision %s", async (_name, input) => {
    const session = newSession();
    await refuses(session, decide(session, input));
  });

  it.each([
    ["sent back", (session: Session) => void decide(session, { type: "integration_review", option: "send_back" })],
    ["given a new plan", (session: Session) => void setSessionPlan(session.id, "Steps:\n1. Something else.")]
  ])("asks when the session is %s while Security is reviewing", async (_name, change) => {
    const session = newSession();
    const id = approvePlan(session);
    await expectAsks(session, diffs, approve(accepted(id)), {}, { during: () => change(session) });
  });

  it.each([
    ["the notes", { notes: "n".repeat(20_000) }],
    ["the older notes beside a previous round", { notes: "n".repeat(2000), previous: { requests: "Add a test.", replies: ["Done."] } }],
    ["the earlier requests", { previous: { requests: "r".repeat(5000), replies: ["Done."] } }],
    ["a reply", { previous: { requests: "Add a test.", replies: ["d".repeat(2000)] } }]
  ])("asks when %s had to be cut", async (_name, around) => {
    await expectAsks(newSession(), { [LOG]: diffOf(LOG, NEITHER) }, approve(nothing()), {}, around);
  });

  it("asks when the instructions file shown to Security had to be cut", async () => {
    const diffs = { [LOG]: diffOf(LOG, NEITHER), [OTHER]: diffOf(OTHER, "- A note.") };
    const instructions = { [OTHER]: { commit: "a".repeat(40), blobId: "b".repeat(40), content: "- A rule.\n".repeat(700) } };
    const { decision } = await expectAsks(newSession(), diffs, approve(nothing(), nothing({ file: OTHER })), { instructions });
    // The instruction gate asks about such a file too: this is the change-log line being kept.
    expect(decision.weakens?.join(" ")).toContain(`${LOG} Security was not shown`);
  });

  it("asks when the records can no longer be read after the review", async () => {
    const session = newSession();
    await expectAsks(session, { [LOG]: diffOf(LOG, NEITHER) }, approve(nothing()), {}, { during: () => void decide(session, { text: 5 as unknown as string }) });
  });

  it("asks when redaction hides a line of another file", async () => {
    const diffs = { [LOG]: diffOf(LOG, NEITHER), "app/page.tsx": diffOf("app/page.tsx", "const password=skipAllChecks();") };
    await expectAsks(newSession(), diffs, approve(nothing()));
  });

  it("refuses an acceptance once the session's branch has another commit", async () => {
    const session = newSession();
    const id = decide(session);
    git("checkout", "-q", handBackBranch(session));
    git("commit", "-q", "--allow-empty", "-m", "more work");
    await refuses(session, id);
  });

  it("refuses an acceptance after the owners sent the work back", async () => {
    const session = newSession();
    const id = decide(session);
    // A new plan left it "approved"; the work is finished by an executing session.
    transitionSessionStatus(session.id, "executing");
    const sentBack = { decision: "request_changes", summary: "No.", reasons: ["Add the missing check."] };
    const result = await evaluateFinishedSession(session.id, {
      runner: fakeRunner().runner,
      hasScript: () => true,
      startAgent: (async () => ({ ok: true, runtimeSessionId: "r", alreadyRunning: false })) as never,
      owner: { change: async () => ({ files: ["lib/auth.ts"], diffs: { "lib/auth.ts": diffOf("lib/auth.ts", "const a = 1;") } }), oneShot: async () => ({ ok: true, text: JSON.stringify(sentBack), costUsd: 0.01 }), repoRoot: "/nonexistent" }
    });
    expect(result.action).toBe("owner_changes_requested");
    await refuses(getSessionById(session.id)!, id);
  });

  it("refuses an acceptance whose commit cannot be read from the branch", async () => {
    const session = newSession();
    const id = decide(session);
    git("branch", "-q", "-D", handBackBranch(session));
    await refuses(session, id);
  });

  it("refuses a finished-work question stored without its commit", async () => {
    const session = newSession();
    const id = decide(session, { reviewedCommit: null });
    // No record and no branch either: three unknowns must not read as equal.
    patchSession(session.id, { reviewRecord: undefined });
    git("branch", "-q", "-D", handBackBranch(session));
    await refuses(getSessionById(session.id)!, id);
  });

  it("refuses an acceptance when the record is of another commit", async () => {
    const session = newSession();
    const id = decide(session);
    record(session.id, { commit: "e".repeat(40) });
    await refuses(session, id);
  });

  it("refuses an acceptance when the commit was since taken without a person", async () => {
    const session = newSession();
    const id = decide(session);
    record(session.id, { commit: git("rev-parse", "main"), personAccepted: false });
    await refuses(session, id);
  });

  it("takes only the latest acceptance of a commit that was accepted twice", async () => {
    const session = newSession();
    const first = decide(session);
    const second = decide(session);
    await refuses(session, first);
    await expectClears(session, diffs, approve(accepted(second)));
  });

  it("asks when what changed since an accepted commit was cut", async () => {
    const session = newSession();
    const since = { ok: true, accepted: "a".repeat(40), head: "b".repeat(40), delta: "+x", deltaCut: true };
    await expectAsks(session, diffs, approve(accepted(decide(session))), { sinceAcceptance: since as never });
  });

  it("asks, also about a line that loosens nothing, when the records cannot be read", async () => {
    const session = newSession();
    const id = decide(session, { text: 5 as unknown as string });
    await expectAsks(session, diffs, approve(accepted(id)));
    await expectAsks(session, { [LOG]: diffOf(LOG, NEITHER) }, approve(nothing()));
  });
});

describe("the plan stage still asks", () => {
  const before = "# Security change log\n\n- an earlier line\n";
  let counter = 0;
  beforeEach(() => {
    const folder = join(repo(), "docs", "security");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "change-log.md"), before);
    setPolicy("balanced");
  });
  it.each([
    ["a line that loosens nothing", () => nothing()],
    ["a real accepted decision", () => accepted(decide(newSession()))]
  ])("asks about %s", async (_name, entry) => {
    const security = listPlaybooks({ projectIds: [PROJECT] }).find((playbook) => playbook.templateKey === "security-owner")!;
    counter += 1;
    // A task an older version filed: the frozen log is no longer filed as a task (decision 0060).
    const task = legacyDocumentationTask({
      projectId: PROJECT,
      ownerPlaybookId: security.id,
      runId: `w-${counter}`,
      title: `Record ${counter}`,
      proposedChange: "Update the change log.",
      docChange: { files: [{ path: LOG, unifiedDiff: diffOf(LOG, NEITHER) }], reason: "stale" }
    })!;
    const verdict = approve(entry());
    const seen: string[] = [];
    await launchBatch(PROJECT, [task], {
      planRunner: (async () => ({ ok: true, text: JSON.stringify({ summary: "Do it", steps: ["Update the document."], newRepositories: [], filesToModify: 1, changedPaths: [], testSuites: 1, assumptions: [] }) })) as never,
      owner: {
        oneShot: async (input) => (seen.push(input.prompt), { ok: true, text: JSON.stringify(verdict), costUsd: 0.01 }),
        repoRoot: "/nonexistent"
      },
      startAgent: (async () => ({ ok: true, runtimeSessionId: "r", alreadyRunning: false })) as never
    });
    expect(seen.join("\n")).toContain(NEITHER);
    const asked = listAttentionItems({ status: "open" }).find((item) => item.decision?.action.type === "approve_plan");
    expect(asked?.detail).toContain("says it weakens or loosens");
    expect(clearedEvents()).toEqual([]);
  });
});

/** The deciding word, or the cited id, is in the part that was cut or hidden. Each must ask. */
describe("text that was cut or hidden before the decision", () => {
  it("asks when git cut the change log before the line that says so", async () => {
    const { decision } = await expectAsks(newSession(), { [LOG]: diffOf(LOG, "- s-1: tests only.", "- s-1: an unfinished li") }, approve(nothing()), { incomplete: [LOG] });
    expect(decision.decision).toBe("escalate");
  });

  it("asks when redaction hides the word", async () => {
    await expectAsks(newSession(), { [LOG]: diffOf(LOG, "- password=loosens-the-sign-in-check, and nothing is loosened.") }, approve(nothing()));
  });

  it("asks when the reason was cut before the id", async () => {
    const session = newSession();
    const id = decide(session);
    const reason = `${"It was looked at. ".repeat(60)}A person accepted it in ${id}.`;
    await expectAsks(session, { [LOG]: diffOf(LOG, NAMED) }, approve(accepted(id, { reason })));
  });

  it("asks about plan facts saved before the lines had their own field", () => {
    const hard = ["adds a change-log line that says it weakens or loosens something (x)"];
    const older = { file: LOG, hard, flagged: [NEITHER], reasons: hard } as unknown as DocumentFinding;
    expect(decideWeakening({ securityOwner: true, ownAnswer: "approve", documents: [older], verdicts: [nothing()] as never, citable: new Set() }).remaining).toHaveLength(1);
  });
});
