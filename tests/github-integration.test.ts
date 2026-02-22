import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  checkoutProjectRepositories,
  completeProjectInitialization,
  connectGithubForUser,
  connectGithubForUserOrg,
  createModuleRepository,
  createProject,
  listRepositoryGeneratedFiles,
  listGithubOrganizationsForUser,
  initializeProjectWithGithub,
  getParentRepositoryByProjectId,
  listServiceRepositories,
  submitProjectKickoff,
  updateParentRepositoryGuideContent
} from "@/lib/mock-db";

describe("github integration", () => {
  it("creates a parent repository for each new project", () => {
    const project = createProject({
      name: "Integration Test Project",
      description: "Project used for repository provisioning tests",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });

    const parent = getParentRepositoryByProjectId(project.id);
    expect(parent).toBeTruthy();
    expect(parent?.githubRepoName).toBe("integration-test-project-parent");
    expect(parent?.agentsMdContent).toBe(parent?.claudeMdContent);
  });

  it("requires stored GitHub authorization for transactional project initialization", async () => {
    const denied = await initializeProjectWithGithub({
      name: "Unauthorized Init",
      description: "Should require auth",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });
    expect(denied.ok).toBe(false);
    if (denied.ok) {
      return;
    }
    expect(denied.error).toBe("github_not_connected");

    connectGithubForUserOrg({ userId: "u-admin", githubOrg: "recursive-factory" });
    const initialized = await initializeProjectWithGithub({
      name: "Authorized Init",
      description: "Should succeed with auth",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });
    expect(initialized.ok).toBe(true);
  });

  it("loads organizations after GitHub connection", () => {
    expect(listGithubOrganizationsForUser("u-power")).toEqual([]);
    const connected = connectGithubForUser({ userId: "u-power" });
    expect(connected.organizations.length).toBeGreaterThan(0);
    expect(listGithubOrganizationsForUser("u-power")).toEqual(connected.organizations);
  });

  it("rolls back repository creation if project storage fails", async () => {
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: "team-infra" });

    const failed = await initializeProjectWithGithub({
      name: "Rollback Verification",
      description: "Simulate storage failure",
      githubOrg: "team-infra",
      createdByUserId: "u-admin",
      simulateStorageFailure: true
    });
    expect(failed.ok).toBe(false);
    if (failed.ok) {
      return;
    }
    expect(failed.error).toBe("storage_failure");

    const retry = await initializeProjectWithGithub({
      name: "Rollback Verification",
      description: "Retry should succeed if repo rollback happened",
      githubOrg: "team-infra",
      createdByUserId: "u-admin"
    });
    expect(retry.ok).toBe(true);
  });

  it("creates module repositories and tracks them as parent submodules", () => {
    const project = createProject({
      name: "Module Tracking Project",
      description: "Tracks module repositories",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });

    const moduleRepository = createModuleRepository({
      projectId: project.id,
      name: "Auth Module",
      description: "Handles auth flows"
    });
    const parent = getParentRepositoryByProjectId(project.id);

    expect(moduleRepository).toBeTruthy();
    expect(moduleRepository?.submodulePath).toBe("modules/auth-module");
    expect(parent?.submodules.some((submodule) => submodule.serviceRepositoryId === moduleRepository?.id)).toBe(true);
  });

  it("keeps AGENTS.md and CLAUDE.md synchronized in local checkout materialization", () => {
    const project = createProject({
      name: "Checkout Project",
      description: "Verifies checkout tree output",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });

    createModuleRepository({
      projectId: project.id,
      name: "Billing Module",
      description: "Processes invoicing"
    });

    const guideContent = "# Shared Guide\n\n- Same content in AGENTS and CLAUDE";
    updateParentRepositoryGuideContent(project.id, guideContent);

    const checkoutRoot = mkdtempSync(join(tmpdir(), "rf-checkout-"));
    try {
      const checkout = checkoutProjectRepositories({ projectId: project.id, destinationRoot: checkoutRoot });
      expect(checkout).toBeTruthy();

      const parent = getParentRepositoryByProjectId(project.id);
      expect(parent).toBeTruthy();
      if (!parent || !checkout) {
        return;
      }

      const agentsMd = readFileSync(join(checkout.parentRepositoryPath, "AGENTS.md"), "utf8");
      const claudeMd = readFileSync(join(checkout.parentRepositoryPath, "CLAUDE.md"), "utf8");
      const gitmodules = readFileSync(join(checkout.parentRepositoryPath, ".gitmodules"), "utf8");

      expect(agentsMd).toBe(guideContent);
      expect(claudeMd).toBe(guideContent);
      expect(gitmodules).toContain("modules/billing-module");

      const modules = listServiceRepositories(project.id);
      expect(checkout.modulePaths.length).toBe(modules.length);
    } finally {
      rmSync(checkoutRoot, { recursive: true, force: true });
    }
  });

  it("materializes initialization-generated repository files into module checkout", async () => {
    const project = createProject({
      name: "Init File Materialization",
      description: "Verifies generated initialization files",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: "recursive-factory" });

    submitProjectKickoff({
      projectId: project.id,
      userId: "u-admin",
      prompt: "Build a risk analysis worker for fraud signal enrichment."
    });
    const completion = await completeProjectInitialization({
      projectId: project.id,
      userId: "u-admin",
      repositoryName: "risk-analysis-worker"
    });
    expect(completion.ok).toBe(true);
    if (!completion.ok) {
      return;
    }
    const result = completion.value;

    const generatedFiles = listRepositoryGeneratedFiles(result.repository.id);
    expect(generatedFiles.map((file) => file.path).sort()).toEqual([
      "AGENTS.md",
      "CLAUDE.md",
      "implementation_plan.md"
    ]);

    const checkoutRoot = mkdtempSync(join(tmpdir(), "rf-checkout-init-files-"));
    try {
      const checkout = checkoutProjectRepositories({ projectId: project.id, destinationRoot: checkoutRoot });
      expect(checkout).toBeTruthy();
      if (!checkout) {
        return;
      }

      const modulePath = join(checkout.parentRepositoryPath, result.repository.submodulePath);
      const claudeMd = readFileSync(join(modulePath, "CLAUDE.md"), "utf8");
      const agentsMd = readFileSync(join(modulePath, "AGENTS.md"), "utf8");
      const implementationPlan = readFileSync(join(modulePath, "implementation_plan.md"), "utf8");

      expect(claudeMd).toContain("Generated by initialization mock");
      expect(agentsMd).toContain(project.name);
      expect(implementationPlan).toContain(result.repository.name);
    } finally {
      rmSync(checkoutRoot, { recursive: true, force: true });
    }
  });
});
