import { describe, expect, it } from "vitest";

import { getDb } from "@/lib/db/connection";
import {
  CURRENT_DATA_SCHEMA_VERSION,
  createAttentionItem,
  createFeedbackRecord,
  createPlaybook,
  createPlaybookRun,
  getImprovementTask,
  getPlaybook,
  getPlaybookRun,
  listImprovementTasks,
  listPlaybookProposals,
  listPlaybookVersions,
  markReferenceExample,
  resolveAttentionItem,
  runDataUpgrades,
  seedPlaybookTemplates,
  updatePlaybook,
  updatePlaybookRun
} from "@/lib/mock-db";
import { collectPlaybookReview } from "@/lib/playbooks/collectors/playbook-review";
import { applyPlaybookReport } from "@/lib/playbooks/output";
import { applyReviewerGrades, setHumanGrade, validateGradeInput } from "@/lib/playbooks/grading";
import {
  approveProposal,
  checkProposalOutcome,
  compareProposalOutcome,
  createProposalsFromReport,
  gradeProposal,
  parseProposalChange,
  proposalPriority,
  rejectProposal
} from "@/lib/playbooks/proposals";
import { onPlaybookRunFeedback, onPlaybookRunFinished, queueReviewFor, REVIEW_TRIGGER_DEBOUNCE_MS } from "@/lib/playbooks/review-trigger";
import { parsePlaybookReport, reportSchemaFor } from "@/lib/playbooks/schema";
import { computeRunSignals } from "@/lib/playbooks/signals";
import { restorePlaybookVersion } from "@/lib/playbooks/versions";
import { diffLines } from "@/lib/playbooks/snapshot";
import { PLAYBOOK_TEMPLATES } from "@/lib/playbooks/templates";
import type { PlaybookReport, PlaybookRun } from "@/lib/types";
import { makeFactoryProject, makePlaybook, playbookInput } from "./playbooks-helpers";

const GOOD_SCORES = { groundedness: 4, actionability: 4, signalToNoise: 3, completeness: 4, costEfficiency: 5 };

function finishedRun(playbookId: string, patch: Partial<PlaybookRun> = {}): PlaybookRun {
  const run = createPlaybookRun({ playbookId, trigger: "manual" })!;
  return updatePlaybookRun(run.id, { status: "completed", startedAt: "2026-12-01T00:00:00.000Z", finishedAt: "2026-12-01T00:01:00.000Z", costUsd: 0.1, ...patch })!;
}

function editInput(playbookId: string, overrides: Record<string, unknown>) {
  const { id: _i, createdAt: _c, updatedAt: _u, templateKey: _t, projectId: _p, ...editable } = getPlaybook(playbookId)!;
  return { ...editable, ...overrides } as Parameters<typeof updatePlaybook>[1];
}

describe("playbook versions", () => {
  it("creates version 1 with the playbook and a new version for every config change, not for metadata", () => {
    const playbook = makePlaybook();
    expect(listPlaybookVersions(playbook.id).map((v) => [v.number, v.author])).toEqual([[1, "system"]]);

    updatePlaybook(playbook.id, editInput(playbook.id, { name: "Renamed", description: "x" }));
    expect(listPlaybookVersions(playbook.id)).toHaveLength(1);

    updatePlaybook(playbook.id, editInput(playbook.id, { promptTemplate: "New {{input}}" }), { author: "u-admin", note: "tighten" });
    updatePlaybook(playbook.id, editInput(playbook.id, { budget: { maxBudgetUsd: 2, maxTurns: 5, timeoutMinutes: 5 }, model: "haiku" }), { author: "u-admin" });
    const versions = listPlaybookVersions(playbook.id);
    expect(versions.map((v) => v.number)).toEqual([3, 2, 1]);
    expect(versions[1]).toMatchObject({ note: "tighten", author: "u-admin" });
    expect(versions[0].note).toContain("budget");
    expect(versions[0].config).toMatchObject({ model: "haiku", promptTemplate: "New {{input}}", budget: { maxBudgetUsd: 2 } });
    expect(versions[2].config.promptTemplate).toContain("Project {{project_name}}");
  });

  it("stamps runs with the version they ran with", () => {
    const playbook = makePlaybook();
    updatePlaybook(playbook.id, editInput(playbook.id, { instructions: "Changed." }));
    expect(finishedRun(playbook.id).versionNumber).toBe(2);
  });

  it("restores an old version as a new version and refuses a no-op or unknown version", () => {
    const playbook = makePlaybook();
    updatePlaybook(playbook.id, editInput(playbook.id, { instructions: "Changed." }));
    expect(restorePlaybookVersion(playbook.id, 2, "u-admin")).toMatchObject({ ok: false });
    const restored = restorePlaybookVersion(playbook.id, 1, "u-admin");
    expect(restored).toMatchObject({ ok: true });
    expect(getPlaybook(playbook.id)?.instructions).toBe("Be brief.");
    const versions = listPlaybookVersions(playbook.id);
    expect(versions.map((v) => v.number)).toEqual([3, 2, 1]);
    expect(versions[0]).toMatchObject({ note: "Restored version 1.", author: "u-admin" });
    expect(restorePlaybookVersion(playbook.id, 99, "u-admin")).toBeUndefined();
  });

  it("diffs prompt text line by line", () => {
    expect(diffLines("a\nb\nc", "a\nx\nc")).toEqual([
      { kind: "same", text: "a" },
      { kind: "removed", text: "b" },
      { kind: "added", text: "x" },
      { kind: "same", text: "c" }
    ]);
  });
});

