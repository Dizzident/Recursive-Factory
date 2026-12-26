import { describe, expect, it } from "vitest";

import {
  countOpenAttentionForUser,
  createAttentionItem,
  createImprovementTaskFromPlaybook,
  createPlaybook,
  createPlaybookRun,
  deletePlaybook,
  failOrphanedPlaybookRuns,
  getPlaybook,
  getProjectById,
  listAttentionItemsForUser,
  listImprovementTasks,
  listPlaybookSummaries,
  listPlaybooks,
  listPlaybookRuns,
  recordClaudeUsage,
  listClaudeUsage,
  resolveAttentionItem,
  seedPlaybookTemplates,
  updatePlaybook,
  updatePlaybookRun
} from "@/lib/mock-db";
import { PLAYBOOK_TEMPLATES } from "@/lib/playbooks/templates";
import { makeFactoryProject, makePlaybook, playbookInput } from "./playbooks-helpers";

describe("playbook validation", () => {
  it("rejects bad cron, budget, collectors, project and agent", () => {
    const bad = createPlaybook(
      playbookInput({
        name: " ",
        trigger: { kind: "cron", cron: "61 * * * *" },
        collectors: ["nope" as never],
        budget: { maxBudgetUsd: 500, maxTurns: 0, timeoutMinutes: 999 },
        windowHours: 0,
        projectId: "p-missing",
        agentId: "a-missing",
        effort: "turbo" as never,
        model: "bad model!"
      })
    );
    expect(bad.ok).toBe(false);
    const errors = !bad.ok ? bad.errors.join(" | ") : "";
    for (const fragment of ["Name", "Cron", "Unknown collectors", "Max budget", "Max turns", "Timeout", "Window", "Project does not exist", "stored setup record", "effort", "Model"]) {
      expect(errors, fragment).toContain(fragment);
    }
    expect(listPlaybooks()).toHaveLength(0);
  });

  it("normalizes valid input and keeps the project fixed on update", () => {
    const playbook = makePlaybook({ trigger: { kind: "cron", cron: "  0   7 * * * " }, collectors: ["costs", "app_logs", "costs"] });
    expect(playbook.trigger.cron).toBe("0 7 * * *");
    expect(playbook.collectors).toEqual(["app_logs", "costs"]);

    const { projectId: _projectId, ...rest } = playbookInput({ name: "Renamed", projectId: "p-security-audit" });
    const updated = updatePlaybook(playbook.id, rest);
    expect(updated?.ok && updated.value.projectId).toBe("p-recursive-core");
    expect(getPlaybook(playbook.id)?.name).toBe("Renamed");
    expect(updatePlaybook("pb-missing", rest)).toBeUndefined();
  });
});

