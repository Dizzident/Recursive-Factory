import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import { waitForBackgroundJobsForTests } from "@/lib/claude/background-jobs";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { getPlaybookRun, installOwnerTemplatesForProject, listImprovementTasks, listPlaybooks, listUsers } from "@/lib/mock-db";
import { askOwner, listConsults, startConsult } from "@/lib/playbooks/consult";
import { runCollectors } from "@/lib/playbooks/collectors";
import { collectOwnedDocuments } from "@/lib/playbooks/collectors/owned-documents";
import { failureCount } from "@/lib/autonomy/guards";
import { decideTaskDispatch, presetRules } from "@/lib/autonomy/policy";
import { parseConsultAnswer } from "@/lib/playbooks/owner-run";
import { makeFactoryProject } from "./playbooks-helpers";

const scratch: string[] = [];
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};
afterAll(() => scratch.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function setup() {
  const project = makeFactoryProject();
  installOwnerTemplatesForProject(project.id, { enableSchedules: false });
  const architect = listPlaybooks({ projectIds: [project.id] }).find((p) => p.name === "Architect")!;
  const repoRoot = tempDir("rf-owner-");
  mkdirSync(join(repoRoot, "docs/architecture"), { recursive: true });
  writeFileSync(join(repoRoot, "docs/architecture/overview.md"), "# Overview\nThe scheduler lives in lib/scheduler.ts. api_key = \"sk-ant-abcdefghijklmnop\"\n");
  return { project, architect, repoRoot };
}

const ANSWER = {
  answer: "Jobs are registered in lib/scheduler.ts.",
  sources: [{ kind: "document", path: "docs/architecture/overview.md" }, { kind: "code", path: "lib/scheduler.ts" }],
  confidence: "high",
  proposedDocChange: {
    files: [
      { path: "docs/architecture/overview.md", content: "# Overview\nUpdated.\n" },
      { path: "lib/scheduler.ts", content: "evil" },
      { path: "docs/architecture/../../etc/passwd", content: "evil" }
    ],
    reason: "The overview misses the autopilot jobs."
  }
};

describe("owned documents collector", () => {
  it("loads the owner's files redacted, and says when none exist", () => {
    const { architect, project, repoRoot } = setup();
    const text = collectOwnedDocuments({ project, playbook: architect, now: new Date(), repoRoot });
    expect(text).toContain("### docs/architecture/overview.md");
    expect(text).toContain("lib/scheduler.ts");
    expect(text).not.toContain("sk-ant-abcdefghijklmnop");
    const empty = tempDir("rf-owner-empty-");
    expect(collectOwnedDocuments({ project, playbook: architect, now: new Date(), repoRoot: empty })).toContain("NO OWNED DOCUMENT EXISTS YET");
  });

  it("is ordered before every other collector and is capped", async () => {
    const { architect, project, repoRoot } = setup();
    const order: string[] = [];
    await runCollectors(architect.collectors, { project, playbook: architect, now: new Date(), repoRoot }, {
      sessions: () => { order.push("sessions"); return "s"; },
      improvement_queue: () => { order.push("queue"); return "q"; }
    });
    expect(architect.collectors[0]).toBe("owned_documents");
    expect(order).toEqual(["sessions", "queue"]);
    writeFileSync(join(repoRoot, "docs/architecture/big.md"), "x".repeat(55_000));
    const out = await runCollectors(["owned_documents"], { project, playbook: architect, now: new Date(), repoRoot });
    expect(out.owned_documents.length).toBeLessThan(41_000);
  }, 120_000); // Reads real documents from disk: under a busy machine it took over 5 s (s-1226 failed its checks on this).
});

describe("consult", () => {
  it("reads documents first, returns a structured answer and creates an owner-approved documentation task", async () => {
    const { architect, project, repoRoot } = setup();
    const calls: ClaudeOneShotInput[] = [];
    const oneShot = vi.fn(async (input: ClaudeOneShotInput) => {
      calls.push(input);
      return { ok: true as const, text: JSON.stringify(ANSWER), costUsd: 0.1 };
    });
    const result = await askOwner(project.id, architect.id, "Where are jobs registered?", { type: "planner" }, { oneShot, repoRoot });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.answer.confidence).toBe("high");
    expect(result.answer.sources).toHaveLength(2);
    // documents are the first thing in the prompt, before the question
    const prompt = calls[0].prompt;
    expect(prompt.indexOf("Your documents")).toBeLessThan(prompt.indexOf("Question for you"));
    expect(prompt).toContain("overview.md");
    expect(prompt).not.toContain("sk-ant-abcdefghijklmnop");
    expect(calls[0].jsonSchema).toMatchObject({ required: ["answer", "sources", "confidence"] });
    expect(calls[0].systemPrompt).toContain("read-only");

    // only the file inside ownedPaths survives
    expect(result.answer.proposedDocChange?.files.map((f) => f.path)).toEqual(["docs/architecture/overview.md"]);
    const stored = getPlaybookRun(result.run.id)!;
    expect(stored.owner?.rejectedPaths).toEqual(["lib/scheduler.ts", "docs/architecture/../../etc/passwd"]);
    expect(stored.owner?.answer?.answer).toContain("scheduler");
    const task = listImprovementTasks().find((t) => t.id === stored.owner?.documentationTaskId)!;
    expect(task).toMatchObject({ type: "documentation_update", ownerApproved: true, ownerPlaybookId: architect.id, status: "queued", labels: ["architecture"] });
    expect(task.proposedChange).toContain("Updated.");
    // the dispatcher gate lets an owner-approved task through even under Guided, unless a hard stop applies
    expect(decideTaskDispatch(presetRules("guided"), { type: task.type, priority: 0, ownerApproved: true }).outcome).toBe("auto");
    expect(decideTaskDispatch(presetRules("guided"), { type: task.type, priority: 0 }).outcome).toBe("ask");
    expect(decideTaskDispatch(presetRules("guided"), { type: task.type, priority: 0, ownerApproved: true }, { hardStops: ["credentials"] }).outcome).toBe("ask");
  });

  it("does not create a task when nothing changes, and fails cleanly on bad output", async () => {
    const { architect, project, repoRoot } = setup();
    const noChange = await askOwner(project.id, architect.id, "q", { type: "system" }, { oneShot: async () => ({ ok: true, text: JSON.stringify({ ...ANSWER, proposedDocChange: undefined }) }), repoRoot });
    expect(noChange.ok).toBe(true);
    expect(listImprovementTasks().filter((t) => t.type === "documentation_update")).toHaveLength(0);
    const bad = await askOwner(project.id, architect.id, "q", { type: "system" }, { oneShot: async () => ({ ok: true, text: "not json" }), repoRoot });
    expect(bad).toMatchObject({ ok: false, reason: "failed" });
    expect(failureCount("playbook", architect.id)).toBe(1);
    const down = await askOwner(project.id, architect.id, "q", { type: "system" }, { oneShot: async () => ({ ok: false, code: "auth_unavailable", reason: "no login" }), repoRoot });
    expect(down).toMatchObject({ ok: false, reason: "failed" });
    // A login that is missing or was refused is not the owner's failure, so it does not bring the question about one that keeps failing nearer.
    expect(failureCount("playbook", architect.id)).toBe(1);
  });

  it("enforces project access and valid owners, and queues user questions in the background", async () => {
    const { architect, project, repoRoot } = setup();
    const outsider = listUsers().find((u) => u.role === "standard")!;
    expect(await askOwner(project.id, architect.id, "q", { type: "user", id: outsider.id })).toMatchObject({ ok: false, reason: "forbidden" });
    expect(await askOwner(project.id, "pb-missing", "q", { type: "system" })).toMatchObject({ ok: false, reason: "not_found" });
    expect(await askOwner(project.id, architect.id, "   ", { type: "system" })).toMatchObject({ ok: false, reason: "empty_question" });
    const admin = listUsers().find((u) => u.role === "admin")!;
    const oneShot = async () => ({ ok: true as const, text: JSON.stringify(ANSWER) });
    const started = startConsult(project.id, architect.id, "Where?", { type: "user", id: admin.id }, { oneShot, repoRoot });
    expect(started.ok).toBe(true);
    await waitForBackgroundJobsForTests();
    const consults = listConsults(project.id);
    expect(consults).toHaveLength(1);
    expect(consults[0].run.status).toBe("completed");
    expect(consults[0].run.owner?.answer?.confidence).toBe("high");
  });

  it("redacts a proposed document change and can leave it untasked", async () => {
    const { architect, project, repoRoot } = setup();
    const secret = "sk-ant-abcdefghijklmnopqrstuvwx";
    const proposed = { files: [{ path: "docs/architecture/overview.md", unifiedDiff: `+token ${secret}` }], reason: `saw ${secret}` };
    const oneShot = async () => ({ ok: true as const, text: JSON.stringify({ ...ANSWER, proposedDocChange: proposed }) });
    const result = await askOwner(project.id, architect.id, "q", { type: "planner" }, { oneShot, repoRoot, skipDocumentationTask: true });
    expect(result.ok && JSON.stringify(result.answer)).not.toContain(secret);
    expect(result.ok && result.answer.proposedDocChange?.files).toHaveLength(1);
    expect(listImprovementTasks().filter((task) => task.type === "documentation_update")).toHaveLength(0);
  });

  it("parses answers defensively", () => {
    expect(parseConsultAnswer("nope", { ownedPaths: ["docs/**"] }).answer).toBeUndefined();
    const parsed = parseConsultAnswer(JSON.stringify({ answer: "a", confidence: "weird", sources: [{ path: "x" }, {}] }), { ownedPaths: ["docs/**"] });
    expect(parsed.answer).toEqual({ answer: "a", confidence: "low", sources: [{ kind: "document", path: "x" }] });
  });
});

describe("the code an owner reads", () => {
  it("is the reviewed session's worktree, else the integration worktree, else the default checkout", async () => {
    const { ownerCodeRoot } = await import("@/lib/playbooks/owner-run");
    const { createSession, getSystemSettings, patchSession } = await import("@/lib/mock-db");
    const root = getSystemSettings().sourceCodeRoot;
    const projectId = `p-owner-root-${Date.now()}`;
    expect(ownerCodeRoot(projectId)).toBeUndefined();
    const integration = join(root, projectId, "integration");
    mkdirSync(join(integration, ".git"), { recursive: true });
    expect(ownerCodeRoot(projectId)).toBe(integration);
    const worktree = tempDir("rf-owner-wt-");
    writeFileSync(join(worktree, ".git"), "gitdir: elsewhere\n");
    const session = createSession({ projectId: "p-recursive-factory", userId: "u-admin", initialPrompt: "x" });
    patchSession(session.id, { worktreePath: worktree });
    expect(ownerCodeRoot(projectId, session.id)).toBe(worktree);
    // A session whose worktree is gone falls back to the integration worktree.
    patchSession(session.id, { worktreePath: join(worktree, "gone") });
    expect(ownerCodeRoot(projectId, session.id)).toBe(integration);
  });
});
