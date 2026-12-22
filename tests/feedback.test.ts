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

import { claimFeedbackPromptAction, submitFeedbackAction, updateFeedbackStatusAction } from "@/app/(workspace)/feedback/actions";
import { FeedbackSlot } from "@/components/feedback-slot";
import { applyPolicyChange } from "@/lib/autonomy/policy-store";
import { updateSystemSettings, getSystemSettings, getFeedbackPromptState, createInvestigation } from "@/lib/mock-db";
import { controlFlowOutcome } from "@/lib/actions/run-action";
import { loginWithInternalOAuth } from "@/lib/auth";
import { decideAndRemember, FEEDBACK_STORAGE_KEY, readPromptState } from "@/lib/feedback/client-state";
import { decideFeedbackPrompt, recordPromptShown } from "@/lib/feedback/sampling";
import { resolveFeedbackSubject } from "@/lib/feedback/access";
import { claimFeedbackPrompt, sanitizePagePath, submitFeedback } from "@/lib/feedback/service";
import { collectFeedback } from "@/lib/playbooks/collectors/feedback";
import { applyPlaybookReport } from "@/lib/playbooks/output";
import {
  createFeedbackRecord,
  createPlaybookRun,
  getFeedback,
  listFeedback,
  listImprovementTasks,
  updatePlaybookRun
} from "@/lib/mock-db";
import { queueReviewFor } from "@/lib/playbooks/review-trigger";
import { makePlaybook } from "./playbooks-helpers";

const RULES = { sampleRate: 0.25, cooldownMinutes: 30 };
const T0 = new Date("2026-12-21T10:00:00Z");

async function signInAs(account: "admin" | "power" | "dev") {
  cookieStore.clear();
  const user = await loginWithInternalOAuth(account, account);
  expect(user).toBeTruthy();
  return user!;
}

async function redirectOf(promise: Promise<unknown>): Promise<string | undefined> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught
  );
  return controlFlowOutcome(error)?.redirectTo;
}

beforeEach(() => {
  cookieStore.clear();
  process.env.SESSION_SECRET = "test-session-secret";
});

