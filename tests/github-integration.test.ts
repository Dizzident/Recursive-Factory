import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  checkoutProjectRepositories,
  connectGithubForUser,
  connectGithubForUserOrg,
  createModuleRepository,
  createProject,
  listGithubOrganizationsForUser,
  initializeProjectWithGithub,
  getParentRepositoryByProjectId,
  listServiceRepositories,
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
});
