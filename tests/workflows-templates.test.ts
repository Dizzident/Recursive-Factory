import { beforeEach, describe, expect, it, vi } from "vitest";

import { answerDecision } from "@/lib/autonomy/decisions";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { getImprovementTask, listAttentionItems, listImprovementTasks, listPlaybooks, patchImprovementTask, setPlaybookEnabled } from "@/lib/mock-db";
import { COLLECTORS } from "@/lib/playbooks/collectors";
import type { WorkflowDeps } from "@/lib/workflows/deps";
import { getDefinition, getRun, saveDefinition } from "@/lib/workflows/store";
import { startFromTrigger } from "@/lib/workflows/triggers";
import { tickWorkflows } from "@/lib/workflows/controller";
import { makeFactoryProject } from "./playbooks-helpers";
import { drive } from "./workflows-helpers";

const FACTORY = "p-recursive-factory";
const admin = { id: "u-admin", role: "admin" as const };
const collectors = Object.fromEntries(Object.keys(COLLECTORS).map((id) => [id, () => "data"]));

/** Answers every kind of run: playbook reports, owner consults and owner verdicts. */
function claude(options: { health?: "ok" | "failing"; verdict?: string; confidence?: string } = {}) {
  return async (input: ClaudeOneShotInput) => {
    const schema = JSON.stringify(input.jsonSchema ?? {});
    const text = schema.includes('"decision"')
      ? { decision: options.verdict ?? "approve", summary: "Reviewed.", reasons: ["Fix it"] }
      : schema.includes('"confidence"')
        ? { answer: "Change lib/dispatch.", sources: [], confidence: options.confidence ?? "high" }
        : { summary: "Checked.", health: options.health ?? "ok", findings: [] };
    return { ok: true as const, text: JSON.stringify(text), costUsd: 0.01 };
  };
}

const depsFor = (options: Parameters<typeof claude>[0] = {}): WorkflowDeps => ({
  playbook: { oneShot: claude(options), collectors },
  owner: { oneShot: claude(options), collectors, repoRoot: "/nonexistent" },
  journeys: () => "# Journeys\n- A member signs in."
});

function begin(templateKey: string, deps: WorkflowDeps, text = "Something about lib/dispatch") {
  const saved = saveDefinition({ ...getDefinition(FACTORY, templateKey)!, enabled: true }, "test", "on");
  if (!saved.ok) throw new Error(saved.errors.join(" "));
  return startFromTrigger(saved.value, "manual", `${templateKey}-1`, { text }, deps)!;
}

const openDecisions = () => listAttentionItems({ status: "open" }).filter((item) => item.kind === "decision");

async function answer(optionId: string, deps: WorkflowDeps, runId: string) {
  const [decision] = openDecisions();
  await answerDecision({ itemId: decision.id, user: admin, optionId, text: "Like this" });
  return drive(runId, deps);
}

beforeEach(async () => {
  const { seedPlaybookTemplates, installOwnerTemplatesForProject } = await import("@/lib/mock-db");
  makeFactoryProject();
  seedPlaybookTemplates();
  installOwnerTemplatesForProject(FACTORY, { enableSchedules: false });
  for (const playbook of listPlaybooks({ projectIds: [FACTORY] })) setPlaybookEnabled(playbook.id, true);
});

describe("release", () => {
  it("asks for the merge and the deploy, checks afterwards and completes", async () => {
    const deps = depsFor();
    let run = await drive(begin("release", deps).id, deps);
    expect(run.states.qa_journeys.status).toBe("skipped");
    expect(run.status).toBe("waiting");
    expect(openDecisions()[0].title).toMatch(/Merge/);
    run = await answer("done", deps, run.id);
    expect(openDecisions()[0].title).toMatch(/Deploy/);
    run = await answer("done", deps, run.id);
    expect(run.states.post_deploy.outcome).toBe("pass");
    expect(run.status).toBe("completed");
  });

  it("stops before the merge when a review asks for changes", async () => {
    const deps = depsFor({ verdict: "request_changes" });
    const run = await drive(begin("release", deps).id, deps);
    expect(run.states.merge).toMatchObject({ status: "skipped", skip: "blocked" });
    expect(openDecisions()).toHaveLength(0);
    expect(run.status).toBe("failed");
  });

  it("asks for a rollback when the post-deploy check fails", async () => {
    const deps = depsFor({ health: "failing" });
    let run = await drive(begin("release", deps).id, deps);
    run = await answer("done", deps, run.id);
    run = await answer("done", deps, run.id);
    expect(openDecisions()[0].title).toMatch(/Roll back/);
    run = await answer("done", deps, run.id);
    expect(run.status).toBe("failed");
  });
});

describe("work-producing workflows", () => {
  it("incident queues a top-priority fix and waits until it is delivered", async () => {
    const deps = depsFor();
    let run = await drive(begin("incident", deps, "Sign-in token leak").id, deps);
    expect(run.states.security.outcome).toBe("pass");
    const [taskId] = run.states.fix.data!.taskIds as string[];
    expect(getImprovementTask(taskId)).toMatchObject({ priority: 100, status: "queued" });
    expect(run.states.verify.status).toBe("running");
    patchImprovementTask(taskId, { status: "deployed" });
    await tickWorkflows(deps);
    run = getRun(run.id)!;
    expect(run.states.policy.status).toBe("skipped");
    expect(run.status).toBe("completed");
  });

  it("new feature asks only when the design is unsure", async () => {
    const sure = depsFor();
    const first = await drive(begin("new-feature", sure).id, sure);
    expect(first.states.clarify.status).toBe("skipped");
    expect(listImprovementTasks("queued").some((task) => task.projectId === FACTORY)).toBe(true);

    const unsure = depsFor({ confidence: "low" });
    const definition = getDefinition(FACTORY, "new-feature")!;
    const second = await drive(startFromTrigger(definition, "manual", "two", { text: "Do the thing" }, unsure)!.id, unsure);
    expect(second.status).toBe("waiting");
    const done = await answer("answer", unsure, second.id);
    expect(done.states.clarify.outcome).toBe("pass");
  });

  it("feedback to work consults the Architect and asks for dispatch", async () => {
    const deps = depsFor();
    const run = await drive(begin("feedback-to-work", deps).id, deps);
    expect(run.states.consult.outcome).toBe("pass");
    expect(run.status).toBe("completed");
  });

  it("process improvement runs on a manual start and skips a small backlog otherwise", async () => {
    const deps = depsFor();
    const manual = await drive(begin("process-improvement", deps).id, deps);
    expect(manual.status).toBe("completed");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 60_000);
    const scheduled = startFromTrigger(getDefinition(FACTORY, "process-improvement")!, "cron", "weekly", {}, deps)!;
    vi.useRealTimers();
    expect((await drive(scheduled.id, deps)).states.backlog.outcome).toBe("failed");
  });
});