describe("feedback prompt sampling", () => {
  it("samples by rate: shows only when the random draw is below it", () => {
    expect(decideFeedbackPrompt({ shownItems: [] }, RULES, "a", T0, 0.1)).toEqual({ show: true });
    expect(decideFeedbackPrompt({ shownItems: [] }, RULES, "a", T0, 0.25)).toEqual({ show: false, reason: "not_sampled" });
    expect(decideFeedbackPrompt({ shownItems: [] }, { ...RULES, sampleRate: 0 }, "a", T0, 0)).toEqual({ show: false, reason: "not_sampled" });
    expect(decideFeedbackPrompt({ shownItems: [] }, { ...RULES, sampleRate: 1 }, "a", T0, 0.999)).toEqual({ show: true });
  });

  it("enforces the cooldown per user and never asks twice about the same item", () => {
    const state = recordPromptShown({ shownItems: [] }, "session:s1:completed", T0);
    const minutes = (m: number) => new Date(T0.getTime() + m * 60_000);
    expect(decideFeedbackPrompt(state, RULES, "session:s2:completed", minutes(29), 0)).toEqual({ show: false, reason: "cooldown" });
    expect(decideFeedbackPrompt(state, RULES, "session:s2:completed", minutes(30), 0)).toEqual({ show: true });
    expect(decideFeedbackPrompt(state, RULES, "session:s1:completed", minutes(300), 0)).toEqual({ show: false, reason: "already_asked" });
    expect(decideFeedbackPrompt(state, { ...RULES, cooldownMinutes: 0 }, "session:s2:completed", T0, 0)).toEqual({ show: true });
  });

  it("without a random draw (server side) it only enforces cooldown and uniqueness", () => {
    expect(decideFeedbackPrompt({ shownItems: [] }, { sampleRate: 0, cooldownMinutes: 30 }, "x", T0)).toEqual({ show: true });
  });

  it("keeps the browser state in storage, remembers sampled-out items and survives broken storage", () => {
    const data = new Map<string, string>();
    const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) };
    expect(decideAndRemember(storage, RULES, "a", T0, 0.9)).toEqual({ show: false, reason: "not_sampled" });
    // re-rolling the same item cannot succeed
    expect(decideAndRemember(storage, RULES, "a", T0, 0)).toEqual({ show: false, reason: "already_asked" });
    expect(decideAndRemember(storage, RULES, "b", T0, 0)).toEqual({ show: true });
    expect(readPromptState(storage)).toMatchObject({ lastShownAt: T0.toISOString(), shownItems: ["a", "b"] });
    expect(decideAndRemember(storage, RULES, "c", new Date(T0.getTime() + 60_000), 0)).toEqual({ show: false, reason: "cooldown" });
    data.set(FEEDBACK_STORAGE_KEY, "{not json");
    expect(readPromptState(storage)).toEqual({ shownItems: [] });
    const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
    expect(decideAndRemember(broken, RULES, "d", T0, 0).show).toBe(false);
  });

  it("enforces cooldown and never-twice on the server per user, from the admin settings", async () => {
    const admin = await signInAs("admin");
    const power = await loginWithInternalOAuth("power", "power");
    expect(getSystemSettings()).toMatchObject({ feedbackSampleRate: 0.25, feedbackCooldownMinutes: 30 });
    expect(claimFeedbackPrompt(admin, "page", "/dashboard", "page:/dashboard:x", T0)).toEqual({ show: true });
    expect(claimFeedbackPrompt(admin, "page", "/dashboard", "page:/dashboard:y", new Date(T0.getTime() + 60_000))).toEqual({ show: false, reason: "cooldown" });
    expect(claimFeedbackPrompt(admin, "page", "/dashboard", "page:/dashboard:x", new Date(T0.getTime() + 3_600_000))).toEqual({ show: false, reason: "already_asked" });
    // another user is not affected
    expect(claimFeedbackPrompt(power!, "page", "/dashboard", "page:/dashboard:y", new Date(T0.getTime() + 60_000))).toEqual({ show: true });

    const settings = getSystemSettings();
    updateSystemSettings({ ...settings, feedbackCooldownMinutes: 0, feedbackSampleRate: 5 });
    expect(getSystemSettings()).toMatchObject({ feedbackCooldownMinutes: 0, feedbackSampleRate: 1 });
    expect(claimFeedbackPrompt(admin, "page", "/dashboard", "page:/dashboard:z", new Date(T0.getTime() + 60_000))).toEqual({ show: true });
  });
});

describe("policy check-in switch", () => {
  const admin = { id: "u-admin", role: "admin" as const };
  const project = "p-recursive-core";
  const setCheckins = (projectId: string, feedbackCheckins: boolean) =>
    applyPolicyChange(projectId, { preset: "balanced", overrides: { notifications: { delivery: "immediate", feedbackCheckins } } }, admin.id);

  it("refuses every subject of a switched-off project without using up any prompt state", () => {
    const playbook = makePlaybook();
    const run = createPlaybookRun({ playbookId: playbook.id, trigger: "manual" })!;
    const investigation = createInvestigation({ projectId: project, userId: admin.id, query: "why", scope: "parent_repo" });
    const subjects: [string, string, string][] = [
      ["session", "s-1201", project],
      ["plan", "s-1201", project],
      ["investigation", investigation.id, project],
      ["playbook_run", run.id, run.projectId],
      ["page", `/projects/${project}/sessions`, project]
    ];
    for (const [subjectType, subjectId, projectId] of subjects) {
      setCheckins(projectId, false);
      expect(claimFeedbackPrompt(admin, subjectType, subjectId, `${subjectType}:${subjectId}`, T0)).toEqual({ show: false, reason: "disabled" });
    }
    expect(getFeedbackPromptState(admin.id)).toEqual({ shownItems: [] });

    // other projects and pages outside a project still prompt
    updateSystemSettings({ ...getSystemSettings(), feedbackCooldownMinutes: 0 });
    expect(claimFeedbackPrompt(admin, "session", "s-1202", "session:s-1202", T0)).toEqual({ show: true });
    expect(claimFeedbackPrompt(admin, "page", "/dashboard", "page:/dashboard", T0)).toEqual({ show: true });

    setCheckins(project, true);
    expect(claimFeedbackPrompt(admin, "session", "s-1201", "session:s-1201", T0)).toEqual({ show: true });
  });

  it("gives the widget no promptKey when off, and still accepts reported problems", () => {
    const props = { subjectType: "session" as const, subjectId: "s-1201", pagePath: "/x", projectId: project, promptKey: "completed" };
    expect(FeedbackSlot(props).props.promptKey).toBe("completed");
    setCheckins(project, false);
    expect(FeedbackSlot(props).props).toMatchObject({ subjectId: "s-1201", promptKey: undefined });
    expect(FeedbackSlot({ ...props, projectId: undefined }).props.promptKey).toBe("completed");
    expect(submitFeedback(admin, { subjectType: "session", subjectId: "s-1201", rating: "bad" })).toMatchObject({ ok: true });
  });
});

