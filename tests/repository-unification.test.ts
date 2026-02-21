import { describe, expect, it } from "vitest";

import {
  createModuleRepository,
  createProject,
  getProjectRepositoryById,
  listProjectRepositories,
  listRepositoriesForProject
} from "@/lib/mock-db";

describe("repository unification", () => {
  it("creates exactly one parent repository row when project is created", () => {
    const project = createProject({
      name: "Unified Repo Parent",
      description: "Validates parent repository insertion",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });

    const repositories = listRepositoriesForProject(project.id);
    const parents = repositories.filter((repository) => repository.repositoryType === "parent");

    expect(parents.length).toBe(1);
    expect(parents[0]?.githubRepoName).toBe(project.githubRepoName);
    expect(parents[0]?.projectId).toBe(project.id);
  });

  it("tracks all module repositories in the unified table and keeps parent first", () => {
    const project = createProject({
      name: "Unified Repo Modules",
      description: "Validates module repository tracking",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });

    createModuleRepository({ projectId: project.id, name: "Service Alpha", description: "First module" });
    createModuleRepository({ projectId: project.id, name: "Service Beta", description: "Second module" });

    const repositories = listRepositoriesForProject(project.id);
    expect(repositories.length).toBe(3);
    expect(repositories[0]?.repositoryType).toBe("parent");
    expect(repositories.filter((repository) => repository.repositoryType === "module").length).toBe(2);

    const compatibility = listProjectRepositories(project.id);
    expect(compatibility.parent).toBeTruthy();
    expect(compatibility.modules.length).toBe(2);
  });

  it("returns project-scoped repository details from the unified table", () => {
    const project = createProject({
      name: "Scoped Repo Lookup",
      description: "Validates project+repo lookup",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });

    const moduleRepository = createModuleRepository({
      projectId: project.id,
      name: "Scoped Module",
      description: "Scoped lookup module"
    });

    expect(moduleRepository).toBeTruthy();
    if (!moduleRepository) {
      return;
    }

    const resolved = getProjectRepositoryById(project.id, moduleRepository.id);
    expect(resolved?.repositoryType).toBe("module");
    expect(resolved?.projectId).toBe(project.id);
  });
});