describe("playbook runs", () => {
  it("allows one active run per playbook and frees the slot when it finishes", () => {
    const playbook = makePlaybook();
    const first = createPlaybookRun({ playbookId: playbook.id, trigger: "manual" });
    expect(first?.status).toBe("queued");
    expect(createPlaybookRun({ playbookId: playbook.id, trigger: "schedule" })).toBeUndefined();

    updatePlaybookRun(first!.id, { status: "running" });
    expect(createPlaybookRun({ playbookId: playbook.id, trigger: "schedule" })).toBeUndefined();

    updatePlaybookRun(first!.id, { status: "completed" });
    expect(createPlaybookRun({ playbookId: playbook.id, trigger: "schedule" })).toBeDefined();
    expect(listPlaybookRuns(playbook.id)).toHaveLength(2);
    expect(createPlaybookRun({ playbookId: "pb-missing", trigger: "manual" })).toBeUndefined();
  });

  it("fails runs orphaned by a restart", () => {
    const playbook = makePlaybook();
    const run = createPlaybookRun({ playbookId: playbook.id, trigger: "manual" })!;
    expect(failOrphanedPlaybookRuns("2000-01-01T00:00:00.000Z")).toBe(0);
    expect(failOrphanedPlaybookRuns("2999-01-01T00:00:00.000Z")).toBe(1);
    const stored = listPlaybookRuns(playbook.id)[0];
    expect(stored).toMatchObject({ id: run.id, status: "failed" });
    expect(stored.error).toContain("restarted");
  });

  it("summarizes last run and 30-day cost, and deletes history with the playbook", () => {
    const playbook = makePlaybook();
    const a = createPlaybookRun({ playbookId: playbook.id, trigger: "manual" })!;
    updatePlaybookRun(a.id, { status: "completed", costUsd: 0.25 });
    const b = createPlaybookRun({ playbookId: playbook.id, trigger: "manual" })!;
    updatePlaybookRun(b.id, { status: "failed", costUsd: 0.1 });

    const [summary] = listPlaybookSummaries({ projectIds: ["p-recursive-core"] });
    expect(summary.costLast30DaysUsd).toBeCloseTo(0.35);
    expect(summary.lastRun?.id).toBe(b.id);
    expect(listPlaybookSummaries({ projectIds: ["p-security-audit"] })).toHaveLength(0);

    expect(deletePlaybook(playbook.id)).toBe(true);
    expect(listPlaybookRuns(playbook.id)).toHaveLength(0);
    expect(deletePlaybook(playbook.id)).toBe(false);
  });
});

describe("template seeding", () => {
  it("skips when the project does not exist", () => {
    expect(getProjectById("p-recursive-factory")).toBeUndefined();
    expect(seedPlaybookTemplates()).toBe(0);
    expect(listPlaybooks()).toHaveLength(0);
  });

  it("creates the templates once; only the orchestrator and the reviewer are enabled; edits and deletions persist", () => {
    makeFactoryProject();
    expect(seedPlaybookTemplates()).toBe(PLAYBOOK_TEMPLATES.length);
    const playbooks = listPlaybooks({ projectIds: ["p-recursive-factory"] });
    expect(playbooks).toHaveLength(8);
    expect(playbooks.every((playbook) => playbook.agentId === undefined)).toBe(true);
    expect(playbooks.filter((playbook) => playbook.enabled).map((playbook) => playbook.name)).toEqual(["Daily Orchestrator", "Playbook Reviewer"]);

    const orchestrator = getPlaybook("pb-daily-orchestrator")!;
    expect(orchestrator.trigger).toEqual({ kind: "cron", cron: "0 7 * * *" });
    expect(orchestrator.budget.maxBudgetUsd).toBe(1);
    expect(getPlaybook("pb-log-monitor")).toMatchObject({ trigger: { cron: "0 */4 * * *" }, model: "haiku" });
    expect(getPlaybook("pb-deployment-check")?.trigger.cron).toBe("0 */6 * * *");
    expect(getPlaybook("pb-new-feature-runbook")).toMatchObject({ requiresInput: true, trigger: { kind: "manual" } });
    expect(getPlaybook("pb-improvement-runbook")?.trigger.kind).toBe("manual");

    const { projectId: _p, ...edit } = { ...playbookInput({ name: "My orchestrator", projectId: "p-recursive-factory" }) };
    updatePlaybook("pb-daily-orchestrator", edit);
    deletePlaybook("pb-log-monitor");
    expect(seedPlaybookTemplates()).toBe(0);
    expect(getPlaybook("pb-daily-orchestrator")?.name).toBe("My orchestrator");
    expect(getPlaybook("pb-log-monitor")).toBeUndefined();
  });
});

