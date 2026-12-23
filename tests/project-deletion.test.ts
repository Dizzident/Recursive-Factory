import { chmodSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getDb } from "@/lib/db/connection";
import { clearFailures, failureCount, recordFailure, type FailureKind } from "@/lib/autonomy/guards";
import {
  answerDecisionItem,
  appendAutopilotAudit,
  connectGithubForUserOrg,
  createDecisionItem,
  createImprovementTaskFromPlaybook,
  createPlaybook,
  findDecisionByKey,
  getInterventionPolicy,
  listAutopilotAudit,
  recordSessionReflection,
  createModuleRepository,
  createProject,
  createSession,
  deleteProjectWithOptions,
  getProjectById,
  installOwnerTemplatesForProject,
  listDocumentationNodes,
  listImprovementTasks,
  listPlaybooks,
  listProjectsForUser,
  listRepositoriesForProject,
  listSessionsForProject,
  listTouchpointsForRepository,
  readMetadataValue
} from "@/lib/mock-db";
import { OWNER_TEMPLATES } from "@/lib/playbooks/owner-templates";

import { mirrorExists, seedMirror, stubMirrorRoot } from "./git-mirror-helpers";
import { playbookInput } from "./playbooks-helpers";

/** A project with one of every autonomy record, including a failure counter for each kind of record it can point at. */
function seedAutonomyData(name: string) {
  const projectId = createProject({ name, description: name, githubOrg: "recursive-factory", createdByUserId: "u-admin" }).id;
  const sessionId = createSession({ projectId, userId: "u-admin", agentId: "a-fullstack", initialPrompt: name }).id;
  const playbook = createPlaybook(playbookInput({ projectId }));
  if (!playbook.ok) {
    throw new Error("playbook not created");
  }
  const reflectionTask = recordSessionReflection(sessionId, "reflection", [
    { type: "application_update", description: `${name} from session`, proposedChange: "change" }
  ])!.tasks[0];
  const playbookTask = createImprovementTaskFromPlaybook({ projectId, runId: "pr-1", title: `${name} from run`, detail: "d", recommendation: "r" })!;

  appendAutopilotAudit({ projectId, actor: "autopilot", ruleId: "plan_approval", kind: "automatic", summary: name, outcome: "approved" });
  const counters: Array<[FailureKind, string]> = [
    ["session", sessionId],
    ["resume", sessionId],
    ["checks", sessionId],
    ["owner_review", sessionId],
    ["integration_update", sessionId],
    ["playbook", playbook.value.id],
    ["task", reflectionTask.id],
    ["task", playbookTask.id]
  ];
  for (const [kind, refId] of counters) {
    recordFailure(kind, refId);
  }

  for (const dedupeKey of ["open", "answered"]) {
    const item = createDecisionItem({
      projectId,
      title: `${name} ${dedupeKey}`,
      detail: "d",
      severity: "warning",
      decision: { question: "q", options: [], ruleId: "plan_approval", dedupeKey, batchId: "b", action: { type: "approve_plan", sessionId } }
    });
    if (dedupeKey === "answered") {
      answerDecisionItem(item.id, { optionId: "yes", answeredByUserId: "u-admin", answeredAt: new Date().toISOString() });
    }
  }

  return { projectId, counters };
}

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

  it("removes the project's autonomy records and leaves other projects' records", async () => {
    const doomed = seedAutonomyData("Autonomy Doomed");
    const kept = seedAutonomyData("Autonomy Kept");
    // A counter whose id only starts like one of the deleted project's ids must survive.
    const lookalike = `${doomed.counters[0][1]}0`;
    clearFailures("session", lookalike);
    recordFailure("session", lookalike);

    const result = await deleteProjectWithOptions({
      projectId: doomed.projectId,
      actorUserId: "u-admin",
      projectNameConfirmation: "Autonomy Doomed",
      deleteRepositories: false
    });
    expect(result.ok).toBe(true);

    expect.soft(getInterventionPolicy(doomed.projectId), "policy").toBeUndefined();
    expect.soft(listAutopilotAudit(doomed.projectId), "audit").toEqual([]);
    expect.soft(doomed.counters.filter(([kind, refId]) => failureCount(kind, refId) > 0), "counters").toEqual([]);
    expect.soft(findDecisionByKey(doomed.projectId, "open"), "open decision").toBeUndefined();
    expect.soft(findDecisionByKey(doomed.projectId, "answered"), "answered decision").toBeUndefined();

    expect(getInterventionPolicy(kept.projectId)).toBeTruthy();
    expect(listAutopilotAudit(kept.projectId)).toHaveLength(1);
    expect(kept.counters.map(([kind, refId]) => failureCount(kind, refId))).toEqual(kept.counters.map(() => 1));
    expect(failureCount("session", lookalike)).toBe(1);
    expect(findDecisionByKey(kept.projectId, "open")).toBeTruthy();
    expect(findDecisionByKey(kept.projectId, "answered")).toBeTruthy();
  });

  it("installs the owner playbooks again for a project recreated with the same name", async () => {
    const create = () => createProject({ name: "Owner Reborn", description: "d", githubOrg: "recursive-factory", createdByUserId: "u-admin" }).id;
    const projectId = create();
    const markers = () => OWNER_TEMPLATES.map(({ templateKey }) => readMetadataValue(`owner_template_installed:${projectId}:${templateKey}`));
    expect(installOwnerTemplatesForProject(projectId, { enableSchedules: false })).toBe(3);
    expect(markers().every(Boolean)).toBe(true);

    const result = await deleteProjectWithOptions({
      projectId,
      actorUserId: "u-admin",
      projectNameConfirmation: "Owner Reborn",
      deleteRepositories: false
    });
    expect(result.ok).toBe(true);
    expect.soft(markers(), "markers").toEqual(OWNER_TEMPLATES.map(() => undefined));

    expect(create()).toBe(projectId);
    expect(installOwnerTemplatesForProject(projectId, { enableSchedules: false })).toBe(3);
    expect(listPlaybooks({ projectIds: [projectId] }).map((playbook) => playbook.name)).toEqual(expect.arrayContaining(["Architect", "Security", "UX Designer"]));
  });
});

