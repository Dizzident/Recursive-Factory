import { describe, expect, it, vi } from "vitest";

import {
  connectGithubForUserOrg,
  createModuleRepository,
  createProject,
  createSession,
  deleteProjectWithOptions,
  getProjectById,
  listDocumentationNodes,
  listImprovementTasks,
  listProjectsForUser,
  listRepositoriesForProject,
  listSessionsForProject,
  listTouchpointsForRepository
} from "@/lib/mock-db";

describe("project deletion", () => {
  it("deletes only local project data when deleteRepositories=false", async () => {
    const result = await deleteProjectWithOptions({
      projectId: "p-recursive-core",
      actorUserId: "u-admin",
      projectNameConfirmation: "Recursive Core",
      deleteRepositories: false
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.deletedRepositories).toBe("none");
    expect(getProjectById("p-recursive-core")).toBeUndefined();
    expect(listRepositoriesForProject("p-recursive-core")).toEqual([]);
    expect(listSessionsForProject("p-recursive-core")).toEqual([]);
    expect(listDocumentationNodes("p-recursive-core")).toEqual([]);
    expect(listTouchpointsForRepository("sr-auth")).toEqual([]);
    expect(listImprovementTasks().some((task) => task.sourceSessionId === "s-1201")).toBe(false);
    expect(getProjectById("p-security-audit")).toBeTruthy();
  });

  it("requires exact project name match", async () => {
    const result = await deleteProjectWithOptions({
      projectId: "p-recursive-core",
      actorUserId: "u-admin",
      projectNameConfirmation: "recursive core",
      deleteRepositories: false
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("project_name_mismatch");
    }
    expect(getProjectById("p-recursive-core")).toBeTruthy();
  });

  it("rejects project deletion by standard users even with membership", async () => {
    const result = await deleteProjectWithOptions({
      projectId: "p-recursive-core",
      actorUserId: "u-standard",
      projectNameConfirmation: "Recursive Core",
      deleteRepositories: false
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("forbidden_role");
    }
  });

  it("rejects repository deletion when github auth is missing", async () => {
    const project = createProject({
      name: "No Github Auth",
      description: "Should fail repo deletion without auth",
      githubOrg: "team-infra",
      createdByUserId: "u-admin"
    });

    const result = await deleteProjectWithOptions({
      projectId: project.id,
      actorUserId: "u-admin",
      projectNameConfirmation: "No Github Auth",
      deleteRepositories: true
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("github_not_connected");
    }
    expect(getProjectById(project.id)).toBeTruthy();
  });

  it("deletes parent and module repositories when remote deletion is enabled", async () => {
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: "recursive-factory" });
    const project = createProject({
      name: "Delete Remote Repos",
      description: "Delete remote repos test",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });
    createModuleRepository({ projectId: project.id, name: "Module One", description: "First module" });
    createModuleRepository({ projectId: project.id, name: "Module Two", description: "Second module" });

    const deleteRemoteRepository = vi.fn(async () => ({ ok: true as const }));

    const result = await deleteProjectWithOptions({
      projectId: project.id,
      actorUserId: "u-admin",
      projectNameConfirmation: "Delete Remote Repos",
      deleteRepositories: true,
      deleteRemoteRepository
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.deletedRepositories).toBe("all");
    expect(deleteRemoteRepository).toHaveBeenCalledTimes(3);
    expect(getProjectById(project.id)).toBeUndefined();
  });

  it("aborts local deletion when remote repository deletion fails", async () => {
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: "recursive-factory" });
    const project = createProject({
      name: "Remote Failure",
      description: "Fail remote delete",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });
    createModuleRepository({ projectId: project.id, name: "Module Fail", description: "Failure module" });
    createSession({
      projectId: project.id,
      userId: "u-admin",
      agentId: "a-fullstack",
      initialPrompt: "Should remain after remote delete failure"
    });

    let callCount = 0;
    const result = await deleteProjectWithOptions({
      projectId: project.id,
      actorUserId: "u-admin",
      projectNameConfirmation: "Remote Failure",
      deleteRepositories: true,
      deleteRemoteRepository: async () => {
        callCount += 1;
        if (callCount === 2) {
          return {
            ok: false as const,
            error: "github_api_failure" as const,
            errorDescription: "Simulated remote delete failure"
          };
        }
        return { ok: true as const };
      }
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("github_api_failure");
    }
    expect(getProjectById(project.id)).toBeTruthy();
    expect(listSessionsForProject(project.id).length).toBe(1);
    expect(listProjectsForUser("u-admin").some((row) => row.id === project.id)).toBe(true);
  });
});