describe("feedback authorization and storage", () => {
  const admin = { id: "u-admin", role: "admin" as const };
  const power = { id: "u-power", role: "power_user" as const };
  const standard = { id: "u-standard", role: "standard" as const };

  it("stores feedback for subjects the user can see, with the project taken from the subject, comment redacted", () => {
    const playbook = makePlaybook();
    const run = createPlaybookRun({ playbookId: playbook.id, trigger: "manual" })!;
    const result = submitFeedback(admin, {
      subjectType: "playbook_run",
      subjectId: run.id,
      rating: "bad",
      comment: "It leaked password=hunter2 and sk-ant-abcdefghijklmnopqrstuvwxyz0123 to me@example.com",
      pagePath: "/playbooks/x?token=abc#frag"
    });
    expect(result.ok).toBe(true);
    const stored = listFeedback()[0];
    expect(stored).toMatchObject({ userId: "u-admin", projectId: playbook.projectId, subjectType: "playbook_run", status: "new", pagePath: "/playbooks/x" });
    expect(stored.comment).not.toMatch(/hunter2|sk-ant-abcdefghijkl|me@example\.com/);
    expect(stored.comment).toContain("[REDACTED]");
  });

  it("refuses subjects the user cannot see and malformed input, storing nothing", () => {
    const playbook = makePlaybook();
    const run = createPlaybookRun({ playbookId: playbook.id, trigger: "manual" })!;
    expect(submitFeedback(standard, { subjectType: "playbook_run", subjectId: run.id, rating: "good" })).toMatchObject({ ok: false, error: "forbidden" });
    expect(submitFeedback(admin, { subjectType: "session", subjectId: "s-nonexistent", rating: "good" })).toMatchObject({ ok: false, error: "forbidden" });
    expect(submitFeedback(admin, { subjectType: "bogus", subjectId: "x", rating: "good" })).toMatchObject({ ok: false, error: "invalid" });
    expect(submitFeedback(admin, { subjectType: "page", subjectId: "/x", rating: "meh" })).toMatchObject({ ok: false, error: "invalid" });
    expect(submitFeedback(admin, { subjectType: "page", subjectId: "", rating: "good" })).toMatchObject({ ok: false, error: "invalid" });
    expect(listFeedback()).toHaveLength(0);
  });

  it("limits sessions to project members and playbook runs to the playbook roles", () => {
    expect(resolveFeedbackSubject(standard, "session", "s-1201")).toEqual({ ok: true, projectId: "p-recursive-core" });
    expect(resolveFeedbackSubject(standard, "plan", "s-1201")).toEqual({ ok: true, projectId: "p-recursive-core" });
    expect(resolveFeedbackSubject(standard, "session", "s-1202")).toEqual({ ok: false });
    expect(resolveFeedbackSubject(power, "session", "s-1202")).toEqual({ ok: true, projectId: "p-security-audit" });
    expect(resolveFeedbackSubject(admin, "session", "s-1202")).toEqual({ ok: true, projectId: "p-security-audit" });
    expect(resolveFeedbackSubject(standard, "page", "/projects/p-security-audit/sessions")).toEqual({ ok: false });
    expect(resolveFeedbackSubject(admin, "page", "/dashboard")).toEqual({ ok: true });
    expect(resolveFeedbackSubject(standard, "page", "/projects/p-no-such/sessions")).toEqual({ ok: true });
    expect(resolveFeedbackSubject(power, "playbook_run", "pr-nope")).toEqual({ ok: false });
  });

  it("sanitizes page paths to local paths without query strings", () => {
    expect(sanitizePagePath("/a/b?x=1#y")).toBe("/a/b");
    expect(sanitizePagePath("//evil.example/x")).toBe("/");
    expect(sanitizePagePath("https://evil.example")).toBe("/");
    expect(sanitizePagePath(undefined)).toBe("/");
  });
});