describe("git mirrors on project deletion", () => {
  let root: string;
  let projectId: string;
  let own: string[];
  let others: string[];

  beforeEach(() => {
    root = stubMirrorRoot();
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: "recursive-factory" });
    projectId = createProject({ name: "Mirrored", description: "d", githubOrg: "recursive-factory", createdByUserId: "u-admin" }).id;
    own = [
      seedMirror(root, projectId, "recursive-factory", "mirrored-parent"),
      // A nested submodule, which no repository record names.
      seedMirror(root, projectId, "someone", "library")
    ];
    others = [seedMirror(root, "p-recursive-core", "recursive-factory", "mirrored-parent")];
  });

  afterEach(() => {
    getDb().exec("DROP TRIGGER IF EXISTS rf_test_fail_delete");
    vi.unstubAllEnvs();
  });

  const remove = (overrides: Partial<Parameters<typeof deleteProjectWithOptions>[0]> = {}) =>
    deleteProjectWithOptions({ projectId, actorUserId: "u-admin", projectNameConfirmation: "Mirrored", deleteRepositories: false, ...overrides });

  it.each([false, true])("removes this project's mirrors only (deleteRepositories=%s)", async (deleteRepositories) => {
    expect((await remove({ deleteRepositories })).ok).toBe(true);

    expect(own.map(mirrorExists)).toEqual([false, false]);
    expect(others.map(mirrorExists)).toEqual([true]);
  });

  it.each([
    ["a user without access", { actorUserId: "u-power" }, "project_access_denied"],
    ["a wrong confirmation", { projectNameConfirmation: "mirrored" }, "project_name_mismatch"],
    [
      "a GitHub failure",
      { deleteRepositories: true, deleteRemoteRepository: async () => ({ ok: false as const, error: "github_api_failure" as const, errorDescription: "down" }) },
      "github_api_failure"
    ]
  ] as const)("removes nothing for %s", async (_label, overrides, error) => {
    expect(await remove(overrides)).toMatchObject({ ok: false, error });
    expect(own.map(mirrorExists)).toEqual([true, true]);
  });

  it("removes nothing for a member whose role may not delete", async () => {
    const result = await deleteProjectWithOptions({
      projectId: "p-recursive-core",
      actorUserId: "u-standard",
      projectNameConfirmation: "Recursive Core",
      deleteRepositories: false
    });
    expect(result).toMatchObject({ ok: false, error: "forbidden_role" });
    expect(others.map(mirrorExists)).toEqual([true]);
  });

  it("removes nothing when the records cannot be deleted", async () => {
    getDb().exec("CREATE TRIGGER rf_test_fail_delete BEFORE DELETE ON records BEGIN SELECT RAISE(ABORT, 'no delete'); END");

    expect(await remove()).toMatchObject({ ok: false, error: "storage_failure" });
    expect(own.map(mirrorExists)).toEqual([true, true]);
  });

  it("still reports success when the mirrors cannot be removed", async () => {
    chmodSync(join(root, "mirrors"), 0o777);

    expect((await remove()).ok).toBe(true);

    expect(getProjectById(projectId)).toBeUndefined();
    expect(own.map(mirrorExists)).toEqual([true, true]);
  });
});
