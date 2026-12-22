// The Security owner's first run in a repository without docs/security/: both routes to its starting documents,
// the brief the documentation session gets, and the first commit. The real per-project Unix users need root, so
// that permission layer is not covered here: git runs as the test user.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { createPlaybookRun, installOwnerTemplatesForProject, listImprovementTasks, listPlaybooks } from "@/lib/mock-db";
import { collectOwnedDocuments } from "@/lib/playbooks/collectors/owned-documents";
import { askOwner } from "@/lib/playbooks/consult";
import { describeDocChange } from "@/lib/playbooks/doc-change";
import { applyPlaybookReport } from "@/lib/playbooks/output";
import { reviewFinishedWork } from "@/lib/playbooks/owner-review";
import type { GitRunner } from "@/lib/playbooks/owner-review";
import { plannedSecurityWeakening } from "@/lib/playbooks/plan-owners";
import { parsePlaybookReport } from "@/lib/playbooks/schema";
import type { ImprovementTask, Project } from "@/lib/types";
import { PROJECT, clearQueuedTasks, executingSession } from "./autonomy-helpers";
import { makePlaybook } from "./playbooks-helpers";
import { makeTempDir } from "./temp";

// Contents avoid `word: value` lines, which redaction would rewrite.
const DOCUMENTS = [
  {
    path: "docs/security/policy.md",
    content: "# Security policy\n\nAgents must never push.\n\n```bash\nnpm test\n```\n\n### docs/security/not-a-real-file.md\n\n````\nA longer fence.\n````\n\n- item\n\n  ```\n  indented block\n  ```\n"
  },
  { path: "docs/security/threat-model.md", content: "# Threat model\n\nAgents can run any command except the denied ones.\n" },
  { path: "docs/security/host-safety-list.md", content: "# Host safety list\n\n- Never run `rm`.\n" },
  { path: "docs/security/change-log.md", content: "# Security change log\n" }
];
const PATHS = DOCUMENTS.map((doc) => doc.path);
const REASON = "The security documents do not exist yet.";
const OUTSIDE = { path: "lib/auth.ts", content: "evil" };
const PROPOSAL = { files: [...DOCUMENTS, OUTSIDE], reason: REASON };

/** Reads a brief the way Markdown does: a fence ends only at a line of at least as many backticks. */
function filesInBrief(brief: string): Map<string, string> {
  const files = new Map<string, string>();
  const lines = brief.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const path = /^### (.+)$/.exec(lines[i])?.[1];
    const fence = /^(`{3,})/.exec(lines[i + 2] ?? "")?.[1];
    if (!path || !fence) continue;
    const body: string[] = [];
    for (i += 3; i < lines.length; i += 1) {
      const closing = /^ {0,3}(`{3,})\s*$/.exec(lines[i])?.[1];
      if (closing && closing.length >= fence.length) break;
      body.push(lines[i]);
    }
    files.set(path, body.join("\n"));
  }
  return files;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }
  });
}

/** A session worktree, on its own branch, of a repository that has no docs/security/. */
function sessionWorktree(): string {
  const root = makeTempDir("rf-bootstrap-");
  const repo = join(root, "repo");
  const worktree = join(root, "session");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "# App\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  git(repo, "branch", "rf/integration");
  git(repo, "worktree", "add", "-q", "-b", "rf/session-test", worktree, "rf/integration");
  return worktree;
}

function securityOwner() {
  installOwnerTemplatesForProject(PROJECT, { enableSchedules: false });
  return listPlaybooks({ projectIds: [PROJECT] }).find((playbook) => playbook.name === "Security")!;
}

const documentationTasks = () => listImprovementTasks().filter((task) => task.type === "documentation_update" && task.status === "queued");

function expectStartingDocumentsTask(task: ImprovementTask, ownerId: string) {
  expect(task).toMatchObject({ ownerApproved: true, ownerPlaybookId: ownerId, labels: ["security"] });
  expect(task.docChange?.files.map((file) => file.path)).toEqual(PATHS);
  const written = filesInBrief(task.proposedChange);
  expect([...written.keys()]).toEqual(PATHS);
  for (const doc of DOCUMENTS) expect(written.get(doc.path)?.trimEnd()).toBe(doc.content.trimEnd());
}

