import { afterEach, describe, expect, it, vi } from "vitest";

import * as gitRuntime from "@/lib/git-runtime";
import { createGithubRepositoryRemote, fetchGithubAccounts, fetchGithubRepository } from "@/lib/github";
import {
  connectGithubForUserOrg,
  createModuleRepository,
  deleteProjectWithOptions,
  getGithubAuthorization,
  getParentRepositoryByProjectId,
  getProjectById,
  importProjectFromGithub,
  initializeProjectWithGithub,
  isProjectInitializationRequired,
  listAllProjects,
  parseGithubRepositoryReference
} from "@/lib/mock-db";

import { mirrorExists, seedMirror, stubMirrorRoot } from "./git-mirror-helpers";

const remoteRepository = {
  id: "424242",
  owner: "Octo-User",
  name: "Recursive-Factory",
  githubUrl: "https://github.com/Octo-User/Recursive-Factory",
  defaultBranch: "trunk",
  canPush: true,
  archived: false
};

function fetchRepositoryStub(overrides: Partial<typeof remoteRepository> = {}) {
  return vi.fn(async () => ({ ok: true as const, value: { ...remoteRepository, ...overrides } }));
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("parseGithubRepositoryReference", () => {
  it.each([
    ["Octo-User/Recursive-Factory", { owner: "Octo-User", name: "Recursive-Factory" }],
    ["https://github.com/Octo-User/Recursive-Factory", { owner: "Octo-User", name: "Recursive-Factory" }],
    ["https://github.com/Octo-User/Recursive-Factory.git/", { owner: "Octo-User", name: "Recursive-Factory" }],
    ["git@github.com:Octo-User/Recursive-Factory.git", { owner: "Octo-User", name: "Recursive-Factory" }],
    ["  octo/repo.name_1  ", { owner: "octo", name: "repo.name_1" }]
  ])("parses %s", (value, expected) => {
    expect(parseGithubRepositoryReference(value)).toEqual(expected);
  });

  it.each(["", "octo", "octo/repo/extra", "https://gitlab.com/octo/repo", "octo/..", "-octo/repo", "octo/re po"])("rejects %j", (value) => {
    expect(parseGithubRepositoryReference(value)).toBeUndefined();
  });
});

describe("importProjectFromGithub", () => {
  it("requires a GitHub connection", async () => {
    const fetchRepository = fetchRepositoryStub();
    const result = await importProjectFromGithub({
      name: "Factory",
      description: "Self",
      repository: "Octo-User/Recursive-Factory",
      createdByUserId: "u-admin",
      fetchRepository
    });
    expect(result).toMatchObject({ ok: false, error: "github_not_connected" });
    expect(fetchRepository).not.toHaveBeenCalled();
  });

  it("imports an existing repository as the parent, using its real owner and default branch", async () => {
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: "Factory-Test", accessToken: "token-a" });
    const fetchRepository = fetchRepositoryStub();

    const result = await importProjectFromGithub({
      name: "Factory Self",
      description: "The factory improving itself",
      repository: "https://github.com/octo-user/recursive-factory",
      createdByUserId: "u-admin",
      fetchRepository
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(fetchRepository).toHaveBeenCalledWith({ accessToken: "token-a", owner: "octo-user", name: "recursive-factory" });
    expect(result.value).toMatchObject({ githubOrg: "Octo-User", githubRepoName: "Recursive-Factory", repositorySource: "imported" });
    expect(getParentRepositoryByProjectId(result.value.id)).toMatchObject({
      githubRepoId: "424242",
      githubUrl: "https://github.com/Octo-User/Recursive-Factory",
      defaultBranch: "trunk"
    });
    // An existing codebase skips the new-project initialization flow.
    expect(isProjectInitializationRequired(result.value.id)).toBe(false);
    // The owner is registered so later git operations find the token.
    expect(getGithubAuthorization("u-admin", "Octo-User")?.accessToken).toBe("token-a");
  });

  it("refuses archived repositories and repositories already used by a project", async () => {
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: "Octo-User", accessToken: "token-a" });
    const base = { name: "Factory", description: "Self", repository: "Octo-User/Recursive-Factory", createdByUserId: "u-admin" };

    expect(await importProjectFromGithub({ ...base, fetchRepository: fetchRepositoryStub({ archived: true }) })).toMatchObject({
      ok: false,
      error: "repository_archived"
    });

    expect((await importProjectFromGithub({ ...base, fetchRepository: fetchRepositoryStub() })).ok).toBe(true);
    const count = listAllProjects().length;
    expect(await importProjectFromGithub({ ...base, name: "Again", fetchRepository: fetchRepositoryStub() })).toMatchObject({
      ok: false,
      error: "repository_already_imported"
    });
    expect(listAllProjects()).toHaveLength(count);
  });

  it("passes through lookup failures without creating anything", async () => {
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: "Factory-Test", accessToken: "token-a" });
    const count = listAllProjects().length;
    const result = await importProjectFromGithub({
      name: "Missing",
      description: "Nope",
      repository: "Octo-User/missing",
      createdByUserId: "u-admin",
      fetchRepository: async () => ({ ok: false as const, error: "repository_not_found" as const, errorDescription: "not found" })
    });
    expect(result).toMatchObject({ ok: false, error: "repository_not_found" });
    expect(listAllProjects()).toHaveLength(count);
    expect(getGithubAuthorization("u-admin", "Octo-User")).toBeUndefined();
  });
});