describe("data schema v6 migration", () => {
  it("seeds version 1 for existing playbooks and stamps their runs", () => {
    const playbook = makePlaybook();
    const run = finishedRun(playbook.id);
    // Simulate pre-v6 data
    getDb().prepare("DELETE FROM records WHERE type = 'playbook_version'").run();
    updatePlaybookRun(run.id, { versionNumber: undefined });
    getDb().prepare("UPDATE metadata SET value = '5' WHERE key = 'data_schema_version'").run();

    runDataUpgrades();
    expect(listPlaybookVersions(playbook.id)).toHaveLength(1);
    expect(listPlaybookVersions(playbook.id)[0]).toMatchObject({ number: 1, author: "system" });
    expect(getPlaybookRun(run.id)?.versionNumber).toBe(1);
    expect(getDb().prepare("SELECT value FROM metadata WHERE key = 'data_schema_version'").get()).toEqual({ value: CURRENT_DATA_SCHEMA_VERSION });
  });
});

describe("grading", () => {
  it("validates the rubric", () => {
    expect(validateGradeInput({ scores: GOOD_SCORES, overall: 4, justification: "  solid\nwork " })).toEqual({
      ok: true,
      value: { scores: GOOD_SCORES, overall: 4, justification: "solid work" }
    });
    const bad = validateGradeInput({ scores: { ...GOOD_SCORES, groundedness: 6, actionability: 2.5 }, overall: 0, justification: "" });
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.errors).toHaveLength(4);
    expect(validateGradeInput({ scores: { groundedness: 1 }, overall: 3, justification: "x" }).ok).toBe(false);
  });

  it("lets a human set and override a grade, and records who graded", () => {
    const playbook = makePlaybook();
    const run = finishedRun(playbook.id);
    const first = setHumanGrade(run.id, "u-admin", { scores: GOOD_SCORES, overall: 4, justification: "ok" });
    expect(first.ok && first.run.grade).toMatchObject({ gradedBy: "user:u-admin", overall: 4 });
    setHumanGrade(run.id, "u-power", { scores: GOOD_SCORES, overall: 2, justification: "worse" });
    expect(getPlaybookRun(run.id)?.grade).toMatchObject({ gradedBy: "user:u-power", overall: 2 });
    expect(setHumanGrade(run.id, "u-admin", { scores: GOOD_SCORES, overall: 9, justification: "x" }).ok).toBe(false);
    const running = createPlaybookRun({ playbookId: playbook.id, trigger: "manual" })!;
    expect(setHumanGrade(running.id, "u-admin", { scores: GOOD_SCORES, overall: 3, justification: "x" }).ok).toBe(false);
  });

  it("applies reviewer grades only to ungraded, finished runs of covered playbooks and never overwrites a human grade", () => {
    const reviewer = makePlaybook({ name: "Reviewer", collectors: ["playbook_review"] });
    const target = makePlaybook({ name: "Target" });
    const outsider = makePlaybook({ name: "Outsider" });
    const reviewerRun = finishedRun(reviewer.id);
    const a = finishedRun(target.id);
    const b = finishedRun(target.id);
    const c = finishedRun(outsider.id);
    setHumanGrade(b.id, "u-admin", { scores: GOOD_SCORES, overall: 5, justification: "human" });
    const grade = (runId: string) => ({ runId, scores: GOOD_SCORES, overall: 3, justification: "fine" });

    const result = applyReviewerGrades(reviewerRun, [grade(a.id), grade(b.id), grade(c.id), grade("nope"), { ...grade(a.id), overall: 9 }], new Set([target.id]));
    expect(result.applied).toBe(1);
    expect(result.skipped.map((s) => s.reason)).toEqual(["already graded", "not a run this review covers", "not a run this review covers", "already graded"]);
    expect(getPlaybookRun(a.id)?.grade).toMatchObject({ gradedBy: `reviewer:${reviewerRun.id}` });
    expect(getPlaybookRun(b.id)?.grade?.gradedBy).toBe("user:u-admin");
    expect(getPlaybookRun(c.id)?.grade).toBeUndefined();
  });
});

