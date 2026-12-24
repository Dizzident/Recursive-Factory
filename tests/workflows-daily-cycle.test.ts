import { beforeEach, describe, expect, it } from "vitest";

import { waitForBackgroundJobsForTests } from "@/lib/claude/background-jobs";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { installOwnerTemplatesForProject, listPlaybookRuns, listPlaybooks, seedPlaybookTemplates, setPlaybookEnabled, updatePlaybookRun } from "@/lib/mock-db";
import { COLLECTORS } from "@/lib/playbooks/collectors";
import { syncPlaybookSchedules } from "@/lib/playbooks/schedule";
import { listRegisteredJobKeys } from "@/lib/scheduler";
import type { WorkflowDeps } from "@/lib/workflows/deps";
import { installWorkflowTemplates } from "@/lib/workflows/resume";
import { syncWorkflowSchedules } from "@/lib/workflows/schedule";
import { getDefinition } from "@/lib/workflows/store";
import { listThread } from "@/lib/workflows/thread";
import { startFromTrigger } from "@/lib/workflows/triggers";
import { tickWorkflows } from "@/lib/workflows/controller";
import { makeFactoryProject } from "./playbooks-helpers";
import { drive } from "./workflows-helpers";

const FACTORY = "p-recursive-factory";
const collectors = Object.fromEntries(Object.keys(COLLECTORS).filter((id) => id !== "playbook_runs" && id !== "playbook_review").map((id) => [id, () => "data"]));

function claude(seen: ClaudeOneShotInput[], fail: RegExp = /never-matches/) {
  return async (input: ClaudeOneShotInput) => {
    seen.push(input);
    if (fail.test(input.prompt.split("\n")[0])) return { ok: false as const, code: "claude_error" as const, reason: "down" };
    return { ok: true as const, text: JSON.stringify({ summary: "All good.", health: "ok", findings: [] }), costUsd: 0.01 };
  };
}

const byKey = (key: string) => listPlaybooks({ projectIds: [FACTORY] }).find((playbook) => playbook.templateKey === key)!;

beforeEach(() => {
  makeFactoryProject();
  seedPlaybookTemplates();
  installOwnerTemplatesForProject(FACTORY, { enableSchedules: true });
  for (const playbook of listPlaybooks({ projectIds: [FACTORY] })) setPlaybookEnabled(playbook.id, true);
  installWorkflowTemplates();
});

function begin(deps: WorkflowDeps) {
  return startFromTrigger(getDefinition(FACTORY, "daily-cycle")!, "cron", "cron:today", {}, deps)!;
}

describe("the daily cycle", () => {
  it("runs the reviewer and then the orchestrator only after every input finished, naming the missing ones", async () => {
    setPlaybookEnabled(byKey("cost-monitor").id, false);
    const seen: ClaudeOneShotInput[] = [];
    const deps = { playbook: { oneShot: claude(seen, /Triage the new feedback/), collectors } };
    const run = await drive(begin(deps).id, deps);

    expect(run.status).toBe("completed");
    expect(run.states.cost_monitor).toMatchObject({ status: "skipped", skip: "unavailable" });
    expect(run.states.feedback_triage.outcome).toBe("failed");
    expect(run.states.team_manager).toMatchObject({ status: "done", outcome: "pass" });
    expect(seen).toHaveLength(6);
    const [reviewer, digest] = seen.slice(-2);
    expect(reviewer.prompt).toContain("Grade today's runs first");
    expect(digest.prompt).toMatch(/Produce today's digest/);
    expect(digest.prompt).toContain("MISSING Cost Monitor");
    expect(digest.prompt).toContain("MISSING Feedback Triage");
    expect(digest.prompt).toContain("This workflow run so far");
    expect(listThread(run.id).some((message) => message.kind === "note" && message.summary.startsWith("All inputs are in"))).toBe(true);
    expect(listPlaybookRuns(byKey("daily-orchestrator").id)).toHaveLength(1);
  });

  it("attaches to the step's playbook run after a restart, and re-runs an orphaned one once", async () => {
    const seen: ClaudeOneShotInput[] = [];
    const deps = { playbook: { oneShot: claude(seen), collectors } };
    const run = begin(deps);
    await new Promise((resolve) => setImmediate(resolve));
    await waitForBackgroundJobsForTests();
    const [first] = listPlaybookRuns(byKey("log-monitor").id);
    updatePlaybookRun(first.id, { status: "failed", report: undefined, error: "The application restarted while this run was in progress." });
    await tickWorkflows(deps);
    const done = await drive(run.id, deps);
    expect(done.states.log_monitor.outcome).toBe("pass");
    expect(listPlaybookRuns(byKey("log-monitor").id)).toHaveLength(2);
    expect(listPlaybookRuns(byKey("cost-monitor").id)).toHaveLength(1);
  });

  it("replaces the members' daily crons while active, and gives them back when it is not", () => {
    syncWorkflowSchedules();
    syncPlaybookSchedules();
    const scheduled = (key: string) => listRegisteredJobKeys().includes(`playbook:${byKey(key).id}`);
    expect([scheduled("daily-orchestrator"), scheduled("playbook-reviewer"), scheduled("feedback-triage"), scheduled("log-monitor"), scheduled("deployment-check")]).toEqual([false, false, false, true, true]);

    setPlaybookEnabled(byKey("daily-orchestrator").id, false);
    syncPlaybookSchedules();
    expect(scheduled("playbook-reviewer")).toBe(true);
    expect(startFromTrigger(getDefinition(FACTORY, "daily-cycle")!, "cron", "cron:other")).toBeUndefined();
  });
});
