import { chmodSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getDb } from "@/lib/db/connection";
import {
  completeProjectInitialization,
  connectGithubForUserOrg,
  createModuleRepository,
  createProject,
  createSession,
  deleteProjectRepositoryWithOptions,
  getParentRepositoryByProjectId,
  getProjectById,
  getProjectRepositoryById,
  isProjectInitializationRequired,
  listServiceRepositories,
  submitProjectKickoff
} from "@/lib/mock-db";

import { mirrorExists, seedMirror, stubMirrorRoot } from "./git-mirror-helpers";

describe("repository deletion", () => {
  it("deletes module repository locally and removes parent submodule link", async () => {
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: "recursive-factory" });
    const project = createProject({
      name: "Repo Delete Local",
      description: "Test local repository deletion",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });
    const moduleRepository = createModuleRepository({
      projectId: project.id,
      name: "Payment Service",
      description: "Handles payments"
    });

    expect(moduleRepository).toBeTruthy();
    if (!moduleRepository) {
      return;
    }

    const result = await deleteProjectRepositoryWithOptions({
      projectId: project.id,
      repositoryId: moduleRepository.id,
      actorUserId: "u-admin",
      repositoryNameConfirmation: moduleRepository.name,
      deleteRemoteRepository: false
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.deletedRemoteRepository).toBe(false);
    expect(getProjectRepositoryById(project.id, moduleRepository.id)).toBeUndefined();
    expect(listServiceRepositories(project.id).some((repo) => repo.id === moduleRepository.id)).toBe(false);
    expect(getParentRepositoryByProjectId(project.id)?.submodules.some((submodule) => submodule.serviceRepositoryId === moduleRepository.id)).toBe(false);
  });

  it("blocks non-admin users even with project membership", async () => {
    const result = await deleteProjectRepositoryWithOptions({
      projectId: "p-recursive-core",
      repositoryId: "sr-auth",
      actorUserId: "u-power",
      repositoryNameConfirmation: "auth-service",
      deleteRemoteRepository: false
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("forbidden_role");
    }
  });

  it("blocks users without project access", async () => {
    const project = createProject({
      name: "Restricted Repo Delete",
      description: "Project for access denied scenario",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });
    const moduleRepository = createModuleRepository({
      projectId: project.id,
      name: "Secret Service",
      description: "Private module"
    });
    expect(moduleRepository).toBeTruthy();
    if (!moduleRepository) {
      return;
    }

    const result = await deleteProjectRepositoryWithOptions({
      projectId: project.id,
      repositoryId: moduleRepository.id,
      actorUserId: "u-power",
      repositoryNameConfirmation: moduleRepository.name,
      deleteRemoteRepository: false
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("project_access_denied");
    }
  });

  it("requires exact repository name confirmation", async () => {
    const project = createProject({
      name: "Repo Name Match",
      description: "Project for name match test",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });
    const moduleRepository = createModuleRepository({
      projectId: project.id,
      name: "Audit Service",
      description: "Auditing module"
    });
    expect(moduleRepository).toBeTruthy();
    if (!moduleRepository) {
      return;
    }

    const result = await deleteProjectRepositoryWithOptions({
      projectId: project.id,
      repositoryId: moduleRepository.id,
      actorUserId: "u-admin",
      repositoryNameConfirmation: "audit service",
      deleteRemoteRepository: false
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("repository_name_mismatch");
    }
  });

  it("blocks parent repository deletion", async () => {
    const result = await deleteProjectRepositoryWithOptions({
      projectId: "p-recursive-core",
      repositoryId: "pr-recursive-core",
      actorUserId: "u-admin",
      repositoryNameConfirmation: "recursive-core-parent",
      deleteRemoteRepository: false
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("parent_delete_forbidden");
    }
  });

  it("requires github auth when remote deletion is enabled", async () => {
    const project = createProject({
      name: "Repo Delete No Auth",
      description: "Remote delete requires auth",
      githubOrg: "team-infra",
      createdByUserId: "u-admin"
    });
    const moduleRepository = createModuleRepository({
      projectId: project.id,
      name: "Queue Service",
      description: "Queue module"
    });
    expect(moduleRepository).toBeTruthy();
    if (!moduleRepository) {
      return;
    }

    const result = await deleteProjectRepositoryWithOptions({
      projectId: project.id,
      repositoryId: moduleRepository.id,
      actorUserId: "u-admin",
      repositoryNameConfirmation: moduleRepository.name,
      deleteRemoteRepository: true
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("github_not_connected");
    }
  });

  it("requires github auth for parent submodule commit even when remote deletion is disabled", async () => {
    const project = createProject({
      name: "Repo Delete No Git Auth",
      description: "Local delete still needs parent git sync auth",
      githubOrg: "team-infra",
      createdByUserId: "u-admin"
    });
    const moduleRepository = createModuleRepository({
      projectId: project.id,
      name: "Local Queue Service",
      description: "Queue module"
    });
    expect(moduleRepository).toBeTruthy();
    if (!moduleRepository) {
      return;
    }

    const result = await deleteProjectRepositoryWithOptions({
      projectId: project.id,
      repositoryId: moduleRepository.id,
      actorUserId: "u-admin",
      repositoryNameConfirmation: moduleRepository.name,
      deleteRemoteRepository: false
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("github_not_connected");
    }
  });

  it("aborts local deletion when remote repository deletion fails", async () => {
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: "recursive-factory" });
    const project = createProject({
      name: "Repo Delete Remote Failure",
      description: "Remote failure should abort local delete",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });
    const moduleRepository = createModuleRepository({
      projectId: project.id,
      name: "Fraud Signals",
      description: "Fraud signals module"
    });
    expect(moduleRepository).toBeTruthy();
    if (!moduleRepository) {
      return;
    }
    createSession({
      projectId: project.id,
      userId: "u-admin",
      agentId: "a-fullstack",
      initialPrompt: "Exercise touchpoint and docs references"
    });

    const result = await deleteProjectRepositoryWithOptions({
      projectId: project.id,
      repositoryId: moduleRepository.id,
      actorUserId: "u-admin",
      repositoryNameConfirmation: moduleRepository.name,
      deleteRemoteRepository: true,
      deleteRemoteRepositoryFn: vi.fn(async () => ({
        ok: false as const,
        error: "github_api_failure" as const,
        errorDescription: "Simulated remote deletion failure"
      }))
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("github_api_failure");
    }
    expect(getProjectRepositoryById(project.id, moduleRepository.id)).toBeTruthy();
    expect(listServiceRepositories(project.id).some((repo) => repo.id === moduleRepository.id)).toBe(true);
  });

  it("aborts local deletion when parent submodule removal/commit fails", async () => {
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: "recursive-factory" });
    const project = createProject({
      name: "Repo Delete Git Failure",
      description: "Git failure should abort local delete",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });
    const moduleRepository = createModuleRepository({
      projectId: project.id,
      name: "Risk Service",
      description: "Risk signals module"
    });
    expect(moduleRepository).toBeTruthy();
    if (!moduleRepository) {
      return;
    }

    const result = await deleteProjectRepositoryWithOptions({
      projectId: project.id,
      repositoryId: moduleRepository.id,
      actorUserId: "u-admin",
      repositoryNameConfirmation: moduleRepository.name,
      deleteRemoteRepository: false,
      removeSubmoduleAndCommitParentFn: vi.fn(() => ({
        ok: false as const,
        error: "git_failure" as const,
        errorDescription: "Simulated git failure"
      }))
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBe("git_failure");
    }
    expect(getProjectRepositoryById(project.id, moduleRepository.id)).toBeTruthy();
    expect(listServiceRepositories(project.id).some((repo) => repo.id === moduleRepository.id)).toBe(true);
  });

  it("resets project to uninitialized when last child repository is deleted", async () => {
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: "recursive-factory" });
    const project = createProject({
      name: "Reset Init After Repo Delete",
      description: "Deleting last child repo should reset initialization state",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });

    const kickoff = submitProjectKickoff({
      projectId: project.id,
      userId: "u-admin",
      prompt: "Create a pipeline service."
    });
    expect(kickoff).toBeTruthy();

    const completion = await completeProjectInitialization({
      projectId: project.id,
      userId: "u-admin",
      repositoryName: "pipeline-service"
    });
    expect(completion.ok).toBe(true);
    if (!completion.ok) {
      return;
    }

    const result = await deleteProjectRepositoryWithOptions({
      projectId: project.id,
      repositoryId: completion.value.repository.id,
      actorUserId: "u-admin",
      repositoryNameConfirmation: completion.value.repository.name,
      deleteRemoteRepository: false
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }

    const updatedProject = getProjectById(project.id);
    expect(updatedProject?.initializedAt).toBeUndefined();
    expect(updatedProject?.initializedByUserId).toBeUndefined();
    expect(updatedProject?.initializationRepositoryId).toBeUndefined();
    expect(updatedProject?.initializationAcceptedRepoName).toBeUndefined();
    expect(updatedProject?.initializationPrompt).toBeUndefined();
    expect(isProjectInitializationRequired(project.id)).toBe(true);
  });
});

describe("git mirrors on repository deletion", () => {
  const ORG = "recursive-factory";
  let root: string;
  let projectId: string;
  let billing: { id: string; name: string };
  let sibling: { id: string; name: string };
  let deleted: string;
  let others: string[];

  beforeEach(() => {
    root = stubMirrorRoot();
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: ORG });
    projectId = createProject({ name: "Mirrored Modules", description: "d", githubOrg: ORG, createdByUserId: "u-admin" }).id;
    billing = createModuleRepository({ projectId, name: "Billing", description: "d" })!;
    sibling = createModuleRepository({ projectId, name: "Search", description: "d" })!;
    deleted = seedMirror(root, projectId, ORG, billing.name);
    others = [
      seedMirror(root, projectId, ORG, sibling.name),
      seedMirror(root, projectId, ORG, "mirrored-modules-parent"),
      seedMirror(root, "p-recursive-core", ORG, billing.name)
    ];
  });

  afterEach(() => {
    getDb().exec("DROP TRIGGER IF EXISTS rf_test_fail_delete");
    vi.unstubAllEnvs();
  });

  const remove = (overrides: Partial<Parameters<typeof deleteProjectRepositoryWithOptions>[0]> = {}) =>
    deleteProjectRepositoryWithOptions({
      projectId,
      repositoryId: billing.id,
      actorUserId: "u-admin",
      repositoryNameConfirmation: billing.name,
      deleteRemoteRepository: false,
      ...overrides
    });
  const rename = (repositoryId: string, githubRepoName: string) =>
    getDb().prepare("UPDATE repositories SET github_repo_name = ? WHERE id = ?").run(githubRepoName, repositoryId);

  it("removes that repository's mirror only", async () => {
    expect((await remove()).ok).toBe(true);

    expect(mirrorExists(deleted)).toBe(false);
    expect(others.map(mirrorExists)).toEqual([true, true, true]);
  });

  it("removes the mirror a git step of the deletion created again", async () => {
    const result = await remove({
      removeSubmoduleAndCommitParentFn: () => {
        seedMirror(root, projectId, ORG, billing.name);
        return { ok: true, value: { committed: true } };
      }
    });

    expect(result.ok).toBe(true);
    expect(mirrorExists(deleted)).toBe(false);
  });

  it("keeps the mirror while a remaining repository names it in another case", async () => {
    rename(sibling.id, billing.name.toUpperCase());

    expect((await remove()).ok).toBe(true);

    expect(mirrorExists(deleted)).toBe(true);
  });

  it.each([
    ["a member who is not an administrator", { actorUserId: "u-power" }, "project_access_denied"],
    ["a wrong confirmation", { repositoryNameConfirmation: "nope" }, "repository_name_mismatch"],
    [
      "a GitHub failure",
      { deleteRemoteRepository: true, deleteRemoteRepositoryFn: async () => ({ ok: false as const, error: "github_api_failure" as const, errorDescription: "down" }) },
      "github_api_failure"
    ],
    [
      "a git failure",
      { removeSubmoduleAndCommitParentFn: () => ({ ok: false as const, error: "git_failure" as const, errorDescription: "no" }) },
      "git_failure"
    ]
  ] as const)("removes nothing for %s", async (_label, overrides, error) => {
    expect(await remove(overrides)).toMatchObject({ ok: false, error });
    expect(mirrorExists(deleted)).toBe(true);
  });

  it("removes nothing for a project member who is not an administrator", async () => {
    const kept = seedMirror(root, "p-recursive-core", ORG, "auth-service");

    const result = await remove({ projectId: "p-recursive-core", repositoryId: "sr-auth", actorUserId: "u-power", repositoryNameConfirmation: "auth-service" });

    expect(result).toMatchObject({ ok: false, error: "forbidden_role" });
    expect(mirrorExists(kept)).toBe(true);
  });

  it("removes nothing when the records cannot be deleted", async () => {
    getDb().exec("CREATE TRIGGER rf_test_fail_delete BEFORE DELETE ON repositories BEGIN SELECT RAISE(ABORT, 'no delete'); END");

    expect(await remove()).toMatchObject({ ok: false, error: "storage_failure" });
    expect(mirrorExists(deleted)).toBe(true);
  });

  it("still reports success when the mirror cannot be removed", async () => {
    chmodSync(join(root, "mirrors"), 0o777);

    expect((await remove()).ok).toBe(true);

    expect(getProjectRepositoryById(projectId, billing.id)).toBeUndefined();
    expect(mirrorExists(deleted)).toBe(true);
  });
});