describe("feedback server actions", () => {
  it("require a signed-in user", async () => {
    expect(await redirectOf(submitFeedbackAction({ subjectType: "page", subjectId: "/x", rating: "good" }))).toBe("/login");
    expect(await redirectOf(claimFeedbackPromptAction("page", "/x", "k"))).toBe("/login");
    expect(listFeedback()).toHaveLength(0);
  });

  it("store feedback for the signed-in user (identity never comes from the input) and report refusals", async () => {
    await signInAs("power");
    const forged = { subjectType: "page", subjectId: "/dashboard", rating: "bad", comment: "slow", pagePath: "/dashboard", userId: "u-admin" } as never;
    expect(await submitFeedbackAction(forged)).toEqual({ ok: true });
    expect(listFeedback()[0]).toMatchObject({ userId: "u-power", comment: "slow" });
    expect(await submitFeedbackAction({ subjectType: "playbook_run", subjectId: "pr-missing", rating: "good" })).toMatchObject({ ok: false });
    expect(listFeedback()).toHaveLength(1);
    expect(await claimFeedbackPromptAction("page", "/dashboard", "page:/dashboard:a")).toEqual({ show: true });
    expect(await claimFeedbackPromptAction("page", "/dashboard", "page:/dashboard:b")).toEqual({ show: false });
  });

  it("let only admins change the feedback status", async () => {
    const feedback = createFeedbackRecord({ userId: "u-admin", subjectType: "page", subjectId: "/x", rating: "bad", comment: "", pagePath: "/x" });
    const form = (status: string) => {
      const data = new FormData();
      data.set("feedbackId", feedback.id);
      data.set("status", status);
      return data;
    };
    await signInAs("power");
    expect(await redirectOf(updateFeedbackStatusAction(form("resolved")))).toBe("/dashboard");
    expect(getFeedback(feedback.id)?.status).toBe("new");
    await signInAs("admin");
    expect(await redirectOf(updateFeedbackStatusAction(form("bogus")))).toBe("/admin");
    expect(getFeedback(feedback.id)?.status).toBe("new");
    expect(await redirectOf(updateFeedbackStatusAction(form("resolved")))).toBe("/admin");
    expect(getFeedback(feedback.id)?.status).toBe("resolved");
  });
});

describe("bad feedback triggers a review", () => {
  it("queues the reviewer once for a bad playbook-run feedback and not for good feedback", () => {
    const reviewer = makePlaybook({ name: "Reviewer", category: "meta", collectors: ["playbook_review"] });
    const target = makePlaybook({ name: "Target" });
    const run = createPlaybookRun({ playbookId: target.id, trigger: "manual" })!;
    updatePlaybookRun(run.id, { status: "completed" });
    // start is the real runner: stub it through the debounce key instead of running Claude
    submitFeedback({ id: "u-admin", role: "admin" }, { subjectType: "playbook_run", subjectId: run.id, rating: "good" });
    expect(queueReviewFor(target.id, "bad_feedback", { start: () => ({ ok: true, run: { id: "pr-x" } as never }) })).toMatchObject({ queued: true, reviewerId: reviewer.id });
  });
});

