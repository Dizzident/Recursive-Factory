import { afterEach, describe, expect, it, vi } from "vitest";

import type { ClaudeOneShotInput, ClaudeOneShotResult } from "@/lib/claude/one-shot";
import {
  buildInvestigationPrompt,
  failInterruptedInvestigations,
  locateFinding,
  normalizeFindingPath,
  parseInvestigationResponse,
  runInvestigation
} from "@/lib/claude/investigation";
import { createInvestigation, getInvestigation } from "@/lib/mock-db";
import type { ProjectRepository } from "@/lib/types";

function repository(overrides: Partial<ProjectRepository>): ProjectRepository {
  return {
    id: "r",
    projectId: "p-1",
    repositoryType: "module",
    name: "repo",
    description: "",
    githubOrg: "org",
    githubRepoName: "repo",
    githubRepoId: "1",
    githubUrl: "https://github.com/org/repo",
    defaultBranch: "main",
    submodulePath: null,
    status: "active",
    fileCount: 0,
    linesOfCode: 0,
    lastCommit: "",
    createdAt: "",
    updatedAt: "",
    ...overrides
  };
}

const repositories = [
  repository({ id: "parent", repositoryType: "parent", name: "core-parent", githubUrl: "https://github.com/org/core-parent/" }),
  repository({ id: "auth", name: "auth-service", githubUrl: "https://github.com/org/auth-service", submodulePath: "auth" }),
  repository({ id: "auth-v2", name: "auth-v2", githubUrl: "https://github.com/org/auth-v2", submodulePath: "auth/v2", defaultBranch: "develop" })
];

const report = {
  summary: "Tokens are validated in two places.",
  findings: [
    { filePath: "./auth/src/token.ts", line: 18, snippet: "if (!token) throw", insight: "Primary validation" },
    { filePath: "/srv/code/p-1/repo/auth/v2/jwt file.ts", line: "4", snippet: "verify()", insight: "Newer path" },
    { filePath: "docs/security.md", line: null, snippet: "", insight: "Docs" },
    { filePath: "../../etc/passwd", line: 1, snippet: "x" },
    { filePath: "/etc/shadow", line: 1, snippet: "x" }
  ]
};

function runnerReturning(result: ClaudeOneShotResult) {
  return vi.fn(async (_input: ClaudeOneShotInput) => result);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("buildInvestigationPrompt", () => {
  it("limits parent-only scope to the parent repository", () => {
    const prompt = buildInvestigationPrompt({ projectName: "Core", query: "Find auth flaws", scope: "parent_repo", repositories });
    expect(prompt).toContain("PARENT REPOSITORY ONLY");
    expect(prompt).toContain("- auth (auth-service)");
    expect(prompt).toContain("Find auth flaws");
  });

  it("includes every service for all-services scope", () => {
    expect(buildInvestigationPrompt({ projectName: "Core", query: "q", scope: "all_services", repositories })).toContain("ALL SERVICES");
  });
});

describe("finding paths and links", () => {
  it("normalizes checkout-absolute paths and rejects escapes", () => {
    expect(normalizeFindingPath("/srv/code/p-1/repo/auth/a.ts", "p-1")).toBe("auth/a.ts");
    expect(normalizeFindingPath("./docs/x.md", "p-1")).toBe("docs/x.md");
    expect(normalizeFindingPath("../secret", "p-1")).toBeUndefined();
    expect(normalizeFindingPath("/etc/passwd", "p-1")).toBeUndefined();
  });

  it("links to the deepest owning submodule, or the parent repository", () => {
    expect(locateFinding("auth/v2/jwt file.ts", 4, repositories)).toEqual({
      service: "auth-v2",
      githubUrl: "https://github.com/org/auth-v2/blob/develop/jwt%20file.ts#L4"
    });
    expect(locateFinding("auth/src/token.ts", undefined, repositories)).toEqual({
      service: "auth-service",
      githubUrl: "https://github.com/org/auth-service/blob/main/src/token.ts"
    });
    expect(locateFinding("authority/x.ts", 1, repositories).service).toBe("parent-repo");
    expect(locateFinding("docs/security.md", undefined, repositories).githubUrl).toBe("https://github.com/org/core-parent/blob/main/docs/security.md");
  });
});

describe("parseInvestigationResponse", () => {
  it("keeps valid findings, drops unsafe paths, and parses line numbers", () => {
    const parsed = parseInvestigationResponse(JSON.stringify(report), { projectId: "p-1", repositories });
    expect(parsed?.summary).toBe(report.summary);
    expect(parsed?.items.map((item) => item.filePath)).toEqual(["auth/src/token.ts", "auth/v2/jwt file.ts", "docs/security.md"]);
    expect(parsed?.items[1]).toMatchObject({ line: 4, service: "auth-v2" });
    expect(parsed?.items[2].line).toBeUndefined();
  });

  it("requires a summary", () => {
    expect(parseInvestigationResponse(JSON.stringify({ findings: [] }), { projectId: "p-1", repositories })).toBeUndefined();
  });
});

describe("runInvestigation", () => {
  function newInvestigation() {
    return createInvestigation({ projectId: "p-recursive-core", userId: "u-admin", query: "Find TODOs", scope: "all_services" }).id;
  }

  it("checks out the parent repository, then stores Claude's report", async () => {
    const id = newInvestigation();
    const checkout = vi.fn(() => true);
    const runner = runnerReturning({ ok: true, text: JSON.stringify({ summary: "Two TODOs.", findings: [] }) });

    await runInvestigation(id, { checkout, runner });

    expect(checkout).toHaveBeenCalledWith({ projectId: "p-recursive-core", userId: "u-admin" });
    expect(runner).toHaveBeenCalledWith(expect.objectContaining({ projectId: "p-recursive-core", maxTurns: 30 }));
    expect(getInvestigation(id)).toMatchObject({ status: "completed", summary: "Two TODOs.", items: [] });
  });

  it("fails clearly without calling Claude when there is no checkout at all", async () => {
    const id = newInvestigation();
    const runner = runnerReturning({ ok: true, text: "{}" });

    await runInvestigation(id, { checkout: () => false, hasCheckoutContent: () => false, runner });

    expect(runner).not.toHaveBeenCalled();
    expect(getInvestigation(id)?.error).toContain("could not be checked out");
  });

  it("falls back to an existing checkout when the sync fails", async () => {
    const id = newInvestigation();
    const runner = runnerReturning({ ok: true, text: JSON.stringify({ summary: "Stale but fine.", findings: [] }) });

    await runInvestigation(id, { checkout: () => false, hasCheckoutContent: () => true, runner });

    expect(getInvestigation(id)?.status).toBe("completed");
  });

  it("records Claude failures", async () => {
    const id = newInvestigation();
    await runInvestigation(id, { checkout: () => true, runner: runnerReturning({ ok: false, code: "timeout", reason: "Too slow" }) });
    expect(getInvestigation(id)).toMatchObject({ status: "failed", error: "Too slow", errorCode: "timeout" });
  });
});

describe("failInterruptedInvestigations", () => {
  it("fails only investigations orphaned by a restart", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2000-01-01T00:00:00Z"));
    const orphaned = createInvestigation({ projectId: "p-recursive-core", userId: "u-admin", query: "old", scope: "parent_repo" });
    vi.useRealTimers();
    const current = createInvestigation({ projectId: "p-recursive-core", userId: "u-admin", query: "new", scope: "parent_repo" });

    expect(failInterruptedInvestigations()).toBe(1);
    expect(getInvestigation(orphaned.id)?.status).toBe("failed");
    expect(getInvestigation(current.id)?.status).toBe("running");
  });
});