describe("objective signals", () => {
  it("computes outcome, cost share, turns, duration, findings, attention outcomes and duplicates", () => {
    const playbook = makePlaybook({ budget: { maxBudgetUsd: 0.5, maxTurns: 10, timeoutMinutes: 5 } });
    const earlier = finishedRun(playbook.id, { report: { summary: "s", health: "ok", findings: [{ severity: "info", title: "Disk is filling", detail: "", recommendation: "", kind: "info" }] } });
    const report: PlaybookReport = {
      summary: "s",
      health: "degraded",
      findings: [
        { severity: "warning", title: "Disk is filling", detail: "", recommendation: "", kind: "attention" },
        { severity: "warning", title: "Errors up", detail: "", recommendation: "", kind: "attention" },
        { severity: "warning", title: "errors  up", detail: "", recommendation: "", kind: "attention" }
      ]
    };
    const run = finishedRun(playbook.id, { report, costUsd: 0.25, turnsUsed: 5 });
    const a = createAttentionItem({ projectId: playbook.projectId, severity: "warning", title: "One", detail: "", sourceRunId: run.id, sourcePlaybookId: playbook.id }).item;
    const b = createAttentionItem({ projectId: playbook.projectId, severity: "warning", title: "Two", detail: "", sourceRunId: run.id, sourcePlaybookId: playbook.id }).item;
    createAttentionItem({ projectId: playbook.projectId, severity: "warning", title: "Three", detail: "", sourceRunId: run.id, sourcePlaybookId: playbook.id });
    resolveAttentionItem(a.id, "acknowledged", "u-admin");
    resolveAttentionItem(b.id, "dismissed", "u-admin");
    createFeedbackRecord({ userId: "u-admin", projectId: playbook.projectId, subjectType: "playbook_run", subjectId: run.id, rating: "bad", comment: "meh", pagePath: "/x" });

    const signals = computeRunSignals(getPlaybookRun(run.id)!, playbook, [earlier]);
    expect(signals).toMatchObject({
      outcome: "finished",
      costShareOfBudget: 0.5,
      turnsUsed: 5,
      turnShareOfMax: 0.5,
      durationSeconds: 60,
      findingsCount: 3,
      attentionFindings: 3,
      attentionAcknowledged: 1,
      attentionDismissed: 1,
      attentionOpen: 1,
      dismissedShare: 0.5,
      duplicateFindings: 2,
      feedbackBad: 1,
      feedbackGood: 0
    });
  });

  it("tells finished from stopped and failed", () => {
    const playbook = makePlaybook();
    const stopped = finishedRun(playbook.id, { status: "stopped_budget" });
    const failed = finishedRun(playbook.id, { status: "failed" });
    expect(computeRunSignals(stopped, playbook, [])).toMatchObject({ outcome: "stopped", stopReason: "budget" });
    expect(computeRunSignals(failed, playbook, [])).toMatchObject({ outcome: "failed", stopReason: "failure" });
  });
});