describe("deleting an imported project", () => {
  it("never deletes the imported parent repository, even when deleting repositories", async () => {
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: "Octo-User", accessToken: "token-a" });
    const imported = await importProjectFromGithub({
      name: "Factory Self",
      description: "Self",
      repository: "Octo-User/Recursive-Factory",
      createdByUserId: "u-admin",
      fetchRepository: fetchRepositoryStub()
    });
    if (!imported.ok) throw new Error(imported.errorDescription);
    createModuleRepository({ projectId: imported.value.id, name: "factory-worker", description: "Created by the factory" });

    const deleteRemoteRepository = vi.fn(async () => ({ ok: true as const }));
    const result = await deleteProjectWithOptions({
      projectId: imported.value.id,
      actorUserId: "u-admin",
      projectNameConfirmation: "Factory Self",
      deleteRepositories: true,
      deleteRemoteRepository
    });

    expect(result.ok).toBe(true);
    expect(getProjectById(imported.value.id)).toBeUndefined();
    const deletedNames = deleteRemoteRepository.mock.calls.map((call) => (call as unknown as [{ githubRepoName: string }])[0].githubRepoName);
    expect(deletedNames).not.toContain("Recursive-Factory");
    expect(deletedNames).toContain("factory-worker");
  });
});

describe("GitHub accounts", () => {
  it("lists the personal account first, then organizations", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/user") ? jsonResponse(200, { login: "octo-user" }) : jsonResponse(200, [{ login: "acme" }, { login: "octo-user" }])
      )
    );
    expect(await fetchGithubAccounts("token")).toEqual(["octo-user", "acme"]);
  });

  it("still lists the personal account when the user has no organizations", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.endsWith("/user") ? jsonResponse(200, { login: "solo" }) : jsonResponse(200, []))));
    expect(await fetchGithubAccounts("token")).toEqual(["solo"]);
  });

  it("creates personal-account repositories via /user/repos and organization ones via /orgs", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/user") && !init?.method) return jsonResponse(200, { login: "Octo-User" });
        calls.push(url);
        return jsonResponse(201, { id: 1, html_url: "https://github.com/x/y" });
      })
    );
    const base = { accessToken: "t", githubRepoName: "y", description: "d" };
    expect((await createGithubRepositoryRemote({ ...base, githubOrg: "octo-user" })).ok).toBe(true);
    expect((await createGithubRepositoryRemote({ ...base, githubOrg: "acme" })).ok).toBe(true);
    expect(calls).toEqual(["https://api.github.com/user/repos", "https://api.github.com/orgs/acme/repos"]);
  });

  it("maps repository lookups, including push permission and default branch", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(200, {
          id: 9,
          name: "Recursive-Factory",
          html_url: "https://github.com/Octo-User/Recursive-Factory",
          default_branch: "main",
          archived: false,
          owner: { login: "Octo-User" },
          permissions: { push: false }
        })
      )
    );
    expect(await fetchGithubRepository({ accessToken: "t", owner: "octo-user", name: "recursive-factory" })).toEqual({
      ok: true,
      value: {
        id: "9",
        owner: "Octo-User",
        name: "Recursive-Factory",
        githubUrl: "https://github.com/Octo-User/Recursive-Factory",
        defaultBranch: "main",
        canPush: false,
        archived: false
      }
    });

    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(404, { message: "Not Found" })));
    expect(await fetchGithubRepository({ accessToken: "t", owner: "a", name: "b" })).toMatchObject({ ok: false, error: "repository_not_found" });
  });
});

