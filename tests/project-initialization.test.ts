import { describe, expect, it } from "vitest";

import {
  completeProjectInitialization,
  connectGithubForUserOrg,
  createModuleRepository,
  createProject,
  getProjectById,
  isProjectInitializationRequired,
  submitProjectKickoff
} from "@/lib/mock-db";

describe("project initialization gate", () => {
  it("requires initialization for a new project with only a parent repository", () => {
    const project = createProject({
      name: "Kickoff Required",
      description: "Project should require initialization",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });

    expect(isProjectInitializationRequired(project.id)).toBe(true);
  });

  it("stores kickoff prompt and suggested repo name but keeps project gated", () => {
    const project = createProject({
      name: "Kickoff Suggested",
      description: "Project should keep initialization gate after kickoff",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });

    const updated = submitProjectKickoff({
      projectId: project.id,
      userId: "u-admin",
      prompt: "Build a customer support portal with authentication and audit history."
    });

    expect(updated?.initializationPrompt).toContain("customer support portal");
    expect(updated?.initializationSuggestedRepoName).toBeTruthy();
    expect(updated?.initializedAt).toBeUndefined();
    expect(isProjectInitializationRequired(project.id)).toBe(true);
  });

  it("completes initialization only after repository creation and file generation", async () => {
    const project = createProject({
      name: "Kickoff Complete",
      description: "Project should be marked initialized after completion",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: "recursive-factory" });

    submitProjectKickoff({
      projectId: project.id,
      userId: "u-admin",
      prompt: "Create a fraud detection service for suspicious job postings."
    });
    const completed = await completeProjectInitialization({
      projectId: project.id,
      userId: "u-admin",
      repositoryName: "fraud-detection-service"
    });

    expect(completed.ok).toBe(true);
    if (!completed.ok) {
      return;
    }
    expect(completed.value.repository.name).toBe("fraud-detection-service");
    expect(completed.value.project.initializationRepositoryId).toBe(completed.value.repository.id);
    expect(completed.value.project.initializationAcceptedRepoName).toBe("fraud-detection-service");
    expect(completed.value.project.initializedAt).toBeTruthy();
    expect(isProjectInitializationRequired(project.id)).toBe(false);
  });

  it("does not require initialization when module repositories already exist", () => {
    const project = createProject({
      name: "With Modules",
      description: "Project has module repositories",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });

    const moduleRepository = createModuleRepository({
      projectId: project.id,
      name: "Orders Service",
      description: "Initial module"
    });

    expect(moduleRepository).toBeTruthy();
    expect(isProjectInitializationRequired(project.id)).toBe(false);
  });

  it("rejects empty kickoff prompts and keeps project uninitialized", () => {
    const project = createProject({
      name: "Invalid Kickoff",
      description: "Project should stay uninitialized",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });

    const updated = submitProjectKickoff({
      projectId: project.id,
      userId: "u-admin",
      prompt: "   "
    });

    expect(updated).toBeUndefined();
    expect(getProjectById(project.id)?.initializedAt).toBeUndefined();
    expect(isProjectInitializationRequired(project.id)).toBe(true);
  });

  it("rejects empty repository names during completion", async () => {
    const project = createProject({
      name: "Invalid Repo Name",
      description: "Project should reject empty repo names",
      githubOrg: "recursive-factory",
      createdByUserId: "u-admin"
    });

    submitProjectKickoff({
      projectId: project.id,
      userId: "u-admin",
      prompt: "Build a notification processor."
    });
    const completed = await completeProjectInitialization({
      projectId: project.id,
      userId: "u-admin",
      repositoryName: "   "
    });

    expect(completed.ok).toBe(false);
    if (completed.ok) {
      return;
    }
    expect(completed.error).toBe("invalid_input");
    expect(isProjectInitializationRequired(project.id)).toBe(true);
  });
});