describe("proposals", () => {
  it("derives a priority from the four grades and validates them", () => {
    expect(proposalPriority({ impact: 5, evidence: 5, risk: 1, effort: 1 })).toBe(100);
    expect(proposalPriority({ impact: 1, evidence: 1, risk: 5, effort: 5 })).toBe(0);
    expect(proposalPriority({ impact: 4, evidence: 4, risk: 2, effort: 2 })).toBeGreaterThan(proposalPriority({ impact: 4, evidence: 4, risk: 4, effort: 4 }));
    expect(gradeProposal({ impact: 3, evidence: 6, risk: 1, effort: 1 }).ok).toBe(false);
  });

  it("parses typed changes from the model's string values", () => {
    expect(parseProposalChange("budget", '{"maxBudgetUsd":2,"maxTurns":5,"timeoutMinutes":9}')).toEqual({ field: "budget", value: { maxBudgetUsd: 2, maxTurns: 5, timeoutMinutes: 9 } });
    expect(parseProposalChange("schedule", "0 3 * * *")).toEqual({ field: "schedule", value: { kind: "cron", cron: "0 3 * * *" } });
    expect(parseProposalChange("schedule", "manual")).toEqual({ field: "schedule", value: { kind: "manual" } });
    expect(parseProposalChange("model", "default")).toEqual({ field: "model", value: null });
    expect(parseProposalChange("effort", "high")).toEqual({ field: "effort", value: "high" });
    expect(parseProposalChange("effort", "extreme")).toBeUndefined();
    expect(parseProposalChange("collectors", '["app_logs","costs"]')).toEqual({ field: "collectors", value: ["app_logs", "costs"] });
    expect(parseProposalChange("nonsense", "x")).toBeUndefined();
    expect(parseProposalChange("promptTemplate", "  ")).toBeUndefined();
  });

  function setup() {
    const reviewer = makePlaybook({ name: "Reviewer", collectors: ["playbook_review"] });
    const target = makePlaybook({ name: "Target" });
    const run = finishedRun(reviewer.id);
    const allowed = new Set([reviewer.id, target.id]);
    const proposal = (overrides: Record<string, unknown> = {}) => ({
      playbookId: target.id,
      change: { field: "instructions" as const, value: "Be even briefer." },
      rationale: "Run pr-1 was noisy.",
      impact: 4,
      evidence: 4,
      risk: 1,
      effort: 1,
      ...overrides
    });
    return { reviewer, target, run, allowed, proposal };
  }

  it("creates at most 3 proposals per run, one per playbook, as playbook_update tasks", () => {
    const { reviewer, target, run, allowed, proposal } = setup();
    const extra = [makePlaybook({ name: "B" }), makePlaybook({ name: "C" }), makePlaybook({ name: "D" })];
    const all = new Set([...allowed, ...extra.map((p) => p.id)]);
    const intake = createProposalsFromReport(
      run,
      [proposal(), proposal({ change: { field: "model", value: "haiku" } }), ...extra.map((p) => proposal({ playbookId: p.id })), proposal({ playbookId: reviewer.id })],
      all
    );
    expect(intake.created).toHaveLength(3);
    expect(intake.skipped.map((s) => s.reason)).toEqual(expect.arrayContaining(["one proposal per playbook per run", "more than three proposals in one run"]));
    const task = getImprovementTask(intake.created[0].taskId)!;
    expect(task).toMatchObject({ type: "playbook_update", proposalId: intake.created[0].id, status: "queued", sourceSessionId: `playbook-run:${run.id}` });
    expect(listImprovementTasks().filter((t) => t.type === "playbook_update")).toHaveLength(3);
    // sorted by priority, then age
    expect(listPlaybookProposals({ playbookId: target.id })[0].grade.priority).toBe(proposalPriority({ impact: 4, evidence: 4, risk: 1, effort: 1 }));
  });

  it("never proposes for a playbook with a pending proposal, an invalid change, a no-op or a rejected repeat", () => {
    const { target, run, allowed, proposal } = setup();
    expect(createProposalsFromReport(run, [proposal({ change: { field: "budget", value: { maxBudgetUsd: 999, maxTurns: 5, timeoutMinutes: 5 } } })], allowed).skipped[0].reason).toMatch(/budget/i);
    expect(createProposalsFromReport(run, [proposal({ change: { field: "instructions", value: "Be brief." } })], allowed).skipped[0].reason).toBe("the change does not alter the playbook");
    expect(createProposalsFromReport(run, [proposal({ impact: 9 })], allowed).skipped[0].reason).toMatch(/impact/);
    expect(createProposalsFromReport(run, [proposal({ playbookId: "pb-unknown" })], allowed).skipped[0].reason).toBe("not a playbook this review covers");

    const first = createProposalsFromReport(run, [proposal()], allowed).created[0];
    expect(createProposalsFromReport(run, [proposal({ change: { field: "model", value: "haiku" } })], allowed).skipped[0].reason).toBe("a proposal for this playbook is still pending");
    expect(rejectProposal(first.id, "u-admin", "").ok).toBe(false);
    expect(rejectProposal(first.id, "u-admin", "Too terse for our readers.")).toMatchObject({ ok: true });
    expect(getImprovementTask(first.taskId)?.status).toBe("rejected");
    expect(createProposalsFromReport(run, [proposal()], allowed).skipped[0].reason).toBe("the same change was rejected before");
    expect(createProposalsFromReport(run, [proposal({ change: { field: "model", value: "haiku" } })], allowed).created).toHaveLength(1);
    expect(getPlaybook(target.id)?.instructions).toBe("Be brief.");
  });

  it("applies an approved proposal as a new version authored by the proposal and marks the task deployed", () => {
    const { target, run, allowed, proposal } = setup();
    const created = createProposalsFromReport(run, [proposal()], allowed).created[0];
    expect(getPlaybook(target.id)?.instructions).toBe("Be brief.");
    const result = approveProposal(created.id, "u-admin");
    expect(result).toMatchObject({ ok: true, proposal: { status: "approved", appliedVersion: 2, decidedByUserId: "u-admin" } });
    expect(getPlaybook(target.id)?.instructions).toBe("Be even briefer.");
    expect(listPlaybookVersions(target.id)[0]).toMatchObject({ number: 2, author: `proposal:${created.id}` });
    expect(getImprovementTask(created.taskId)?.status).toBe("deployed");
    expect(approveProposal(created.id, "u-admin")).toMatchObject({ ok: false });
    expect(rejectProposal(created.id, "u-admin", "late")).toMatchObject({ ok: false });
  });

  it("compares runs before and after an applied proposal and recommends a restore when worse", () => {
    const { target, run, allowed, proposal } = setup();
    const grade = (runId: string, overall: number) => setHumanGrade(runId, "u-admin", { scores: GOOD_SCORES, overall, justification: "g" });
    for (const overall of [4, 4, 5]) grade(finishedRun(target.id).id, overall);
    const created = createProposalsFromReport(run, [proposal()], allowed).created[0];
    const approved = approveProposal(created.id, "u-admin");
    const signalsOf = (r: PlaybookRun) => computeRunSignals(r, getPlaybook(target.id)!, []);

    expect(compareProposalOutcome(approved.ok ? approved.proposal : created, signalsOf)?.verdict).toBe("pending");

    const bad1 = finishedRun(target.id, { status: "failed" });
    const bad2 = finishedRun(target.id);
    grade(bad2.id, 2);
    void bad1;
    const worse = compareProposalOutcome(getPlaybookProposalOrThrow(created.id), signalsOf)!;
    expect(worse).toMatchObject({ verdict: "worse", appliedVersion: 2, recommendRestoreVersion: 1 });
    expect(worse.before.avgOverall).toBeCloseTo(4.33, 1);
    expect(worse.after.avgOverall).toBe(2);
    expect(worse.reasons.join(" ")).toMatch(/grade/);
  });

  it("stores the outcome once, rewrites it only on change and keeps a final verdict", () => {
    const { target, run, allowed, proposal } = setup();
    const grade = (runId: string, overall: number) => setHumanGrade(runId, "u-admin", { scores: GOOD_SCORES, overall, justification: "g" });
    for (const overall of [4, 4]) grade(finishedRun(target.id).id, overall);
    const created = createProposalsFromReport(run, [proposal()], allowed).created[0];
    expect(checkProposalOutcome(created, () => ({}))).toBeUndefined();
    approveProposal(created.id, "u-admin");
    const signalsOf = (r: PlaybookRun) => computeRunSignals(r, getPlaybook(target.id)!, []);
    const check = (at: string) => checkProposalOutcome(getPlaybookProposalOrThrow(created.id), signalsOf, new Date(at));
    const stored = () => getPlaybookProposalOrThrow(created.id).outcomeCheck;

    expect(check("2026-01-01T00:00:00.000Z")?.verdict).toBe("pending");
    expect(stored()).toMatchObject({ verdict: "pending", checkedAt: "2026-01-01T00:00:00.000Z" });
    const updatedAt = getPlaybookProposalOrThrow(created.id).updatedAt;
    check("2026-01-02T00:00:00.000Z");
    expect(stored()?.checkedAt).toBe("2026-01-01T00:00:00.000Z");
    expect(getPlaybookProposalOrThrow(created.id).updatedAt).toBe(updatedAt);

    const after = [finishedRun(target.id), finishedRun(target.id)];
    for (const entry of after) grade(entry.id, 2);
    expect(check("2026-01-03T00:00:00.000Z")?.verdict).toBe("worse");
    expect(stored()).toMatchObject({ verdict: "worse", checkedAt: "2026-01-03T00:00:00.000Z", recommendRestoreVersion: 1 });

    // Too few runs to judge again: the stored final verdict stands.
    for (const entry of after) updatePlaybookRun(entry.id, { status: "running" });
    expect(compareProposalOutcome(getPlaybookProposalOrThrow(created.id), signalsOf)?.verdict).toBe("pending");
    expect(check("2026-01-04T00:00:00.000Z")?.verdict).toBe("worse");
    expect(stored()).toMatchObject({ verdict: "worse", checkedAt: "2026-01-03T00:00:00.000Z" });
  });

  it("reports helped and no change", () => {
    const { target, run, allowed, proposal } = setup();
    const grade = (runId: string, overall: number) => setHumanGrade(runId, "u-admin", { scores: GOOD_SCORES, overall, justification: "g" });
    for (const overall of [2, 2]) grade(finishedRun(target.id).id, overall);
    const created = createProposalsFromReport(run, [proposal()], allowed).created[0];
    approveProposal(created.id, "u-admin");
    for (const overall of [4, 5]) grade(finishedRun(target.id).id, overall);
    const signalsOf = (r: PlaybookRun) => computeRunSignals(r, getPlaybook(target.id)!, []);
    expect(compareProposalOutcome(getPlaybookProposalOrThrow(created.id), signalsOf)?.verdict).toBe("helped");

    const second = setup();
    for (const overall of [3, 3]) grade(finishedRun(second.target.id).id, overall);
    const created2 = createProposalsFromReport(second.run, [second.proposal()], second.allowed).created[0];
    approveProposal(created2.id, "u-admin");
    for (const overall of [3, 3]) grade(finishedRun(second.target.id).id, overall);
    expect(compareProposalOutcome(getPlaybookProposalOrThrow(created2.id), (r) => computeRunSignals(r, getPlaybook(second.target.id)!, []))?.verdict).toBe("no_change");
  });
});

