/**
 * Actions and pages of the self-improvement loop: grading, reference examples, version restore, proposal
 * approval/rejection and the feedback widget's markup. Same seams as playbooks-actions.test.ts / playbooks-pages.test.tsx.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const cookieStore = new Map<string, string>();

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get(name: string) {
      const value = cookieStore.get(name);
      return value ? { name, value } : undefined;
    },
    set(name: string, value: string) {
      cookieStore.set(name, value);
    },
    delete(name: string) {
      cookieStore.delete(name);
    }
  }))
}));
vi.mock("@/components/auto-refresh", () => ({ AutoRefresh: () => <span data-auto-refresh="true" /> }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode } & Record<string, unknown>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  )
}));

import AdminPage from "@/app/(workspace)/admin/page";
import { saveSettingsAction } from "@/app/(workspace)/admin/actions";
import { approvePlaybookProposalAction, rejectPlaybookProposalAction, updateTaskStatusAction } from "@/app/(workspace)/improvement-pipeline/actions";
import ImprovementPipelinePage from "@/app/(workspace)/improvement-pipeline/page";
import PlaybookDetailPage from "@/app/(workspace)/playbooks/[playbookId]/page";
import { gradeRunAction, markReferenceExampleAction, removeReferenceExampleAction, restorePlaybookVersionAction, updatePlaybookAction } from "@/app/(workspace)/playbooks/actions";
import { controlFlowOutcome } from "@/lib/actions/run-action";
import { loginWithInternalOAuth } from "@/lib/auth";
import {
  createFeedbackRecord,
  createPlaybookRun,
  getImprovementTask,
  getPlaybook,
  getPlaybookRun,
  getSystemSettings,
  hasProjectAccess,
  listPlaybookVersions,
  listReferenceExamples,
  markReferenceExample,
  updatePlaybook,
  updatePlaybookRun
} from "@/lib/mock-db";
import { createProposalsFromReport } from "@/lib/playbooks/proposals";
import { collectPlaybookRuns } from "@/lib/playbooks/collectors/playbook-runs";
import { makeFactoryProject, makePlaybook, playbookInput } from "./playbooks-helpers";

async function signInAs(account: "admin" | "power" | "dev") {
  cookieStore.clear();
  expect(await loginWithInternalOAuth(account, account)).toBeTruthy();
}

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.append(key, value);
  return data;
}

async function redirectOf(promise: Promise<unknown>): Promise<string> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught
  );
  const outcome = controlFlowOutcome(error);
  expect(outcome, `expected a redirect, got ${String(error)}`).toBeDefined();
  return outcome!.redirectTo!;
}

const gradeFields = (runId: string, overall = "4") => ({
  runId,
  score_groundedness: "4",
  score_actionability: "4",
  score_signalToNoise: "3",
  score_completeness: "4",
  score_costEfficiency: "5",
  overall,
  justification: "Solid."
});

function setup() {
  const playbook = makePlaybook({ name: "Watcher" });
  const run = createPlaybookRun({ playbookId: playbook.id, trigger: "manual" })!;
  updatePlaybookRun(run.id, {
    status: "completed",
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    costUsd: 0.1,
    report: { summary: "All fine.", health: "ok", findings: [] }
  });
  const reviewer = makePlaybook({ name: "Reviewer", category: "meta", collectors: ["playbook_review"] });
  const reviewerRun = createPlaybookRun({ playbookId: reviewer.id, trigger: "schedule" })!;
  return { playbook, run, reviewer, reviewerRun };
}

beforeEach(() => {
  cookieStore.clear();
  process.env.SESSION_SECRET = "test-session-secret";
});

describe("loop actions", () => {
  it("send signed-out callers to login and refuse standard users, changing nothing", async () => {
    const { playbook, run } = setup();
    for (const call of [
      () => gradeRunAction(form(gradeFields(run.id))),
      () => markReferenceExampleAction(form({ runId: run.id, kind: "good", note: "n" })),
      () => restorePlaybookVersionAction(form({ playbookId: playbook.id, version: "1" })),
      () => approvePlaybookProposalAction(form({ proposalId: "pp-x" })),
      () => rejectPlaybookProposalAction(form({ proposalId: "pp-x", reason: "r" }))
    ]) {
      expect(await redirectOf(call())).toBe("/login");
    }
    await signInAs("dev");
    for (const call of [
      () => gradeRunAction(form(gradeFields(run.id))),
      () => markReferenceExampleAction(form({ runId: run.id, kind: "good", note: "n" })),
      () => restorePlaybookVersionAction(form({ playbookId: playbook.id, version: "1" })),
      () => approvePlaybookProposalAction(form({ proposalId: "pp-x" })),
      () => rejectPlaybookProposalAction(form({ proposalId: "pp-x", reason: "r" }))
    ]) {
      expect(await redirectOf(call())).toBe("/dashboard");
    }
    expect(getPlaybookRun(run.id)?.grade).toBeUndefined();
    expect(listReferenceExamples(playbook.id)).toHaveLength(0);
  });

  it("let a power user grade (and override), mark and restore", async () => {
    const { playbook, run } = setup();
    await signInAs("power");
    expect(await redirectOf(gradeRunAction(form(gradeFields(run.id))))).toBe(`/playbooks/${playbook.id}`);
    expect(getPlaybookRun(run.id)?.grade).toMatchObject({ overall: 4, gradedBy: "user:u-power" });
    expect(await redirectOf(gradeRunAction(form(gradeFields(run.id, "9"))))).toBe(`/playbooks/${playbook.id}`);
    expect(getPlaybookRun(run.id)?.grade?.overall).toBe(4);

    expect(await redirectOf(markReferenceExampleAction(form({ runId: run.id, kind: "good", note: "crisp" })))).toBe(`/playbooks/${playbook.id}`);
    expect(listReferenceExamples(playbook.id)).toHaveLength(1);
    await redirectOf(markReferenceExampleAction(form({ runId: run.id, kind: "great", note: "x" })));
    expect(listReferenceExamples(playbook.id)[0].kind).toBe("good");

    const edit = (extra: Record<string, string>) =>
      form({ playbookId: playbook.id, name: "Watcher", category: "monitoring", agentId: "a-fullstack", triggerKind: "manual", instructions: "Be brief.", promptTemplate: "P {{input}}", windowHours: "24", maxBudgetUsd: "0.5", maxTurns: "5", timeoutMinutes: "5", ...extra });
    await redirectOf(updatePlaybookAction(edit({ promptTemplate: "Better {{input}}", changeNote: "tighten" })));
    expect(listPlaybookVersions(playbook.id)[0]).toMatchObject({ number: 2, author: "u-power", note: "tighten" });
    expect(await redirectOf(restorePlaybookVersionAction(form({ playbookId: playbook.id, version: "1" })))).toBe(`/playbooks/${playbook.id}`);
    expect(getPlaybook(playbook.id)?.promptTemplate).toContain("Project {{project_name}}");
    expect(listPlaybookVersions(playbook.id)).toHaveLength(3);
  });

  it("remove a reference example only for a manager of the playbook's project", async () => {
    const { playbook, run } = setup();
    const example = markReferenceExample({ runId: run.id, kind: "good", note: "keep", userId: "u-admin" })!;
    const remove = () => removeReferenceExampleAction(form({ playbookId: playbook.id, exampleId: example.id }));
    expect(await redirectOf(remove())).toBe("/login");
    await signInAs("dev");
    expect(await redirectOf(remove())).toBe("/dashboard");
    expect(listReferenceExamples(playbook.id)).toHaveLength(1);
    await signInAs("power");
    expect(await redirectOf(remove())).toBe(`/playbooks/${playbook.id}`);
    expect(listReferenceExamples(playbook.id)).toHaveLength(0);
  });

  it("refuse a power user who is not a member of the playbook's project, changing nothing", async () => {
    makeFactoryProject(); // created by the admin; the power user is not a member
    expect(hasProjectAccess("u-power", "p-recursive-factory")).toBe(false);
    const playbook = makePlaybook({ projectId: "p-recursive-factory", name: "Foreign" });
    const run = createPlaybookRun({ playbookId: playbook.id, trigger: "manual" })!;
    updatePlaybookRun(run.id, { status: "completed", finishedAt: new Date().toISOString() });
    const example = markReferenceExample({ runId: run.id, kind: "good", note: "keep", userId: "u-admin" })!;
    updatePlaybook(playbook.id, playbookInput({ name: "Foreign", instructions: "Changed." }), { author: "u-admin" });
    await signInAs("power");
    for (const call of [
      () => gradeRunAction(form(gradeFields(run.id))),
      () => markReferenceExampleAction(form({ runId: run.id, kind: "bad", note: "n" })),
      () => removeReferenceExampleAction(form({ playbookId: playbook.id, exampleId: example.id })),
      () => restorePlaybookVersionAction(form({ playbookId: playbook.id, version: "1" }))
    ]) {
      expect(await redirectOf(call())).toBe("/playbooks");
    }
    expect(getPlaybookRun(run.id)?.grade).toBeUndefined();
    expect(listReferenceExamples(playbook.id)).toEqual([expect.objectContaining({ id: example.id, kind: "good", note: "keep" })]);
    expect(getPlaybook(playbook.id)?.instructions).toBe("Changed.");
    expect(listPlaybookVersions(playbook.id)).toHaveLength(2);
  });

  it("approve applies a proposal as a new version; reject needs a reason; the generic status action cannot bypass either", async () => {
    const { playbook, reviewerRun, reviewer } = setup();
    const [first, second] = [
      createProposalsFromReport(reviewerRun, [{ playbookId: playbook.id, change: { field: "instructions", value: "Be briefer." }, rationale: "noisy", impact: 4, evidence: 4, risk: 1, effort: 1 }], new Set([playbook.id, reviewer.id])).created[0],
      createProposalsFromReport(reviewerRun, [{ playbookId: reviewer.id, change: { field: "model", value: "haiku" }, rationale: "cheap", impact: 3, evidence: 3, risk: 2, effort: 2 }], new Set([playbook.id, reviewer.id])).created[0]
    ];
    await signInAs("power");
    expect(await redirectOf(updateTaskStatusAction(form({ taskId: first.taskId, status: "deployed" })))).toBe("/improvement-pipeline");
    expect(getImprovementTask(first.taskId)?.status).toBe("queued");
    expect(getPlaybook(playbook.id)?.instructions).toBe("Be brief.");

    await redirectOf(rejectPlaybookProposalAction(form({ proposalId: second.id, reason: "   " })));
    expect(getImprovementTask(second.taskId)?.status).toBe("queued");
    await redirectOf(rejectPlaybookProposalAction(form({ proposalId: second.id, reason: "Not worth it." })));
    expect(getImprovementTask(second.taskId)?.status).toBe("rejected");
    expect(getPlaybook(reviewer.id)?.model).toBeUndefined();

    await redirectOf(approvePlaybookProposalAction(form({ proposalId: first.id })));
    expect(getPlaybook(playbook.id)?.instructions).toBe("Be briefer.");
    expect(getImprovementTask(first.taskId)?.status).toBe("deployed");
    expect(listPlaybookVersions(playbook.id)[0].author).toBe(`proposal:${first.id}`);
  });
});

describe("loop pages", () => {
  it("shows version history with diffs and restore, signals, grade form, examples, feedback link and proposals on the playbook page", async () => {
    const { playbook, run, reviewer, reviewerRun } = setup();
    await signInAs("power");
    await redirectOf(updatePlaybookAction(form({ playbookId: playbook.id, name: "Watcher", category: "monitoring", agentId: "a-fullstack", triggerKind: "manual", instructions: "Be brief.", promptTemplate: "Changed prompt", windowHours: "24", maxBudgetUsd: "0.5", maxTurns: "5", timeoutMinutes: "5" })));
    createProposalsFromReport(reviewerRun, [{ playbookId: playbook.id, change: { field: "budget", value: { maxBudgetUsd: 0.2, maxTurns: 5, timeoutMinutes: 5 } }, rationale: "Stops early.", impact: 4, evidence: 5, risk: 1, effort: 1 }], new Set([playbook.id, reviewer.id]));
    await redirectOf(gradeRunAction(form(gradeFields(run.id))));
    createFeedbackRecord({ userId: "u-admin", projectId: playbook.projectId, subjectType: "playbook_run", subjectId: run.id, rating: "bad", comment: "", pagePath: "/" });

    const html = renderToStaticMarkup(await PlaybookDetailPage({ params: Promise.resolve({ playbookId: playbook.id }), searchParams: Promise.resolve({ run: run.id }) }));
    expect(html).toContain("Version history");
    expect(html).toContain("Restore this version");
    expect(html).toContain("Changes from v1");
    expect(html).toContain("Changed prompt");
    expect(html).toContain("Signals and grade of run");
    expect(html).toContain("feedback 0 good / 1 bad");
    expect(html).toContain("by <span class=\"font-mono text-xs\">user:u-power</span>");
    expect(html).toContain("Override grade");
    expect(html).toContain("Mark as example");
    expect(html).toContain("Report a problem");
    expect(html).toContain("Proposed improvements");
    expect(html).toContain("Priority");
  });

  it("lists playbook updates first by priority with their diff and approve/reject controls in the pipeline", async () => {
    const { playbook, reviewer, reviewerRun } = setup();
    const allowed = new Set([playbook.id, reviewer.id]);
    const low = createProposalsFromReport(reviewerRun, [{ playbookId: playbook.id, change: { field: "model", value: "haiku" }, rationale: "low", impact: 2, evidence: 2, risk: 4, effort: 4 }], allowed).created[0];
    const high = createProposalsFromReport(reviewerRun, [{ playbookId: reviewer.id, change: { field: "instructions", value: "Sharper." }, rationale: "high", impact: 5, evidence: 5, risk: 1, effort: 1 }], allowed).created[0];
    await signInAs("power");
    const html = renderToStaticMarkup(await ImprovementPipelinePage({ searchParams: Promise.resolve({ taskId: high.taskId }) }));
    expect(html.indexOf("priority 100")).toBeLessThan(html.indexOf(`priority ${low.grade.priority}`));
    expect(html).toContain("Approve and apply as a new version");
    expect(html).toContain("Why reject?");
    expect(html).toContain("Sharper.");
    expect(html).toContain("Playbook");
  });

  it("tells the orchestrator about pending proposals through the playbook_runs collector", () => {
    const { playbook, reviewer, reviewerRun } = setup();
    createProposalsFromReport(reviewerRun, [{ playbookId: playbook.id, change: { field: "model", value: "haiku" }, rationale: "cheaper", impact: 3, evidence: 3, risk: 1, effort: 1 }], new Set([playbook.id, reviewer.id]));
    const text = collectPlaybookRuns({ project: { id: playbook.projectId } as never, playbook: { id: "pb-other", windowHours: 24 }, now: new Date() });
    expect(text).toContain("Pending playbook-update proposals awaiting a human decision (Improvement Pipeline): 1");
    expect(text).toContain("cheaper");
  });
});

describe("admin feedback", () => {
  it("shows the feedback tab with filters and the settings; settings are validated", async () => {
    await signInAs("admin");
    createFeedbackRecord({ userId: "u-admin", projectId: "p-recursive-core", subjectType: "page", subjectId: "/x", rating: "bad", comment: "Looks off", pagePath: "/x" });
    createFeedbackRecord({ userId: "u-admin", projectId: "p-recursive-core", subjectType: "session", subjectId: "s-1201", rating: "good", comment: "", pagePath: "/s" });
    const base = { searchParams: Promise.resolve({ tab: "feedback" as const }) };
    const all = renderToStaticMarkup(await AdminPage(base));
    expect(all).toContain("Looks off");
    const onlyBad = renderToStaticMarkup(await AdminPage({ searchParams: Promise.resolve({ tab: "feedback" as const, rating: "bad" }) }));
    expect(onlyBad).toContain("Looks off");
    expect(onlyBad).not.toContain("s-1201");
    const settingsHtml = renderToStaticMarkup(await AdminPage({ searchParams: Promise.resolve({ tab: "systemSettings" as const }) }));
    expect(settingsHtml).toContain("feedbackSampleRate");

    const settings = getSystemSettings();
    const save = (extra: Record<string, string>) =>
      form({ defaultAiModel: settings.defaultAiModel, sourceCodeRoot: settings.sourceCodeRoot, runtimeDataRoot: settings.runtimeDataRoot, userHomeRoot: settings.userHomeRoot, schedulerTimezone: "UTC", githubAppSettings: settings.githubAppSettings, ...extra });
    expect(await redirectOf(saveSettingsAction(save({ feedbackSampleRate: "2" })))).toBe("/admin");
    expect(getSystemSettings().feedbackSampleRate).toBe(0.25);
    await redirectOf(saveSettingsAction(save({ feedbackSampleRate: "0.5", feedbackCooldownMinutes: "10" })));
    expect(getSystemSettings()).toMatchObject({ feedbackSampleRate: 0.5, feedbackCooldownMinutes: 10 });
  });
});
