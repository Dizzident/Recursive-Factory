import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getDb } from "@/lib/db/connection";
import { createSessionWorktree, findRescueBranch, integrationHoldPath, integrationWorktreePath, projectCheckoutPaths } from "@/lib/git-worktrees";
import { ensureProjectUnixIdentity, writeDefaultGitIdentity } from "@/lib/project-user-runtime";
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
  deleteProjectCleanup,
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
import { FACTORY_ONLY_OWNER_TEMPLATE_KEYS, OWNER_TEMPLATES } from "@/lib/playbooks/owner-templates";

import { mirrorExists, seedMirror, stubMirrorRoot } from "./git-mirror-helpers";
import { playbookInput } from "./playbooks-helpers";
import { makeTempDir } from "./temp";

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
    // This project is not the factory's own, so it gets none of the factory-only templates.
    const everywhere = OWNER_TEMPLATES.filter(({ templateKey }) => !FACTORY_ONLY_OWNER_TEMPLATE_KEYS.has(templateKey));
    const markers = () => everywhere.map(({ templateKey }) => readMetadataValue(`owner_template_installed:${projectId}:${templateKey}`));
    expect(installOwnerTemplatesForProject(projectId, { enableSchedules: false })).toBe(3);
    expect(markers().every(Boolean)).toBe(true);

    const result = await deleteProjectWithOptions({
      projectId,
      actorUserId: "u-admin",
      projectNameConfirmation: "Owner Reborn",
      deleteRepositories: false
    });
    expect(result.ok).toBe(true);
    expect.soft(markers(), "markers").toEqual(everywhere.map(() => undefined));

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