function getPlaybookProposalOrThrow(id: string) {
  const found = listPlaybookProposals().find((p) => p.id === id);
  if (!found) throw new Error("missing proposal");
  return found;
}

describe("reviewer output handling", () => {
  it("applies grades and proposals from a reviewer's report only when it has the review collector", () => {
    const reviewer = makePlaybook({ name: "Reviewer", collectors: ["playbook_review"] });
    const plain = makePlaybook({ name: "Plain" });
    const target = makePlaybook({ name: "Target" });
    const targetRun = finishedRun(target.id);
    const report: PlaybookReport = {
      summary: "s",
      health: "ok",
      findings: [],
      grades: [{ runId: targetRun.id, scores: GOOD_SCORES, overall: 4, justification: "good" }],
      proposals: [{ playbookId: target.id, change: { field: "instructions", value: "New." }, rationale: "r", impact: 3, evidence: 3, risk: 2, effort: 2 }]
    };
    const reviewerRun = finishedRun(reviewer.id);
    expect(applyPlaybookReport(reviewer, reviewerRun, report)).toMatchObject({ gradesApplied: 1, proposalsCreated: 1 });
    expect(getPlaybookRun(targetRun.id)?.grade?.gradedBy).toBe(`reviewer:${reviewerRun.id}`);

    const other = finishedRun(plain.id);
    const second = finishedRun(target.id);
    const ignored = applyPlaybookReport(plain, other, { ...report, grades: [{ ...report.grades![0], runId: second.id }] });
    expect(ignored.gradesApplied).toBeUndefined();
    expect(getPlaybookRun(second.id)?.grade).toBeUndefined();
  });

  it("parses grades and proposals from the report and adds them to the schema only for reviewers", () => {
    const parsed = parsePlaybookReport(
      JSON.stringify({
        summary: "s",
        health: "ok",
        findings: [],
        grades: [{ runId: "pr-1", ...GOOD_SCORES, overall: 4, justification: "j" }],
        proposals: [{ playbookId: "pb-1", field: "model", value: "haiku", rationale: "r", impact: 3, evidence: 3, risk: 2, effort: 2 }]
      })
    );
    expect(parsed?.grades?.[0]).toMatchObject({ runId: "pr-1", overall: 4, scores: GOOD_SCORES });
    expect(parsed?.proposals?.[0].change).toEqual({ field: "model", value: "haiku" });
    expect(reportSchemaFor({ collectors: ["app_logs"] }).properties).not.toHaveProperty("grades");
    expect(reportSchemaFor({ collectors: ["playbook_review"] }).properties).toHaveProperty("proposals");
    expect(reportSchemaFor({ collectors: ["feedback"] }).properties).toHaveProperty("triage");
  });
});

