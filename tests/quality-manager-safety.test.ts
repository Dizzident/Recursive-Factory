/**
 * What the Quality Manager's review must never do: send work back on a finding without evidence, turn a change request
 * into an approval, or stand in for a person or another owner. Claude is faked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { launchBatch } from "@/lib/autonomy/dispatcher";
import { evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import { questionNeedsPerson } from "@/lib/autonomy/who-accepted";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { createImprovementTaskFromPlaybook, deletePlaybook, getSessionById, installOwnerTemplatesForProject, listAttentionItems, listPlaybooks } from "@/lib/mock-db";
import { everyReason } from "@/lib/playbooks/owner-review";
import { parseQualityVerdict } from "@/lib/playbooks/owner-run";
import type { ChangeSet } from "@/lib/playbooks/owner-review";
import type { ReviewPoint } from "@/lib/types";
import { JUDGED, clearBusyProject, clearQueuedTasks, executingSession, fakeRunner, setPolicy, shownDiffs } from "./autonomy-helpers";
import { makeFactoryProject } from "./playbooks-helpers";
import { approve, changes, ownerVerdicts } from "./workflows-helpers";
import type { Verdict } from "./workflows-helpers";

const FACTORY = "p-recursive-factory";
const EVIDENCE = { file: "lib/format.ts", line: 12, input: "an empty string", problem: "It throws.", fix: "Return early." };

const verdict = (decision: string, findings?: unknown, extra: Record<string, unknown> = {}) =>
  parseQualityVerdict(JSON.stringify({ decision, summary: "Reviewed.", findings, ...extra }));

describe("what it lists as made weaker", () => {
  const question = { kind: "ordinary", loosenings: [{ what: "The limit is gone.", harmless: false, reason: "" }], hardStops: [] };
  it.each<[string, unknown, string, boolean]>([
    ["approve", undefined, "approve", true],
    ["request_changes", [EVIDENCE], "request_changes", true],
    ["request_changes", [], "escalate", false]
  ])("is read beside %s", (decision, findings, becomes, ordinary) => {
    expect(verdict(decision, findings, { question })!.verdict).toMatchObject({ decision: becomes, question: { ordinary, loosening: "some" } });
    expect(verdict(decision, findings)!.verdict).not.toHaveProperty("question");
  });
});

describe("evidence", () => {
  it.each([[102, 12], [101, 100]])("says how many of %s findings the app did not read", (count, readable) => {
    const findings = Array.from({ length: count }, (_, at) => (at < readable ? { ...EVIDENCE, line: at + 1 } : at < 100 ? null : EVIDENCE));
    const result = verdict("request_changes", findings)!.verdict as { reasons: string[]; moreReasons?: string[] };
    const all = everyReason(result);
    expect(all).toHaveLength(readable + 1);
    expect(all.at(-1)).toContain(`${count - 100} more findings were not read`);
  });

  it.each([
    ["no findings field", undefined],
    ["an empty list", []],
    ["not a list", "lib/format.ts:12"],
    ["a sentence instead of a finding", ["lib/format.ts:12 throws"]],
    ["a null entry", [null]],
    ...(
      [
        ["no file", { file: undefined }],
        ["a blank file", { file: "   " }],
        ["an absolute path", { file: "/etc/passwd" }],
        ["a drive letter", { file: "C:/x.ts" }],
        ["an address", { file: "https://example.com/x" }],
        ["a sentence for a file", { file: "not a repository file" }],
        ["a home path", { file: "~/.ssh/id" }],
        ["a path that climbs out", { file: "lib/../../x.ts" }],
        ["a path with a newline", { file: "lib/a.ts\nlib/b.ts" }],
        ["an invisible file name", { file: "\u200b\u200b" }],
        ["no line", { line: undefined }],
        ["line 0", { line: 0 }],
        ["a negative line", { line: -3 }],
        ["a fraction", { line: 1.5 }],
        ["a line as text", { line: "12" }],
        ["no input", { input: undefined }],
        ["a blank input", { input: " \n\t " }],
        ["a zero-width input", { input: "\u200b\u2060\ufeff" }],
        ["an input that is not text", { input: 5 }],
        ["no problem", { problem: "" }],
        ["an invisible problem", { problem: "\u00ad\u180e" }],
        ["no fix", { fix: undefined }]
      ] as const
    ).map(([name, patch]) => [name, [{ ...EVIDENCE, ...patch }]] as [string, unknown])
  ])("request_changes with %s asks a person and never approves", (_name, findings) => {
    // The model's own reason lines are not evidence either.
    const result = verdict("request_changes", findings, { reasons: ["Rewrite everything"] });
    expect(result?.verdict.decision).toBe("escalate");
    expect(JSON.stringify(result)).not.toContain("Rewrite everything");
  });

  it("sends back only the findings with evidence and counts the rest", () => {
    const result = verdict("request_changes", [{ ...EVIDENCE, line: 0, problem: "UNPROVEN claim." }, EVIDENCE], { reasons: ["UNPROVEN claim."] });
    expect(result).toMatchObject({ dropped: 1, verdict: { decision: "request_changes" } });
    const reasons = result!.verdict.decision === "request_changes" ? result!.verdict.reasons : [];
    expect(reasons).toEqual(["lib/format.ts:12 (input: an empty string) It throws. Fix: Return early."]);
    expect(JSON.stringify(result)).not.toContain("UNPROVEN");
  });

  it("never reads a finding on a hard stop from the Quality Manager", () => {
    const result = verdict("approve", [], { hardStops: [{ category: "credentials", finding: "mentions_only", reason: "Only named." }] });
    expect(result?.verdict).not.toHaveProperty("hardStops");
  });

  it("refuses an answer that is not a verdict", () => {
    expect(parseQualityVerdict("approve")).toBeUndefined();
    expect(verdict("merge", [EVIDENCE])).toBeUndefined();
  });
});

const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "r", alreadyRunning: false }));

const deps = (oneShot: (input: ClaudeOneShotInput) => Promise<unknown>, files: string[], unreadable = false) => ({
  runner: fakeRunner(unreadable ? { throwOn: "git diff --name-only" } : {}).runner,
  hasScript: () => true,
  startAgent: startAgent as never,
  owner: { change: async (): Promise<ChangeSet> => ({ files, diffs: shownDiffs(files), judged: JUDGED }), oneShot: oneShot as never, repoRoot: "/nonexistent" }
});

const owners = () => listPlaybooks({ projectIds: [FACTORY] });
const keepOnly = (...templateKeys: string[]) => {
  for (const playbook of owners()) if (!templateKeys.includes(playbook.templateKey ?? "")) deletePlaybook(playbook.id);
};
const good: Verdict = approve();
const all = { architect: approve, security: approve, ux: approve, quality: approve };

async function finish(files: string[], verdicts: Parameters<typeof ownerVerdicts>[0] = all, unreadable = false) {
  const session = executingSession({ projectId: FACTORY });
  const seen: ClaudeOneShotInput[] = [];
  const result = await evaluateFinishedSession(session.id, deps(ownerVerdicts(verdicts, seen), files, unreadable));
  return { session, result, seen };
}

const asked = () => listAttentionItems({ status: "open" }).filter((item) => item.kind === "decision");

describe("finished work", () => {
  beforeEach(() => {
    makeFactoryProject();
    installOwnerTemplatesForProject(FACTORY, { enableSchedules: false });
    clearBusyProject(FACTORY);
    clearQueuedTasks();
    startAgent.mockClear();
  });

  it("asks a person, and neither accepts nor sends back, when every finding lacks evidence", async () => {
    keepOnly("quality-manager-owner");
    const { session, result } = await finish(["lib/format.ts"], { quality: () => changes("It looks fragile") });
    expect(result).toMatchObject({ action: "asked" });
    expect(startAgent).not.toHaveBeenCalled();
    expect(getSessionById(session.id)?.status).not.toBe("completed");
  });

  it.each<[string, unknown[]]>([
    ["no finding", []],
    ["a finding without a fix", [{ ...EVIDENCE, fix: undefined }]]
  ])("needs a person for a request for changes with %s, also when it calls that an ordinary question", async (_name, findings) => {
    keepOnly("quality-manager-owner");
    const question = { kind: "ordinary", loosenings: [], hardStops: [] };
    const waitingFor = async (verdict: object) => {
      const { session, result } = await finish(["lib/format.ts"], { quality: () => verdict as Verdict });
      expect(result).toMatchObject({ action: "asked" });
      const item = asked().find((entry) => (entry.decision!.action as { sessionId?: string }).sessionId === session.id)!;
      return { needsPerson: questionNeedsPerson(item.decision), points: (item.decision!.action as { points: ReviewPoint[] }).points.map(({ kind, calledOrdinary }) => ({ kind, calledOrdinary })) };
    };
    expect(await waitingFor({ decision: "request_changes", summary: "It looks fragile.", findings, question })).toEqual({ needsPerson: true, points: [{ kind: "escalate", calledOrdinary: undefined }] });
    // The same answer as a question of its own is the operator's to answer.
    expect(await waitingFor({ decision: "escalate", summary: "Either name works.", recommendation: "Keep it.", question })).toEqual({ needsPerson: false, points: [{ kind: "escalate", calledOrdinary: true }] });
  });

  it.each([
    ["no owner at all", []],
    ["only the Quality Manager", ["quality-manager-owner"]]
  ])("asks when the changed files cannot be read and there is %s", async (_name, kept) => {
    keepOnly(...kept);
    const { session, result } = await finish(["lib/format.ts"], { quality: () => good }, true);
    expect(result).toMatchObject({ action: "asked" });
    expect(getSessionById(session.id)?.status).not.toBe("completed");
    expect(asked()[0].detail).toContain("could not read which files");
  });

  it("asks no more often than before when another owner also reviewed unreadable files", async () => {
    keepOnly("quality-manager-owner", "architect-owner");
    const { result } = await finish(["lib/mock-db.ts"], all, true);
    expect(result).toMatchObject({ action: "accepted" });
  });

  // Its approval stands for no person: the protected file holds the merge for the person's own yes in the day's one
  // question (decision 0066; "a protected file that takes effect when combined, which only the Quality Manager looks at",
  // tests/gate-conformance/merge.scenarios.ts), and no owner settles it (tests/must-ask-settle.test.ts).
  it("leaves a protected file to the person's yes in the day's question, whatever the Quality Manager says", async () => {
    keepOnly("quality-manager-owner");
    const { result } = await finish(["screens/Dashboard.tsx"]);
    expect(result).toMatchObject({ action: "accepted" });
    expect(listAttentionItems({ status: "open" }).filter((item) => item.kind === "decision")).toEqual([]);
  });

  it("never counts its approval as Security's", async () => {
    const { session, result } = await finish(["lib/auth.ts"], { ...all, security: undefined });
    expect(result).toMatchObject({ action: "asked" });
    expect(getSessionById(session.id)?.status).not.toBe("completed");
  });

  it("does not count a Quality review that could not run as an approval", async () => {
    keepOnly("quality-manager-owner");
    const { session, result } = await finish(["lib/format.ts"], {});
    expect(result).toMatchObject({ action: "asked" });
    expect(getSessionById(session.id)?.status).not.toBe("completed");
  });
});

describe("plans", () => {
  const plan = (step: string, changedPaths: string[]) => async () =>
    ({ ok: true, text: JSON.stringify({ summary: "Do it", steps: [step], newRepositories: [], filesToModify: 2, changedPaths, testSuites: 1, assumptions: [] }) }) as never;

  beforeEach(() => {
    makeFactoryProject();
    installOwnerTemplatesForProject(FACTORY, { enableSchedules: false });
    keepOnly("quality-manager-owner");
    clearBusyProject(FACTORY);
    clearQueuedTasks();
    setPolicy("balanced", {}, FACTORY);
    startAgent.mockClear();
  });

  it.each([
    ["a risky plan for its own documents", "Change how the sign in form is tested", ["docs/quality/user-journeys.md", "lib/auth.ts"]],
    ["a plan with a hard stop", "Delete the project data listed in docs/quality/user-journeys.md", ["docs/quality/user-journeys.md"]]
  ])("asks about %s: the Quality Manager never approves or clears it", async (_name, step, paths) => {
    const seen: ClaudeOneShotInput[] = [];
    const task = createImprovementTaskFromPlaybook({ projectId: FACTORY, runId: "r-1", title: "Tidy", detail: "d", recommendation: "Tidy" })!;
    const result = await launchBatch(FACTORY, [task], { planRunner: plan(step, paths), startAgent: startAgent as never, owner: { oneShot: ownerVerdicts(all, seen) as never, repoRoot: "/nonexistent" } });
    expect(result).toMatchObject({ plan: "asked" });
    expect(startAgent).not.toHaveBeenCalled();
    expect(seen.filter((input) => input.prompt.includes("Plan to review"))).toEqual([]);
  });
});
