import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  getSessionUser: vi.fn()
}));

vi.mock("@/lib/github", () => ({
  deleteGithubRepositoryRemote: vi.fn(async () => ({ ok: true }))
}));

import { DELETE } from "@/app/api/projects/[projectId]/route";
import { getSessionUser } from "@/lib/auth";
import { createProject, getProjectById } from "@/lib/mock-db";

describe("DELETE /api/projects/:projectId", () => {
  it("returns 401 when user is not authenticated", async () => {
    vi.mocked(getSessionUser).mockResolvedValueOnce(null);

    const response = await DELETE(new Request("http://localhost/api/projects/p-recursive-core", { method: "DELETE", body: "{}" }), {
      params: Promise.resolve({ projectId: "p-recursive-core" })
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

    const response = await DELETE(new Request("http://localhost/api/projects/p-recursive-core", { method: "DELETE", body: "{\"bad\":" }), {
      params: Promise.resolve({ projectId: "p-recursive-core" })
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_json" });
  });

  it("maps forbidden role to 403", async () => {
    vi.mocked(getSessionUser).mockResolvedValueOnce({
      id: "u-standard",
      username: "dev",
      email: "dev@recursive.factory",
      passwordHash: "",
      kind: "person",
      role: "standard",
      active: true,
      createdAt: "",
      updatedAt: ""
    });

    const response = await DELETE(
      new Request("http://localhost/api/projects/p-recursive-core", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectNameConfirmation: "Recursive Core",
          deleteRepositories: false
        })
      }),
      {
        params: Promise.resolve({ projectId: "p-recursive-core" })
      }
    );

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: "forbidden_role" });
  });

  it("deletes project and returns success payload", async () => {
    const project = createProject({
      name: "API Delete Project",
      description: "Created for API delete test",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });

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
      new Request(`http://localhost/api/projects/${project.id}`, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectNameConfirmation: "API Delete Project"
        })
      }),
      {
        params: Promise.resolve({ projectId: project.id })
      }
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ok: true,
      projectId: project.id,
      deletedRepositories: "none",
      cleanup: "done"
    });
    expect(getProjectById(project.id)).toBeUndefined();
  });
});