describe("deployment-pinned storage paths", () => {
  it("override stale stored settings so checkouts land on the deployment's volumes", async () => {
    const { getSystemSettings, updateSystemSettings } = await import("@/lib/mock-db");
    // The Docker image itself sets these; start from an unpinned deployment.
    vi.stubEnv("RF_SOURCE_CODE_ROOT", "");
    vi.stubEnv("RF_USER_HOME_ROOT", "");
    const current = getSystemSettings();
    updateSystemSettings({ ...current, storagePath: "/var/lib/stale", sourceCodeRoot: "/var/lib/stale", userHomeRoot: "/var/lib/stale-homes" });
    expect(getSystemSettings().sourceCodeRoot).toBe("/var/lib/stale");

    vi.stubEnv("RF_SOURCE_CODE_ROOT", "/srv/volume/code");
    vi.stubEnv("RF_USER_HOME_ROOT", "/srv/volume/homes");
    expect(getSystemSettings()).toMatchObject({ sourceCodeRoot: "/srv/volume/code", storagePath: "/srv/volume/code", userHomeRoot: "/srv/volume/homes" });
    vi.unstubAllEnvs();
  });
});

describe("session permission mode setting", () => {
  it("defaults to auto and can be switched to manual", async () => {
    const { getSystemSettings, updateSystemSettings } = await import("@/lib/mock-db");
    expect(getSystemSettings().sessionPermissionMode).toBe("auto");
    const current = getSystemSettings();
    updateSystemSettings({ ...current, sessionPermissionMode: "manual" });
    expect(getSystemSettings().sessionPermissionMode).toBe("manual");
    // Saving other settings keeps the chosen mode.
    updateSystemSettings({ ...getSystemSettings(), sessionPermissionMode: undefined, schedulerTimezone: "UTC" });
    expect(getSystemSettings().sessionPermissionMode).toBe("manual");
  });
});

describe("checkout of a real git repository", () => {
  it("never overwrites the repository's own AGENTS.md, CLAUDE.md or .gitmodules", async () => {
    const { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { checkoutProjectRepositories, createProject, getParentRepositoryByProjectId, updateParentRepositoryGuideContent } = await import(
      "@/lib/mock-db"
    );
    const project = createProject({ name: "Real Checkout", description: "d", githubOrg: "octo", createdByUserId: "u-admin" });
    updateParentRepositoryGuideContent(project.id, "# Stored template");
    const { makePassableTempDir } = await import("./temp");
    const root = makePassableTempDir("rf-real-checkout-");
    // An export destination is written as the project's user, which as root (CI) must therefore own it.
    if (process.getuid?.() === 0) {
      const { chownSync } = await import("node:fs");
      const { ensureProjectUnixIdentity } = await import("@/lib/project-user-runtime");
      const { uid, gid } = ensureProjectUnixIdentity(project.id);
      chownSync(root, uid, gid);
    }
    try {
      const repoPath = join(root, getParentRepositoryByProjectId(project.id)!.githubRepoName);
      mkdirSync(join(repoPath, ".git"), { recursive: true });
      writeFileSync(join(repoPath, "AGENTS.md"), "# The project's real instructions");

      const checkout = checkoutProjectRepositories({ projectId: project.id, destinationRoot: root });
      expect(checkout).toBeTruthy();
      expect(readFileSync(join(repoPath, "AGENTS.md"), "utf8")).toBe("# The project's real instructions");
      expect(existsSync(join(repoPath, "CLAUDE.md"))).toBe(false);
      expect(existsSync(join(repoPath, ".gitmodules"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("git mirrors of a rolled-back project", () => {
  /** The checkout fails after git made a mirror, as a real clone does. */
  function failingCheckout(root: string, seeded: string[]) {
    return vi.spyOn(gitRuntime, "cloneOrUpdateParentRepository").mockImplementation((input) => {
      seeded.push(seedMirror(root, input.projectId, input.githubOrg, input.githubRepoName));
      return { ok: false, error: "git_failure", errorDescription: "Simulated clone failure" };
    });
  }

  it.each(["import", "creation"])("removes the mirror after a failed %s", async (flow) => {
    const root = stubMirrorRoot();
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: "Octo-User", accessToken: "token-a" });
    const other = seedMirror(root, "p-recursive-core", "Octo-User", "other");
    const seeded: string[] = [];
    failingCheckout(root, seeded);
    const count = listAllProjects().length;
    const input = { name: "Rolled Back", description: "d", createdByUserId: "u-admin" };

    const result =
      flow === "import"
        ? await importProjectFromGithub({ ...input, repository: "Octo-User/Recursive-Factory", fetchRepository: fetchRepositoryStub() })
        : await initializeProjectWithGithub({ ...input, githubOrg: "Octo-User" });

    expect(result).toMatchObject({ ok: false, error: "git_failure" });
    expect(listAllProjects()).toHaveLength(count);
    expect(seeded).toHaveLength(1);
    expect(seeded.map(mirrorExists)).toEqual([false]);
    expect(mirrorExists(other)).toBe(true);
  });
});