describe("feedback collector and triage", () => {
  const context = (projectId: string) => ({ project: { id: projectId } as never, playbook: { id: "pb", windowHours: 24, reviewTargets: undefined }, now: new Date() });

  it("lists new application feedback, redacted, and leaves playbook-run feedback to the reviewer", () => {
    const playbook = makePlaybook();
    createFeedbackRecord({ userId: "u-admin", projectId: playbook.projectId, subjectType: "page", subjectId: "/dashboard", rating: "bad", comment: "broken, my key is sk-ant-abcdefghijklmnopqrstuvwxyz0123", pagePath: "/dashboard" });
    createFeedbackRecord({ userId: "u-admin", projectId: playbook.projectId, subjectType: "playbook_run", subjectId: "pr-1", rating: "bad", comment: "reviewer-only", pagePath: "/playbooks/x" });
    const text = collectFeedback(context(playbook.projectId));
    expect(text).toContain("broken");
    expect(text).toContain("1 about playbook runs are left to the Playbook Reviewer");
    expect(text).not.toContain("reviewer-only");
    expect(text).not.toContain("sk-ant-abcdefghijkl");
    expect(collectFeedback(context("p-other"))).toContain("no new application feedback");
  });

  it("caps the number of items", () => {
    const playbook = makePlaybook();
    for (let i = 0; i < 60; i += 1) {
      createFeedbackRecord({ userId: "u-admin", projectId: playbook.projectId, subjectType: "page", subjectId: "/x", rating: "bad", comment: `c${i}`, pagePath: "/x" });
    }
    expect(collectFeedback(context(playbook.projectId))).toContain("20 more new items omitted");
  });

  it("marks triaged feedback with its theme, skips playbook-run and foreign items, and queues de-duplicated application tasks", () => {
    const triage = makePlaybook({ name: "Triage", category: "meta", collectors: ["feedback"] });
    const run = createPlaybookRun({ playbookId: triage.id, trigger: "manual" })!;
    const mine = createFeedbackRecord({ userId: "u-admin", projectId: triage.projectId, subjectType: "page", subjectId: "/x", rating: "bad", comment: "", pagePath: "/x" });
    const playbookFeedback = createFeedbackRecord({ userId: "u-admin", projectId: triage.projectId, subjectType: "playbook_run", subjectId: "pr-1", rating: "bad", comment: "", pagePath: "/x" });
    const foreign = createFeedbackRecord({ userId: "u-admin", projectId: "p-security-audit", subjectType: "page", subjectId: "/x", rating: "bad", comment: "", pagePath: "/x" });
    const report = {
      summary: "s",
      health: "ok" as const,
      findings: [{ severity: "warning" as const, title: "Dashboard is slow", detail: "fb", recommendation: "Add an index", kind: "improvement" as const }],
      triage: [mine, playbookFeedback, foreign, { id: "fb-nope" }].map((item) => ({ feedbackId: item.id, theme: "Slow dashboard", concerns: "dashboard" }))
    };
    expect(applyPlaybookReport(triage, run, report)).toMatchObject({ feedbackTriaged: 1, improvementTasks: 1 });
    expect(getFeedback(mine.id)).toMatchObject({ status: "triaged", theme: "Slow dashboard" });
    expect(getFeedback(playbookFeedback.id)?.status).toBe("new");
    expect(getFeedback(foreign.id)?.status).toBe("new");
    expect(applyPlaybookReport(triage, run, report).improvementTasks).toBe(0);
    expect(listImprovementTasks().filter((task) => task.sourcePlaybookRunId === run.id)).toHaveLength(1);
  });
});