describe("review collector", () => {
  it("covers the selected targets with signals, grades, feedback, examples, proposals and outcomes — redacted and capped", () => {
    const reviewer = makePlaybook({ name: "Reviewer", category: "meta", collectors: ["playbook_review"], reviewTargets: { mode: "category", category: "monitoring" } });
    const monitor = makePlaybook({ name: "Monitor", instructions: "Use token sk-ant-abcdefghijklmnopqrstuvwxyz0123 never." });
    const devops = makePlaybook({ name: "Devops", category: "devops" });
    const run = finishedRun(monitor.id, {
      report: { summary: "Found things. password=hunter2", health: "degraded", findings: [{ severity: "warning", title: "Errors", detail: "d", recommendation: "r", kind: "attention" }] }
    });
    finishedRun(devops.id);
    createFeedbackRecord({ userId: "u-admin", projectId: monitor.projectId, subjectType: "playbook_run", subjectId: run.id, rating: "bad", comment: "too noisy", pagePath: "/p" });
    markReferenceExample({ runId: run.id, kind: "good", note: "crisp", userId: "u-admin" });

    const reviewerFor = (r: typeof reviewer) => ({ project: { id: r.projectId } as never, playbook: r, now: new Date() });
    const text = collectPlaybookReview(reviewerFor(reviewer));
    expect(text).toContain("Monitor");
    expect(text).not.toContain("Devops");
    expect(text).toContain("UNGRADED");
    expect(text).toContain("feedback");
    expect(text).toContain("too noisy");
    expect(text).toContain("reference example (good)");
    expect(text).not.toContain("sk-ant-abcdefghijklmnopqrstuvwxyz0123");
    expect(text).not.toContain("hunter2");

    // pending proposals hide the full text and forbid new ones
    const intake = createProposalsFromReport(finishedRun(reviewer.id), [{ playbookId: monitor.id, change: { field: "model", value: "haiku" }, rationale: "r", impact: 3, evidence: 3, risk: 1, effort: 1 }], new Set([monitor.id]));
    expect(intake.created).toHaveLength(1);
    expect(collectPlaybookReview(reviewerFor(reviewer))).toContain("PENDING proposal");
  });

  it("lists every playbook for mode all (itself and the orchestrator included) and ids for mode ids", () => {
    const reviewer = makePlaybook({ name: "Reviewer", collectors: ["playbook_review"], reviewTargets: { mode: "all" } });
    const orchestrator = makePlaybook({ name: "Orch", category: "orchestrator" });
    const text = collectPlaybookReview({ project: { id: reviewer.projectId } as never, playbook: reviewer, now: new Date() });
    expect(text).toContain("Reviewing 2 playbook(s)");
    expect(text).toContain(orchestrator.id);
    const only = makePlaybook({ name: "Only", collectors: ["playbook_review"], reviewTargets: { mode: "ids", ids: [orchestrator.id] } });
    const narrowed = collectPlaybookReview({ project: { id: only.projectId } as never, playbook: only, now: new Date() });
    expect(narrowed).toContain("Reviewing 1 playbook(s)");
  });

  it("caps its size", () => {
    const reviewer = makePlaybook({ name: "Reviewer", collectors: ["playbook_review"] });
    for (let i = 0; i < 12; i += 1) {
      const p = makePlaybook({ name: `P${i}`, instructions: "x".repeat(5000), promptTemplate: "y".repeat(5000) });
      for (let j = 0; j < 5; j += 1) finishedRun(p.id, { report: { summary: "z".repeat(900), health: "ok", findings: [] } });
    }
    const text = collectPlaybookReview({ project: { id: reviewer.projectId } as never, playbook: reviewer, now: new Date() });
    expect(text.length).toBeLessThan(26_000);
    expect(text).toContain("truncated");
    // Writes 60 large runs to the database: under the full parallel suite that took over 5 s.
  }, 30_000);
});