describe("attention inbox", () => {
  it("de-duplicates a playbook's open items by title, and keeps the text shown", () => {
    const first = createAttentionItem({ projectId: "p-recursive-core", severity: "info", title: "Disk filling", detail: "/srv/data 80%", sourcePlaybookId: "pb-1" });
    const again = createAttentionItem({ projectId: "p-recursive-core", severity: "warning", title: "disk Filling", detail: "/srv/data 95%", sourcePlaybookId: "pb-1" });
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(again.item).toMatchObject({ id: first.item.id, title: "Disk filling", severity: "warning", detail: "/srv/data 80%", history: [{ detail: "/srv/data 95%" }] });

    // A less severe repeat never lowers it; another playbook's finding is an item of its own (decision 0059).
    const lower = createAttentionItem({ projectId: "p-recursive-core", severity: "info", title: "Disk filling", detail: "/srv/data x", sourcePlaybookId: "pb-1" });
    expect(lower).toMatchObject({ created: false, item: { id: first.item.id, severity: "warning", detail: "/srv/data 80%" } });
    const reraised = createAttentionItem({ projectId: "p-recursive-core", severity: "info", title: "Disk filling", detail: "x", sourcePlaybookId: "pb-2" });
    expect(reraised.created).toBe(true);
    // Another project, or a resolved item, gets a new entry.
    expect(createAttentionItem({ projectId: "p-security-audit", severity: "info", title: "Disk filling", detail: "x", sourcePlaybookId: "pb-2" }).created).toBe(true);
    resolveAttentionItem(first.item.id, "acknowledged", "u-admin");
    expect(createAttentionItem({ projectId: "p-recursive-core", severity: "info", title: "Disk filling", detail: "x", sourcePlaybookId: "pb-1" }).created).toBe(true);
  });

  it("counts open items by membership; admins see every project", () => {
    createAttentionItem({ projectId: "p-recursive-core", severity: "info", title: "A", detail: "" });
    createAttentionItem({ projectId: "p-security-audit", severity: "info", title: "B", detail: "" });
    // u-standard is only a member of p-recursive-core; u-admin of both
    expect(countOpenAttentionForUser("u-standard")).toBe(1);
    expect(countOpenAttentionForUser("u-admin")).toBe(2);
    expect(listAttentionItemsForUser("u-power", "open").map((item) => item.title).sort()).toEqual(["A", "B"]);
    expect(countOpenAttentionForUser("u-missing")).toBe(0);

    const [item] = listAttentionItemsForUser("u-standard", "open");
    resolveAttentionItem(item.id, "dismissed", "u-standard");
    expect(countOpenAttentionForUser("u-standard")).toBe(0);
    expect(countOpenAttentionForUser("u-admin")).toBe(1);
  });
});

describe("improvement tasks from playbooks", () => {
  it("de-duplicates by title against open tasks only", () => {
    const task = createImprovementTaskFromPlaybook({ projectId: "p-recursive-core", runId: "pr-1", title: "Add retry", detail: "d", recommendation: "do it" });
    expect(task).toMatchObject({ status: "queued", projectId: "p-recursive-core", sourcePlaybookRunId: "pr-1", sourceSessionId: "playbook-run:pr-1" });
    expect(createImprovementTaskFromPlaybook({ projectId: "p-recursive-core", runId: "pr-2", title: " add RETRY ", detail: "d", recommendation: "r" })).toBeUndefined();
    // Other projects are independent
    expect(createImprovementTaskFromPlaybook({ projectId: "p-security-audit", runId: "pr-2", title: "Add retry", detail: "d", recommendation: "r" })).toBeDefined();
    expect(listImprovementTasks("queued").filter((candidate) => candidate.description === "Add retry")).toHaveLength(2);
  });
});

describe("cost ledger", () => {
  it("updates an entry in place and keeps it on its first day", () => {
    recordClaudeUsage({ id: "usage-rs-1", projectId: "p-recursive-core", source: "session", costUsd: 0.1 });
    const updated = recordClaudeUsage({ id: "usage-rs-1", projectId: "p-recursive-core", source: "session", costUsd: 0.4 });
    expect(listClaudeUsage("p-recursive-core", "2000-01-01T00:00:00.000Z")).toHaveLength(1);
    expect(updated.costUsd).toBe(0.4);
    expect(listClaudeUsage("p-recursive-core", "2999-01-01T00:00:00.000Z")).toHaveLength(0);
  });
});