// Real git against local repositories. As root the project user could not read the temp dir.
describe.skipIf(process.getuid?.() === 0)("worktrees on project deletion", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd, encoding: "utf8" }).trim();
  let root: string;

  beforeEach(() => {
    root = makeTempDir("rf-delete-");
    vi.stubEnv("RF_SOURCE_CODE_ROOT", root);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** A project with a shared checkout, one session worktree and the integration worktree. */
  async function seed(name: string) {
    const projectId = createProject({ name, description: "d", githubOrg: "recursive-factory", createdByUserId: "u-admin" }).id;
    const sessionId = createSession({ projectId, userId: "u-admin", agentId: "a-fullstack", initialPrompt: name }).id;
    const { sharedRepoPath } = projectCheckoutPaths(root, projectId);
    mkdirSync(sharedRepoPath, { recursive: true });
    writeDefaultGitIdentity(ensureProjectUnixIdentity(projectId));
    execFileSync("git", ["init", "-q", "-b", "main", sharedRepoPath]);
    writeFileSync(join(sharedRepoPath, ".gitignore"), "node_modules\n.env\n");
    git(sharedRepoPath, "add", "-A");
    git(sharedRepoPath, "commit", "-q", "-m", "base");
    const made = await createSessionWorktree({ projectId, sessionId, sourceCodeRoot: root, defaultBranch: "main", mode: "real", skipInstall: true });
    if (!made.ok) {
      throw new Error(made.errorDescription);
    }
    const integration = integrationWorktreePath(root, projectId);
    git(sharedRepoPath, "worktree", "add", "-q", "-b", "rf/integration", integration, "main");
    const remove = async (overrides: Partial<Parameters<typeof deleteProjectWithOptions>[0]> = {}) => {
      const result = await deleteProjectWithOptions({ projectId, actorUserId: "u-admin", projectNameConfirmation: name, deleteRepositories: false, gitMode: "real", ...overrides });
      // These tests read the kept folder with the app's own git, which a kept folder's cleanup record refuses
      // (tests/project-cleanup.test.ts covers that refusal).
      deleteProjectCleanup(projectId);
      return result;
    };
    return { projectId, sessionId, sharedRepoPath, worktree: made.path, integration, remove };
  }

  it("removes this project's session and integration worktrees, rescuing uncommitted work but no ignored file", async () => {
    const own = await seed("Worktrees Gone");
    const other = await seed("Worktrees Kept");
    // As a run stopped during a trial merge leaves it.
    const [ownHold, otherHold] = [own, other].map((project) => {
      const hold = integrationHoldPath(root, project.projectId);
      git(project.sharedRepoPath, "worktree", "add", "-q", "--force", "--no-checkout", hold, "rf/integration");
      return hold;
    });
    mkdirSync(join(own.worktree, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(own.worktree, "node_modules", "dep", "index.js"), "x\n");
    writeFileSync(join(own.worktree, ".env"), "IGNORED=1\n");
    writeFileSync(join(own.worktree, "unsaved.txt"), "keep me\n");
    const outside = makeTempDir("rf-outside-");
    writeFileSync(join(outside, "keep.txt"), "mine\n");
    symlinkSync(outside, join(own.worktree, "node_modules", "linked"));

    expect((await own.remove()).ok).toBe(true);

    expect([own.worktree, own.integration, ownHold].map((path) => existsSync(path))).toEqual([false, false, false]);
    expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("mine\n");
    const rescue = findRescueBranch(own.projectId, own.sharedRepoPath, own.sessionId, "real")!;
    expect(git(own.sharedRepoPath, "show", `${rescue}:unsaved.txt`)).toBe("keep me");
    expect(git(own.sharedRepoPath, "ls-tree", "-r", "--name-only", rescue).split("\n").sort()).toEqual([".gitignore", "unsaved.txt"]);
    expect(git(own.sharedRepoPath, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
    expect([other.worktree, other.integration, otherHold].map((path) => existsSync(path))).toEqual([true, true, true]);
  });

  it("leaves a linked folder and its target alone", async () => {
    const own = await seed("Linked Away");
    const other = await seed("Link Target");
    writeFileSync(join(other.worktree, "unsaved.txt"), "theirs\n");
    // Both folders of the deleted project now lead into another project's.
    renameSync(own.worktree, `${own.worktree}-moved`);
    symlinkSync(other.worktree, own.worktree);
    renameSync(own.integration, `${own.integration}-moved`);
    symlinkSync(other.integration, own.integration);

    expect((await own.remove()).ok).toBe(true);

    expect(readFileSync(join(other.worktree, "unsaved.txt"), "utf8")).toBe("theirs\n");
    expect([own.worktree, own.integration, other.integration].map((path) => existsSync(path))).toEqual([true, true, true]);
    expect(findRescueBranch(other.projectId, other.sharedRepoPath, other.sessionId, "real")).toBeUndefined();
  });

  it("leaves a folder git does not know, and one redirected to the shared checkout", async () => {
    const own = await seed("Unregistered");
    const stray = join(projectCheckoutPaths(root, own.projectId).worktreesRoot, "s-stray");
    mkdirSync(stray);
    writeFileSync(join(stray, "keep.txt"), "mine\n");
    writeFileSync(join(own.worktree, ".git"), `gitdir: ${join(own.sharedRepoPath, ".git")}\n`);
    writeFileSync(join(own.worktree, "unsaved.txt"), "still here\n");
    const head = git(own.sharedRepoPath, "symbolic-ref", "HEAD");

    expect((await own.remove()).ok).toBe(true);

    expect(readFileSync(join(stray, "keep.txt"), "utf8")).toBe("mine\n");
    expect(readFileSync(join(own.worktree, "unsaved.txt"), "utf8")).toBe("still here\n");
    expect(git(own.sharedRepoPath, "symbolic-ref", "HEAD")).toBe(head);
    expect(existsSync(own.integration)).toBe(false);
  });

  it("leaves a folder redirected to another worktree's git directory, and that worktree's branch", async () => {
    const own = await seed("Borrowed Git Dir");
    writeFileSync(join(own.worktree, ".git"), `gitdir: ${join(own.sharedRepoPath, ".git", "worktrees", "integration")}\n`);
    writeFileSync(join(own.worktree, "unsaved.txt"), "still here\n");

    expect((await own.remove()).ok).toBe(true);

    expect(readFileSync(join(own.worktree, "unsaved.txt"), "utf8")).toBe("still here\n");
    expect(findRescueBranch(own.projectId, own.sharedRepoPath, own.sessionId, "real")).toBeUndefined();
    expect(existsSync(own.integration)).toBe(false);
  });

  const commitIn = (repo: string) => {
    writeFileSync(join(repo, "inner.txt"), "work\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "inner work");
  };

  it.each([
    [
      "a nested repository",
      (worktree: string) => {
        execFileSync("git", ["init", "-q", "-b", "main", join(worktree, "nested")]);
        commitIn(join(worktree, "nested"));
      }
    ],
    [
      "a nested repository already committed",
      (worktree: string) => {
        execFileSync("git", ["init", "-q", "-b", "main", join(worktree, "nested")]);
        commitIn(join(worktree, "nested"));
        git(worktree, "add", "nested");
        git(worktree, "commit", "-q", "-m", "link");
      }
    ],
    [
      "a submodule with its own commits",
      (worktree: string) => {
        const library = makeTempDir("rf-library-");
        execFileSync("git", ["init", "-q", "-b", "main", library]);
        commitIn(library);
        git(worktree, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "lib");
        git(worktree, "commit", "-q", "-m", "add submodule");
        git(join(worktree, "lib"), "commit", "-q", "--allow-empty", "-m", "only here");
      }
    ],
    [
      "a commit on a detached HEAD",
      (worktree: string) => {
        git(worktree, "checkout", "-q", "--detach");
        git(worktree, "commit", "-q", "--allow-empty", "-m", "only here");
      }
    ],
    [
      "an edit hidden by skip-worktree",
      (worktree: string) => {
        git(worktree, "update-index", "--skip-worktree", ".gitignore");
        writeFileSync(join(worktree, ".gitignore"), "hidden edit\n");
      }
    ],
    [
      "an edit hidden by assume-unchanged",
      (worktree: string) => {
        git(worktree, "update-index", "--assume-unchanged", ".gitignore");
        writeFileSync(join(worktree, ".gitignore"), "hidden edit\n");
      }
    ]
  ] as const)("keeps a session worktree that holds %s", async (_label, make) => {
    const own = await seed("Holds More");
    make(own.worktree);

    expect((await own.remove()).ok).toBe(true);

    expect(existsSync(own.worktree)).toBe(true);
    expect(existsSync(own.integration)).toBe(false);
  });

  it("keeps a worktree whose git directory was pointed at a copy of the repository", async () => {
    const own = await seed("Copied Common Dir");
    const copy = join(makeTempDir("rf-copy-"), "copy.git");
    cpSync(join(own.sharedRepoPath, ".git"), copy, { recursive: true });
    writeFileSync(join(own.sharedRepoPath, ".git", "worktrees", own.sessionId, "commondir"), `${copy}\n`);
    writeFileSync(join(own.worktree, "unsaved.txt"), "still here\n");

    expect((await own.remove()).ok).toBe(true);

    expect(readFileSync(join(own.worktree, "unsaved.txt"), "utf8")).toBe("still here\n");
  });

  it("removes nothing when the worktrees folder is a link", async () => {
    const own = await seed("Linked Root");
    const { worktreesRoot } = projectCheckoutPaths(root, own.projectId);
    renameSync(worktreesRoot, `${worktreesRoot}-moved`);
    symlinkSync(`${worktreesRoot}-moved`, worktreesRoot);

    expect((await own.remove()).ok).toBe(true);
    expect(existsSync(own.worktree)).toBe(true);
  });

  it.each([
    ["a user without access", { actorUserId: "u-power" }],
    ["a wrong confirmation", { projectNameConfirmation: "refused" }],
    [
      "a GitHub failure",
      { deleteRepositories: true, deleteRemoteRepository: async () => ({ ok: false as const, error: "github_api_failure" as const, errorDescription: "down" }) }
    ]
  ] as const)("removes nothing for %s", async (_label, overrides) => {
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: "recursive-factory" });
    const own = await seed("Refused");

    expect((await own.remove(overrides)).ok).toBe(false);

    expect([own.worktree, own.integration].map((path) => existsSync(path))).toEqual([true, true]);
  });
});