beforeEach(() => clearQueuedTasks());

describe("the Security owner's starting documents", () => {
  it("asks for a bootstrap when docs/security/ does not exist", () => {
    const owner = securityOwner();
    const worktree = sessionWorktree();
    const text = collectOwnedDocuments({ project: { id: PROJECT } as Project, playbook: owner, now: new Date(), repoRoot: worktree });
    expect(text).toContain("NO OWNED DOCUMENT EXISTS YET");
  });

  it("queues one documentation task with all four documents from a consult", async () => {
    const owner = securityOwner();
    const result = await askOwner(PROJECT, owner.id, "Please write your documents.", { type: "system" }, {
      repoRoot: sessionWorktree(),
      oneShot: async () => ({ ok: true, text: JSON.stringify({ answer: "Proposed.", sources: [], confidence: "high", proposedDocChange: PROPOSAL }) })
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.run.owner?.rejectedPaths).toEqual(["lib/auth.ts"]);
    expect(documentationTasks()).toHaveLength(1);
    expectStartingDocumentsTask(documentationTasks()[0], owner.id);
  });

  it("queues one documentation task with all four documents from a scheduled report", () => {
    const owner = securityOwner();
    const report = parsePlaybookReport(JSON.stringify({ summary: "First run.", health: "ok", findings: [], proposedDocChange: PROPOSAL }), owner)!;
    const run = createPlaybookRun({ playbookId: owner.id, trigger: "schedule" })!;
    expect(applyPlaybookReport(owner, run, report).improvementTasks).toBe(1);
    expect(documentationTasks()).toHaveLength(1);
    expectStartingDocumentsTask(documentationTasks()[0], owner.id);
  });

  it("takes nothing from a playbook that is not an owner, or from outside docs/security/", () => {
    const owner = securityOwner();
    const plain = makePlaybook({ projectId: PROJECT, name: `Not an owner ${Date.now()}` });
    const raw = (files: unknown[]) => JSON.stringify({ summary: "s", health: "ok", findings: [], proposedDocChange: { files, reason: REASON } });
    expect(parsePlaybookReport(raw(DOCUMENTS), plain)?.proposedDocChange).toBeUndefined();
    expect(parsePlaybookReport(raw([OUTSIDE, { path: "docs/security/../architecture/a.md", content: "x" }]), owner)?.proposedDocChange).toBeUndefined();
  });

  it("can be committed in a session worktree and passes the ownership rules as new documents", async () => {
    securityOwner();
    const worktree = sessionWorktree();
    const task = { docChange: { files: DOCUMENTS, reason: REASON } } as unknown as ImprovementTask;
    expect(plannedSecurityWeakening([task], worktree)).toEqual([]);

    for (const doc of DOCUMENTS) {
      expect(existsSync(join(worktree, doc.path))).toBe(false);
      mkdirSync(dirname(join(worktree, doc.path)), { recursive: true });
      writeFileSync(join(worktree, doc.path), doc.content);
    }
    git(worktree, "add", "-A");
    git(worktree, "commit", "-q", "-m", "Add the security documents");
    expect(git(worktree, "status", "--porcelain")).toBe("");

    const runner: GitRunner = async ({ args }) => ({ status: 0, stdout: git(worktree, ...args), stderr: "" }) as Awaited<ReturnType<GitRunner>>;
    const gate = await reviewFinishedWork(executingSession().id, runner, {
      repoRoot: worktree,
      oneShot: async () => ({ ok: true, text: JSON.stringify({ decision: "approve", summary: "These are my documents." }) })
    });
    expect(gate.status).toBe("approved");
    if (gate.status !== "approved") return;
    expect([...(gate.files ?? [])].sort()).toEqual([...PATHS].sort());
    expect(gate.decisions.map((decision) => decision.weakens)).toEqual([undefined]);
  });

  it("uses a fence longer than any backtick run, for a unified diff too", () => {
    const unifiedDiff = "@@ -1,3 +1,4 @@\n ```\n code\n ```\n+more";
    const brief = describeDocChange({ reason: REASON, files: [{ path: "docs/security/policy.md", unifiedDiff }] });
    expect(filesInBrief(brief).get("docs/security/policy.md")).toBe(unifiedDiff);
  });
});
