import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  getSessionUser: vi.fn()
}));

vi.mock("@/lib/github", () => ({
  deleteGithubRepositoryRemote: vi.fn(async () => ({ ok: true }))
}));

import { DELETE } from "@/app/api/projects/[projectId]/repositories/[repoId]/route";
import { getSessionUser } from "@/lib/auth";
import * as mockDb from "@/lib/mock-db";
import { connectGithubForUserOrg, createModuleRepository, createProject, getProjectRepositoryById } from "@/lib/mock-db";

describe("DELETE /api/projects/:projectId/repositories/:repoId", () => {
  it("returns 401 when user is not authenticated", async () => {
    vi.mocked(getSessionUser).mockResolvedValueOnce(null);

    const response = await DELETE(new Request("http://localhost/api/projects/p-recursive-core/repositories/sr-auth", { method: "DELETE", body: "{}" }), {
      params: Promise.resolve({ projectId: "p-recursive-core", repoId: "sr-auth" })
    });

    expect(response.status).toBe(401);
  });

  it("returns 400 when request body is invalid", async () => {
    vi.mocked(getSessionUser).mockResolvedValueOnce({
      id: "u-admin",
      username: "admin",
      email: "admin@recursive.factory",
      passwordHash: "",
      kind: "person",
      role: "admin",
      active: true,
      createdAt: "",
      updatedAt: ""
    });

    const response = await DELETE(
      new Request("http://localhost/api/projects/p-recursive-core/repositories/sr-auth", { method: "DELETE", body: "{\"bad\":" }),
      {
        params: Promise.resolve({ projectId: "p-recursive-core", repoId: "sr-auth" })
      }
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_json" });
  });

  it("maps parent deletion guard to 403", async () => {
    vi.mocked(getSessionUser).mockResolvedValueOnce({
      id: "u-admin",
      username: "admin",
      email: "admin@recursive.factory",
      passwordHash: "",
      kind: "person",
      role: "admin",
      active: true,
      createdAt: "",
      updatedAt: ""
    });

    const response = await DELETE(
      new Request("http://localhost/api/projects/p-recursive-core/repositories/pr-recursive-core", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repositoryNameConfirmation: "recursive-core-parent",
          deleteRemoteRepository: false
        })
      }),
      {
        params: Promise.resolve({ projectId: "p-recursive-core", repoId: "pr-recursive-core" })
      }
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: "parent_delete_forbidden" });
  });

  it("deletes module repository and returns success payload", async () => {
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: "recursive-factory" });
    const project = createProject({
      name: "API Repo Delete",
      description: "Created for repository delete API test",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });
    const moduleRepository = createModuleRepository({
      projectId: project.id,
      name: "Scoring Service",
      description: "Scoring module"
    });
    expect(moduleRepository).toBeTruthy();
    if (!moduleRepository) {
      return;
    }

    vi.mocked(getSessionUser).mockResolvedValueOnce({
      id: "u-admin",
      username: "admin",
      email: "admin@recursive.factory",
      passwordHash: "",
      kind: "person",
      role: "admin",
      active: true,
      createdAt: "",
      updatedAt: ""
    });

    const response = await DELETE(
      new Request(`http://localhost/api/projects/${project.id}/repositories/${moduleRepository.id}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repositoryNameConfirmation: moduleRepository.name,
          deleteRemoteRepository: false
        })
      }),
      {
        params: Promise.resolve({ projectId: project.id, repoId: moduleRepository.id })
      }
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      projectId: project.id,
      repositoryId: moduleRepository.id,
      deletedRemoteRepository: false
    });
    expect(getProjectRepositoryById(project.id, moduleRepository.id)).toBeUndefined();
  });

  it("maps git failure to 500", async () => {
    vi.mocked(getSessionUser).mockResolvedValueOnce({
      id: "u-admin",
      username: "admin",
      email: "admin@recursive.factory",
      passwordHash: "",
      kind: "person",
      role: "admin",
      active: true,
      createdAt: "",
      updatedAt: ""
    });

    vi.spyOn(mockDb, "deleteProjectRepositoryWithOptions").mockResolvedValueOnce({
      ok: false,
      error: "git_failure",
      errorDescription: "Simulated git failure"
    });

    const response = await DELETE(
      new Request("http://localhost/api/projects/p-recursive-core/repositories/sr-auth", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          repositoryNameConfirmation: "auth-service",
          deleteRemoteRepository: false
        })
      }),
      {
        params: Promise.resolve({ projectId: "p-recursive-core", repoId: "sr-auth" })
      }
    );

    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: "git_failure" });
  });
});
