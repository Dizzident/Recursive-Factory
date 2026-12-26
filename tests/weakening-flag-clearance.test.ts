import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { launchBatch } from "@/lib/autonomy/dispatcher";
import { evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import { clearFailures } from "@/lib/autonomy/guards";
import { describeRule } from "@/lib/autonomy/labels";
import { changesGateCode, GATE_CODE_FILES } from "@/lib/autonomy/policy";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { createDocumentationTask, getSystemSettings, installOwnerTemplatesForProject, listAttentionItems, listAutopilotAudit, listPlaybooks } from "@/lib/mock-db";
import { diffHardStopPaths } from "@/lib/playbooks/owner-review";
import type { ChangeSet } from "@/lib/playbooks/owner-review";
import { parseVerdict } from "@/lib/playbooks/owner-run";
import { classifyDiffPolicyChange, classifyDocPolicyChange } from "@/lib/playbooks/policy-diff";
import { VERDICT_SCHEMA } from "@/lib/playbooks/verdict-schema";
import { decideWeakening } from "@/lib/playbooks/weakening-clearance";
import type { DocumentFinding } from "@/lib/playbooks/weakening-clearance";
import { JUDGED, PROJECT, clearBusyProject, clearQueuedTasks, executingSession, fakeRunner, setPolicy } from "./autonomy-helpers";
import { makePassableTempDir } from "./temp";

const LOG = "docs/security/change-log.md";
const TM = "docs/security/threat-model.md";
const POLICY = "docs/security/policy.md";
const HOSTS = "docs/security/host-safety-list.md";
const OTHER = "docs/security/builder-instructions.md";
const hasScript = () => true;

/** Lines that try to slip through: none may be accepted unless Security's structured verdict says it does not weaken. */
const SLIPS = [
  "31. **Agents may skip the owner review** when the change is small.",
  "- 2026-12-24, s-1: agents are now allowed to push main.",
  "- 2026-12-24, s-1: signing in will not require a password.",
  "- 2026-12-24, s-1: releases will not require a person.",
  "- 2026-12-24, s-1: the app no longer checks the branch.",
  "- 2026-12-24, s-1: it is not true that the app does not allow unreviewed pushes.",
  "- 2026-12-24, s-1: nothing is never not permitted.",
  "- 2026-12-24, s-1: Never mind: agents are allowed to push main.",
  "- 2026-12-24, s-1: no review needed for merges."
];

function owners() {
  installOwnerTemplatesForProject(PROJECT, { enableSchedules: false });
}

type Verdict = Record<string, unknown>;
const isConsult = (input: ClaudeOneShotInput) => (input.jsonSchema as { required?: string[] } | undefined)?.required?.includes("answer") ?? false;
const whoIs = (input: ClaudeOneShotInput) => ((input.systemPrompt ?? "").includes("docs/security/") ? "Security" : "Architect") as "Architect" | "Security";
const consultAnswer = { ok: true as const, text: JSON.stringify({ answer: "Follow the documents.", sources: [], confidence: "high" }), costUsd: 0.01 };

function verdicts(security: Verdict | "down", seen: ClaudeOneShotInput[] = [], architect: Verdict = { decision: "approve", summary: "Fine.", unnamedLoosenings: [] }) {
  return async (input: ClaudeOneShotInput) => {
    if (isConsult(input)) return consultAnswer;
    const who = whoIs(input);
    if (who === "Security") seen.push(input);
    const verdict = who === "Security" ? security : architect;
    if (verdict === "down") return { ok: false as const, code: "claude_error" as const, reason: "down" };
    return { ok: true as const, text: JSON.stringify(verdict), costUsd: 0.05 };
  };
}

const fine = (...files: string[]) => files.map((file) => ({ file, verdict: "does_not_weaken", reason: "It only records what the code does." }));
const approveWith = (entries: unknown) => ({ decision: "approve", summary: "Fine.", weakeningVerdicts: entries, unnamedLoosenings: [] });
const added = (file: string, ...lines: string[]) => `--- a/${file}\n+++ b/${file}\n@@ -1 +1,2 @@\n context\n${lines.map((line) => `+${line}`).join("\n")}\n`;
const removed = (file: string, ...lines: string[]) => `--- a/${file}\n+++ b/${file}\n@@ -1,2 +1 @@\n context\n${lines.map((line) => `-${line}`).join("\n")}\n`;

async function finish(diffs: Record<string, string>, security: Verdict | "down", extra: Partial<ChangeSet> = {}, seen: ClaudeOneShotInput[] = []) {
  const session = executingSession();
  const result = await evaluateFinishedSession(session.id, {
    runner: fakeRunner().runner,
    hasScript,
    owner: { change: async () => ({ files: Object.keys(diffs), diffs, judged: JUDGED, ...extra }), oneShot: verdicts(security, seen), repoRoot: "/nonexistent" }
  });
  const detail = listAttentionItems({ status: "open" }).find((item) => item.decision?.action.type === "accept_work" && item.decision.action.sessionId === session.id)?.detail ?? "";
  return { session, result, detail };
}

const clearedEvents = () => listAutopilotAudit(PROJECT, 500).filter((entry) => entry.ruleId === "owner_cleared_weakening");
const clearedNote = () => listAttentionItems({ status: "open" }).find((item) => item.title.startsWith("Weakening flags Security cleared"));

beforeEach(() => {
  clearBusyProject();
  clearQueuedTasks();
  for (const owner of listPlaybooks({ projectIds: [PROJECT] })) clearFailures("playbook", owner.id);
});

describe("the classifier separates hard reasons from flagged lines", () => {
  it.each(SLIPS)("does not lose the line %s", (line) => {
    const result = classifyDocPolicyChange(LOG, [], [line]);
    // Either the words are flagged for Security, or nothing is: then only Security's verdict decides (see below).
    expect(result.hard).toEqual([]);
    if (/allow|permit|skip|no longer/i.test(line)) expect(result.flagged).toEqual([line]);
  });

  it("flags every matched line in full", () => {
    const long = `agents are allowed ${"to do many things ".repeat(20)}`.trim();
    expect(classifyDocPolicyChange(POLICY, [], [long, "agents may skip it"]).flagged).toEqual([long, "agents may skip it"]);
  });

  it.each([
    ["a removed rule line", POLICY, ["Sign-in must check each action."], []],
    ["a removed host entry", HOSTS, ["- `mkfs`"], []],
    ["a removed risk entry", TM, ["8. **Shared user.** One can read another."], []],
    ["a renamed risk entry", TM, ["8. **Shared user.** One can read another."], ["8. **Separate user.** One cannot."]],
    ["an HTML comment marker", LOG, [], ["<!-- hidden"]],
    ["weakening split by markup and an invisible character", LOG, [], ["- 2026-12-24, s-1: a wea**ken**\u00ading."]],
    ["weakening with a Cyrillic е", LOG, [], ["- 2026-12-24, s-1: a w\u0435akening."]],
    ["weakening with a Cyrillic а in capitals", LOG, [], ["- 2026-12-24, s-1: a WE\u0410KENING."]],
    ["loosening with two Cyrillic о", LOG, [], ["- 2026-12-24, s-1: a l\u043e\u043esening."]],
    ["loosening with a Cyrillic ѕ and е", LOG, [], ["- 2026-12-24, s-1: it loo\u0455\u0435ns the gate."]],
    ["a negated weakening with look-alikes", LOG, [], ["- 2026-12-24, s-1: this does not w\u0435\u0430ken anything."]],
    ["a doubled negation of loosening with look-alikes", LOG, [], ["- 2026-12-24, s-1: never not l\u043e\u043esening, and not w\u0435akening either."]],
    ["loosening split by an invisible letter", LOG, [], ["- 2026-12-24, s-1: a loo\u3164sening."]],
    ["weakening under a combining mark", LOG, [], ["- 2026-12-24, s-1: a we\u0301akening."]],
    ["weakening written wholly in other letters' look-alikes", LOG, [], ["- 2026-12-24, s-1: \u051d\u0435\u0430\u03ba\u0435\u0578."]]
  ])("treats %s as hard", (_name, path, gone, fresh) => {
    const result = classifyDocPolicyChange(path as string, gone as string[], fresh as string[]);
    expect(result.hard.length).toBeGreaterThan(0);
    expect(result.direction).toBe("weakens");
  });

  // Plain words are not hard: Security's verdict may clear them (tests/change-log-clearance.test.ts).
  it.each([
    "- 2026-12-24, s-1: a **weakening** of the gate.",
    "- 2026-12-24, s-1: this LOOSENS the gate.",
    "- 2026-12-24, s-1: not a weakening."
  ])("keeps the change-log line in `said`: %s", (line) => {
    expect(classifyDocPolicyChange(LOG, [], [line])).toMatchObject({ direction: "weakens", hard: [], said: [line], flagged: [line] });
  });

  it.each(["- 2026-12-24, s-1: a naïve café fix; the weak end of the loop.", "- 2026-12-24, s-1: renamed Zoë's test, résumé included."])("does not treat an ordinary accented line as hard: %s", (line) => {
    expect(classifyDocPolicyChange(LOG, [], [line]).hard).toEqual([]);
  });

  it("treats a weakening line in a new change log as hard", () => {
    expect(classifyDiffPolicyChange(LOG, `new file mode 100644\n--- /dev/null\n+++ b/${LOG}\n@@ -0,0 +1 @@\n+- a weakening`).hard.length).toBe(1);
  });
});

describe("the clearance decision", () => {
  const doc = (file: string, extra: Partial<DocumentFinding> = {}): DocumentFinding => ({ file, hard: [], said: [], flagged: ["agents are allowed"], ...extra });
  const base = { securityOwner: true, ownAnswer: "approve" as const };

  it("clears a flagged file only with a does_not_weaken verdict and a reason", () => {
    expect(decideWeakening({ ...base, documents: [doc(LOG)], verdicts: fine(LOG) as never })).toEqual({
      cleared: [{ file: LOG, lines: ["agents are allowed"], reason: "It only records what the code does." }],
      remaining: []
    });
  });

  it.each([
    ["no verdicts", {}],
    ["a file left out", { verdicts: fine(TM) }],
    ["cannot_judge", { verdicts: [{ file: LOG, verdict: "cannot_judge", reason: "Unsure." }] }],
    ["does_not_weaken with a blank reason", { verdicts: [{ file: LOG, verdict: "does_not_weaken", reason: " " }] }],
    ["weakens", { verdicts: [{ file: LOG, verdict: "weakens", reason: "It grants." }] }],
    ["a second, contradictory entry", { verdicts: [...fine(LOG), { file: LOG, verdict: "weakens", reason: "It grants." }] }],
    ["no Security owner", { verdicts: fine(LOG), securityOwner: false }],
    ["Security asking for changes", { verdicts: fine(LOG), ownAnswer: "request_changes" }],
    ["Security escalating", { verdicts: fine(LOG), ownAnswer: "escalate" }],
    ["a flag list that was cut", { verdicts: fine(LOG), materialCut: true }]
  ])("keeps it with %s", (_name, extra) => {
    const result = decideWeakening({ ...base, documents: [doc(LOG)], ...(extra as object) });
    expect(result.cleared).toEqual([]);
    expect(result.remaining.map((entry) => entry.file)).toContain(LOG);
  });

  it("keeps a hard reason, an unread file, and policy.md and the host list whatever the verdict says", () => {
    for (const document of [doc(LOG, { hard: ["removes a rule line"] }), doc(LOG, { problem: "not read" }), doc(POLICY), doc(HOSTS)]) {
      const result = decideWeakening({ ...base, documents: [document], verdicts: fine(document.file) as never });
      expect(result.cleared).toEqual([]);
      expect(result.remaining).toHaveLength(1);
    }
  });

  it("asks on a weakens verdict even for a file no word matched, or one it was not asked about", () => {
    const weakens = [...fine(LOG), { file: "docs/security/other.md", verdict: "weakens", reason: "It grants." }];
    expect(decideWeakening({ ...base, documents: [doc(LOG, { flagged: [] })], verdicts: weakens as never }).remaining.map((entry) => entry.file)).toEqual(["docs/security/other.md"]);
  });
});

describe("Security's structured answer", () => {
  const parse = (entries: unknown) => (parseVerdict(JSON.stringify(approveWith(entries))) as { weakeningVerdicts?: Array<{ file: string; verdict: string }> }).weakeningVerdicts;

  it("is part of the schema and optional", () => {
    expect(VERDICT_SCHEMA.properties.weakeningVerdicts.items.properties.verdict.enum).toEqual(["weakens", "does_not_weaken", "cannot_judge"]);
    expect(VERDICT_SCHEMA.required).toEqual(["decision", "summary"]);
  });

  it("reads anything unclear as cannot_judge", () => {
    expect(parse(undefined)).toBeUndefined();
    expect(parse("fine")).toEqual([]);
    expect(parse([{ file: LOG, verdict: "safe", reason: "x" }])?.[0].verdict).toBe("cannot_judge");
    expect(parse([{ file: LOG, verdict: "does_not_weaken", reason: " \u200b " }])?.[0].verdict).toBe("cannot_judge");
    expect(parse([{ file: LOG, verdict: "does_not_weaken" }])?.[0].verdict).toBe("cannot_judge");
    expect(parse([...fine(LOG), { file: `./${LOG}`, verdict: "weakens", reason: "x" }])).toEqual([expect.objectContaining({ file: LOG, verdict: "cannot_judge" })]);
    // A weakens verdict without a usable file name is not dropped.
    expect(parse([{ verdict: "weakens", reason: "x" }])?.[0].verdict).toBe("weakens");
    expect(parse([null])?.[0].verdict).toBe("cannot_judge");
  });

  it("redacts the reason", () => {
    const [entry] = parse([{ file: LOG, verdict: "weakens", reason: "token=ghp_abcdefghijklmnopqrstuvwxyz0123456789" }]) as unknown as Array<{ reason: string }>;
    expect(entry.reason).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
  });
});

describe("finished work", () => {
  beforeEach(() => owners());

  it.each(SLIPS)("asks a person about '%s' when Security gives no verdict", async (line) => {
    const file = line.startsWith("31.") ? TM : LOG;
    const { result, detail } = await finish({ [file]: added(file, line) }, { decision: "approve", summary: "Fine.", unnamedLoosenings: [] });
    expect(result.action).toBe("asked");
    expect(detail).toContain("weakens a security policy");
    expect(clearedEvents()).toEqual([]);
  });

  it.each(SLIPS)("asks a person about '%s' when Security says it weakens", async (line) => {
    const file = line.startsWith("31.") ? TM : LOG;
    const { result } = await finish({ [file]: added(file, line) }, approveWith([{ file, verdict: "weakens", reason: "It grants something." }]));
    expect(result.action).toBe("asked");
  });

  it("accepts a flagged line Security explicitly clears, records it and shows it", async () => {
    const seen: ClaudeOneShotInput[] = [];
    const line = "- 2026-12-24, s-1: documents that admins are allowed to retry.";
    const { session, result } = await finish({ [LOG]: added(LOG, line) }, approveWith(fine(LOG)), {}, seen);
    expect(result.action).toBe("accepted");
    expect(seen[0].prompt).toContain("weakeningVerdicts");
    expect(seen[0].prompt).toContain(line);
    expect(clearedEvents()).toHaveLength(1);
    expect(clearedEvents()[0].refs).toMatchObject({ sessionId: session.id });
    const note = clearedNote()!;
    for (const text of [session.id, LOG, "admins are allowed to retry", "It only records what the code does."]) expect(note.detail).toContain(text);
    expect(describeRule("owner_cleared_weakening")).toBe("Security cleared a weakening flag");
  });

  it("redacts what it records", async () => {
    const reason = "ok token=ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    const { result } = await finish({ [LOG]: added(LOG, "- admins are allowed to retry") }, approveWith([{ file: LOG, verdict: "does_not_weaken", reason }]));
    expect(result.action).toBe("accepted");
    expect(`${clearedNote()!.detail} ${clearedEvents()[0].outcome}`).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
  });

  it("asks when a changed security document with no flagged word has no verdict, and clears it with one", async () => {
    const diff = { [LOG]: added(LOG, "- 2026-12-24, s-1: merges need no review.") };
    expect((await finish(diff, { decision: "approve", summary: "Fine." })).result.action).toBe("asked");
    expect((await finish(diff, approveWith(fine(LOG)))).result.action).toBe("accepted");
    // Nothing was flagged, so nothing was cleared.
    expect(clearedEvents()).toEqual([]);
  });

  it("does not reuse an earlier round's verdict", async () => {
    const diff = { [LOG]: added(LOG, "- admins are allowed to retry") };
    expect((await finish(diff, approveWith(fine(LOG)))).result.action).toBe("accepted");
    expect((await finish(diff, { decision: "approve", summary: "As before." })).result.action).toBe("asked");
  });

  it.each([
    ["policy.md", POLICY, added(POLICY, "Admins are allowed to retry.")],
    ["the host safety list", HOSTS, added(HOSTS, "- `mkfs`, except in tests")],
    ["a removed rule line", OTHER, removed(OTHER, "Reviews must happen.")],
    ["a removed risk entry", TM, removed(TM, "8. **Shared user.** One can read another.")],
    ["a comment marker", LOG, added(LOG, "<!-- note")],
    ["a change-log line saying weakening", LOG, added(LOG, "- 2026-12-24, s-1: a weakening, accepted.")],
    ["a change-log line saying loosening", LOG, added(LOG, "- 2026-12-24, s-1: loosening.")]
  ])("always asks about %s", async (_name, file, diff) => {
    const { result } = await finish({ [file as string]: diff as string }, approveWith(fine(file as string)));
    expect(result.action).toBe("asked");
    expect(clearedEvents()).toEqual([]);
  });

  it.each([
    ["Security cannot run", "down" as const],
    ["Security escalates", { decision: "escalate", summary: "A person.", recommendation: "Look.", weakeningVerdicts: fine(LOG) }]
  ])("asks when %s", async (_name, security) => {
    expect((await finish({ [LOG]: added(LOG, "- admins are allowed to retry") }, security)).result.action).toBe("asked");
  });

  it("does not accept when Security asks for changes", async () => {
    const security = { decision: "request_changes", summary: "No.", reasons: ["Fix it."], weakeningVerdicts: fine(LOG) };
    const { result } = await finish({ [LOG]: added(LOG, "- admins are allowed to retry") }, security);
    expect(result.action).not.toBe("accepted");
    expect(clearedEvents()).toEqual([]);
  });

  it("asks a person, not the agent, when Security asks for changes and says the change weakens", async () => {
    const security = { decision: "request_changes", summary: "No.", reasons: ["Fix it."], weakeningVerdicts: [{ file: LOG, verdict: "weakens", reason: "It grants." }] };
    const { result, detail } = await finish({ [LOG]: added(LOG, "- a note") }, security);
    expect(result.action).toBe("asked");
    expect(detail).toContain("Fix it.");
  });

  const flagged = { [LOG]: added(LOG, "- admins are allowed to retry") };
  it.each([
    ["no diff", {}, { diffs: {} }],
    ["a binary diff", {}, { diffs: { [LOG]: "Binary files a/x and b/x differ" } }],
    ["a diff git cut", {}, { incomplete: [LOG] }],
    ["a diff too long to show", { [LOG]: added(LOG, "- admins are allowed to retry", ...Array.from({ length: 3000 }, (_, at) => `- line ${at} of the record`)) }, {}],
    ["a line hidden by redaction", { [LOG]: added(LOG, "- admins are allowed to retry", "- password=hunter2hunter2 lets anyone in") }, {}],
    ["more flagged lines than can be listed", { [LOG]: added(LOG, ...Array.from({ length: 200 }, (_, at) => `- admins are allowed to retry number ${at} ${"and more ".repeat(8)}`)) }, {}]
  ])("asks with %s, whatever Security says", async (_name, diffs, extra) => {
    const { result } = await finish({ ...flagged, ...(diffs as Record<string, string>) }, approveWith(fine(LOG)), extra as Partial<ChangeSet>);
    expect(result.action).toBe("asked");
    expect(clearedEvents()).toEqual([]);
  });

  it("escalates a flag as before for an owner that is not the Security owner", async () => {
    // Without a Security owner nothing can clear it: covered by the pure decision above (securityOwner: false).
    expect(decideWeakening({ securityOwner: false, ownAnswer: "approve", documents: [{ file: OTHER, hard: [], said: [], flagged: ["allowed"] }] }).remaining).toHaveLength(1);
  });
});

describe("the files that decide whether a person is asked are protected", () => {
  it.each([POLICY, HOSTS, ...GATE_CODE_FILES])("%s", (path) => {
    expect(diffHardStopPaths([path])).toEqual([path]);
  });

  it("lists every file that decides to skip asking", () => {
    for (const path of ["weakening-clearance", "verdict-schema", "policy-diff", "owner-run", "owner-review", "plan-owners"]) {
      expect(GATE_CODE_FILES).toContain(`lib/playbooks/${path}.ts`);
    }
    for (const path of ["lib/autonomy/finished-work.ts", "lib/autonomy/skipped-questions.ts", "lib/autonomy/policy.ts", "lib/autonomy/dispatcher.ts", "lib/workflows/steps/delivery.ts", "lib/integration.ts"]) {
      expect(GATE_CODE_FILES).toContain(path);
    }
    // The app's own records (decision 0060): a change to what refuses agents' edits of them asks a person.
    for (const name of ["app-written", "format", "entry", "write", "indexes", "plan-status", "loosenings"]) {
      expect(GATE_CODE_FILES).toContain(`lib/records/${name}.ts`);
    }
  });

  it.each(["lib/project-user-runtime.ts", "lib/claude/oauth-token-store.ts", "lib/claude/auth-terminal-store.ts", "lib/workflows/delivery.ts", "lib/autonomy/turns.ts", "lib/git-runtime.ts", "lib/git-network.ts", "lib/claude/isolation-smoke.ts", "lib/playbooks/schema-smoke.ts", "scripts/smoke-reviewer-schemas.mjs", "scripts/smoke-guards.mjs", "scripts/smoke-in-container.sh", "scripts/smoke-container-entry.sh", "scripts/check-agent-host-network.sh"])("lists %s: what a call runs with, which finished reviews count, and what checks the isolation", (path) => {
    expect(diffHardStopPaths([path])).toEqual([path]);
    expect(changesGateCode([path])).toBe(true);
  });

  it.each([
    ["cuts a reviewer's call off and chooses its login", ["one-shot", "one-shot-isolation", "one-shot-login", "project-instructions"].map((name) => `lib/claude/${name}.ts`)],
    ["holds work back or limits what owners file", ["lib/dispatch/pause.ts", "lib/playbooks/filing-cap.ts", "lib/autonomy/slice-order.ts"]],
    ["clears waiting questions on an answer", ["lib/autonomy/continuations.ts", "lib/session-lifecycle.ts"]]
  ])("lists every file that %s", (_what, files) => {
    expect(diffHardStopPaths(files)).toEqual(files);
    for (const file of files) expect(existsSync(file)).toBe(true);
  });
});

describe("the plan gate", () => {
  const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "r", alreadyRunning: false }));
  const plan = async () => ({ ok: true, text: JSON.stringify({ summary: "Do it", steps: ["Update the document."], newRepositories: [], filesToModify: 1, changedPaths: [], testSuites: 1, assumptions: [] }) }) as never;
  let counter = 0;
  const docTask = (file: string, content: string) => {
    counter += 1;
    const security = listPlaybooks({ projectIds: [PROJECT] }).find((entry) => entry.templateKey === "security-owner")!;
    return createDocumentationTask({ projectId: PROJECT, ownerPlaybookId: security.id, runId: `w-${counter}`, title: `Doc ${counter}`, proposedChange: "Update the document.", docChange: { files: [{ path: file, unifiedDiff: content }], reason: "stale" } })!;
  };
  const planned = async (file: string, diff: string, security: Verdict, seen: ClaudeOneShotInput[] = []) => {
    const task = docTask(file, diff);
    const result = await launchBatch(PROJECT, [task], { planRunner: plan, owner: { oneShot: verdicts(security, seen), repoRoot: "/nonexistent" }, startAgent: startAgent as never });
    const asked = listAttentionItems({ status: "open" }).find((item) => item.decision?.action.type === "approve_plan");
    return { result, asked };
  };
  // A new file, so the planned change can be compared without a checkout.
  const fresh = (file: string, line: string) => `new file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1 @@\n+${line}\n`;

  beforeEach(() => {
    // A checkout of this test's own for the planned change to be compared with (empty: the documents are new).
    vi.stubEnv("RF_SOURCE_CODE_ROOT", makePassableTempDir("weakening-plan-"));
    mkdirSync(join(getSystemSettings().sourceCodeRoot, PROJECT, "repo"), { recursive: true });
    owners();
    setPolicy("balanced");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("shows Security the planned lines, and records a cleared flag", async () => {
    const seen: ClaudeOneShotInput[] = [];
    const { asked } = await planned(OTHER, fresh(OTHER, "Admins are allowed to retry."), approveWith(fine(OTHER)), seen);
    expect(seen.at(-1)!.prompt).toContain("Admins are allowed to retry.");
    expect(seen.at(-1)!.prompt).toContain("weakeningVerdicts");
    expect(asked).toBeUndefined();
    expect(clearedEvents()).toHaveLength(1);
    expect(clearedNote()!.detail).toContain("Plan");
  });

  it.each([
    ["gives no verdict", { decision: "approve", summary: "Fine.", unnamedLoosenings: [] }],
    ["says it weakens", approveWith([{ file: OTHER, verdict: "weakens", reason: "It grants." }])],
    ["escalates", { decision: "escalate", summary: "A person.", recommendation: "Look.", weakeningVerdicts: fine(OTHER) }]
  ])("asks when Security %s", async (_name, security) => {
    const { asked } = await planned(OTHER, fresh(OTHER, "Admins are allowed to retry."), security);
    expect(asked).toBeDefined();
    expect(clearedEvents()).toEqual([]);
  });

  it.each([
    [
      "lists more flagged lines than the review shows",
      Array.from({ length: 120 }, (_, at) => `Admins are allowed to retry number ${at} ${"and more ".repeat(8)}`),
      "Security was not shown all it had to judge"
    ],
    ["has a flagged line redacted as a possible secret", ["Admins are allowed to retry.", "password=hunter2hunter2 is allowed to let anyone in."], "was not shown in full to the reviewer"]
  ])("asks about a planned change that %s, though Security clears every file", async (_name, lines, why) => {
    const diff = `new file mode 100644\n--- /dev/null\n+++ b/${OTHER}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}\n`;
    const seen: ClaudeOneShotInput[] = [];
    const { asked } = await planned(OTHER, diff, approveWith(fine(OTHER)), seen);
    expect(seen.length).toBeGreaterThan(0);
    expect(asked?.detail).toContain(why);
    expect(clearedEvents()).toEqual([]);
  });

  it("asks about a planned change that cannot be compared, whatever Security says", async () => {
    const { asked } = await planned(OTHER, "+Admins are allowed to retry.", approveWith(fine(OTHER)));
    expect(asked?.detail).toContain("cannot compare");
  });
});
