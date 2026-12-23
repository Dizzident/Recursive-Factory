import { rmSync } from "node:fs";
import { join } from "node:path";

import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";

import { cloneOrUpdateParentRepository } from "@/lib/git-runtime";
import {
  appendAutopilotAudit,
  connectGithubForUserOrg,
  getAutopilotCounter,
  importProjectFromGithub,
  incrementAutopilotCounter,
  initializeProjectWithGithub,
  listAutopilotAudit,
  listPlaybooks,
  listUsers
} from "@/lib/mock-db";

// tests/setup.ts has already loaded lib/mock-db with the real git-runtime; load it again so the mock applies.
vi.hoisted(() => {
  vi.resetModules();
});

vi.mock("@/lib/git-runtime",async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/git-runtime")>();
  return { ...actual, cloneOrUpdateParentRepository: vi.fn(actual.cloneOrUpdateParentRepository) };
});

const name = "Rollback Probe";
const projectId = "p-rollback-probe";
const counterKey = `failures:playbook:pb-architect-owner-rollback-probe`;
const org = "factory-test";

/** Reads the database directly: `ensureInterventionPolicy` would create the policy while checking for it. */
function storedRows(): { policy: unknown; markers: unknown[] } {
  const database = new Database(process.env.RF_TEST_DB_PATH!, { readonly: true });
  try {
    return {
      policy: database.prepare("SELECT json FROM records WHERE type = 'intervention_policy' AND id = ?").get(projectId),
      markers: database.prepare("SELECT key FROM metadata WHERE key LIKE ?").all(`owner_template_installed:${projectId}:%`)
    };
  } finally {
    database.close();
  }
}

function storedPolicy(): { actingUserId?: string } {
  return JSON.parse((storedRows().policy as { json: string }).json) as { actingUserId?: string };
}

/** Fails the clone once, after the project, its policy and its owner playbooks exist. */
function failNextClone(): void {
  vi.mocked(cloneOrUpdateParentRepository).mockImplementationOnce(() => {
    expect(storedRows().policy).toBeDefined();
    expect(storedRows().markers).toHaveLength(3);
    incrementAutopilotCounter(counterKey);
    appendAutopilotAudit({ projectId, actor: "autopilot", ruleId: "test", kind: "recorded", summary: "Kept", outcome: "kept" });
    return { ok: false, error: "git_failure", errorDescription: "clone failed" };
  });
}

const create = (userId: string) => initializeProjectWithGithub({ name, description: "d", githubOrg: org, createdByUserId: userId });

const importProject = (userId: string) =>
  importProjectFromGithub({
    name,
    description: "d",
    repository: `${org}/existing`,
    createdByUserId: userId,
    fetchRepository: async () => ({
      ok: true,
      value: {
        id: "424242",
        owner: org,
        name: "existing",
        githubUrl: `https://github.com/${org}/existing`,
        defaultBranch: "main",
        canPush: true,
        archived: false
      }
    })
  });

function expectRolledBack(): void {
  expect(storedRows()).toEqual({ policy: undefined, markers: [] });
  expect(getAutopilotCounter(counterKey)).toBe(0);
  expect(listAutopilotAudit(projectId).map((entry) => entry.summary)).toEqual(["Kept"]);
}

function expectFreshProject(userId: string): void {
  expect(listPlaybooks({ projectIds: [projectId] }).map((playbook) => playbook.id).sort()).toEqual([
    "pb-architect-owner-rollback-probe",
    "pb-security-owner-rollback-probe",
    "pb-ux-designer-owner-rollback-probe"
  ]);
  expect(storedPolicy().actingUserId).toBe(userId);
}

afterEach(() => {
  vi.mocked(cloneOrUpdateParentRepository).mockClear();
  rmSync(join(process.env.RF_SOURCE_CODE_ROOT!, projectId), { recursive: true, force: true });
});

describe.each([
  ["creation", create],
  ["GitHub import", importProject]
])("rollback of a failed project %s", (_label, run) => {
  it("removes the policy, counters and owner markers, keeps the audit, and lets a retry start clean", async () => {
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: org, accessToken: "token-a" });
    failNextClone();

    expect(await run("u-admin")).toMatchObject({ ok: false, error: "git_failure" });
    expect(cloneOrUpdateParentRepository).toHaveBeenCalledTimes(1);
    expectRolledBack();

    expect(await run("u-admin")).toMatchObject({ ok: true, value: { id: projectId } });
    expectFreshProject("u-admin");
  });

  it("gives a retry by another user a policy that acts as that user", async () => {
    const other = listUsers().find((user) => user.id !== "u-admin")!.id;
    connectGithubForUserOrg({ userId: "u-admin", githubOrg: org, accessToken: "token-a" });
    connectGithubForUserOrg({ userId: other, githubOrg: org, accessToken: "token-b" });
    failNextClone();

    expect(await run("u-admin")).toMatchObject({ ok: false, error: "git_failure" });
    expectRolledBack();

    expect(await run(other)).toMatchObject({ ok: true, value: { id: projectId } });
    expectFreshProject(other);
  });
});