describe("reference examples", () => {
  it("keeps at most five per playbook, newest first, one mark per run", async () => {
    const playbook = makePlaybook();
    const runs = Array.from({ length: 7 }, () => finishedRun(playbook.id));
    for (const run of runs) {
      markReferenceExample({ runId: run.id, kind: "good", note: "n", userId: "u-admin" });
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    const { listReferenceExamples } = await import("@/lib/mock-db");
    const examples = listReferenceExamples(playbook.id);
    expect(examples).toHaveLength(5);
    expect(examples[0].runId).toBe(runs[6].id);
    markReferenceExample({ runId: runs[6].id, kind: "bad", note: "changed my mind", userId: "u-admin" });
    expect(listReferenceExamples(playbook.id).filter((e) => e.runId === runs[6].id)).toEqual([expect.objectContaining({ kind: "bad" })]);
  });
});

describe("event-triggered review", () => {
  function setup() {
    const reviewer = makePlaybook({ name: "Reviewer", category: "meta", collectors: ["playbook_review"] });
    const target = makePlaybook({ name: "Target" });
    const started: string[] = [];
    const clock = { now: new Date("2026-12-21T10:00:00Z") };
    const deps = {
      now: () => clock.now,
      start: (id: string) => {
        started.push(id);
        return { ok: true as const, run: { id: `pr-${started.length}` } as PlaybookRun };
      }
    };
    return { reviewer, target, started, clock, deps };
  }

  it("queues a review after two failed or stopped runs in a row, not after one or a success in between", () => {
    const { reviewer, target, started, deps } = setup();
    finishedRun(target.id, { status: "failed" });
    expect(onPlaybookRunFinished(target.id, deps)).toBeUndefined();
    finishedRun(target.id, { status: "completed" });
    finishedRun(target.id, { status: "stopped_budget" });
    expect(onPlaybookRunFinished(target.id, deps)).toBeUndefined();
    finishedRun(target.id, { status: "stopped_timeout" });
    expect(onPlaybookRunFinished(target.id, deps)).toMatchObject({ queued: true, reviewerId: reviewer.id });
    expect(started).toEqual([reviewer.id]);
  });

  it("debounces to one triggered review per playbook per six hours, per playbook", () => {
    const { target, started, clock, deps } = setup();
    expect(queueReviewFor(target.id, "bad_feedback", deps)).toMatchObject({ queued: true });
    expect(queueReviewFor(target.id, "consecutive_failures", deps)).toEqual({ queued: false, reason: "debounced" });
    const other = makePlaybook({ name: "Other" });
    expect(queueReviewFor(other.id, "bad_feedback", deps)).toMatchObject({ queued: true });
    clock.now = new Date(clock.now.getTime() + REVIEW_TRIGGER_DEBOUNCE_MS - 1000);
    expect(queueReviewFor(target.id, "bad_feedback", deps)).toEqual({ queued: false, reason: "debounced" });
    clock.now = new Date(clock.now.getTime() + 2000);
    expect(queueReviewFor(target.id, "bad_feedback", deps)).toMatchObject({ queued: true });
    expect(started).toHaveLength(3);
  });

  it("only reacts to bad feedback, never reviews the reviewer by event, and needs an enabled reviewer", () => {
    const { reviewer, target, started, deps } = setup();
    expect(onPlaybookRunFeedback(target.id, "good", deps)).toBeUndefined();
    expect(onPlaybookRunFeedback(target.id, "bad", deps)).toMatchObject({ queued: true });
    expect(queueReviewFor(reviewer.id, "bad_feedback", deps)).toEqual({ queued: false, reason: "is_reviewer" });
    updatePlaybook(reviewer.id, editInput(reviewer.id, { enabled: false }));
    getDb().prepare("UPDATE records SET json = json_set(json, '$.enabled', json('false')) WHERE type = 'playbook' AND id = ?").run(reviewer.id);
    const other = makePlaybook({ name: "Other" });
    expect(queueReviewFor(other.id, "bad_feedback", deps)).toEqual({ queued: false, reason: "no_reviewer" });
    expect(started).toHaveLength(1);
  });

  it("does not start a debounce window when the reviewer is busy", () => {
    const { target, clock } = setup();
    const busy = { now: () => clock.now, start: () => ({ ok: false as const, reason: "already_running" as const }) };
    expect(queueReviewFor(target.id, "bad_feedback", busy)).toEqual({ queued: false, reason: "reviewer_busy" });
    const ok = { now: () => clock.now, start: () => ({ ok: true as const, run: { id: "pr-x" } as PlaybookRun }) };
    expect(queueReviewFor(target.id, "bad_feedback", ok)).toMatchObject({ queued: true });
  });
});

describe("template seeding", () => {
  it("seeds the reviewer enabled at 06:30 UTC (before the 07:00 orchestrator) and the triage disabled at 06:00", () => {
    makeFactoryProject();
    seedPlaybookTemplates();
    const reviewer = getPlaybook("pb-playbook-reviewer")!;
    expect(reviewer).toMatchObject({
      category: "meta",
      enabled: true,
      agentId: "a-fullstack",
      trigger: { kind: "cron", cron: "30 6 * * *" },
      collectors: ["playbook_review"],
      reviewTargets: { mode: "all" }
    });
    expect(reviewer.budget.maxBudgetUsd).toBe(1);
    expect(getPlaybook("pb-feedback-triage")).toMatchObject({ category: "meta", enabled: false, trigger: { cron: "0 6 * * *" }, collectors: expect.arrayContaining(["feedback"]) });
    expect(getPlaybook("pb-feedback-triage")!.budget.maxBudgetUsd).toBeLessThanOrEqual(0.5);
    expect(PLAYBOOK_TEMPLATES.filter((t) => t.enabled).map((t) => t.templateKey).sort()).toEqual(["daily-orchestrator", "playbook-reviewer"]);
    expect(listPlaybookVersions("pb-playbook-reviewer")).toHaveLength(1);
  });
});

describe("misc", () => {
  it("creates playbooks with a version 1 authored by the creator when given", () => {
    const result = createPlaybook(playbookInput(), { author: "u-admin" });
    expect(result.ok && listPlaybookVersions(result.value.id)[0].author).toBe("u-admin");
  });
});
