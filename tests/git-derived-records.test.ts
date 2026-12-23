/** The derived-commit records (lib/git-derived-records.ts) and their deletion with a project or repository. */
import { describe, expect, it } from "vitest";

import { getDb } from "@/lib/db/connection";
import { listDerivedRecords, saveDerivedRecord } from "@/lib/git-derived-records";
import {
  connectGithubForUserOrg,
  createModuleRepository,
  deleteProjectRepositoryWithOptions,
  deleteProjectWithOptions,
  initializeProjectWithGithub,
  listRepositoriesForProject
} from "@/lib/mock-db";

const ORG = "factory-test";
const record = { derived: "a".repeat(40), source: "b".repeat(40), branch: "rf/session-s-1" };
const count = () => (getDb().prepare("SELECT COUNT(*) AS n FROM records WHERE type = 'git_derived_commit'").get() as { n: number }).n;

async function project(name: string) {
  connectGithubForUserOrg({ userId: "u-admin", githubOrg: ORG, accessToken: "token-a" });
  const created = await initializeProjectWithGithub({ name, description: "d", githubOrg: ORG, createdByUserId: "u-admin" });
  if (!created.ok) throw new Error(created.errorDescription);
  return created.value;
}

describe("derived-commit records", () => {
  it("keeps one record per derived commit, by project and lower-cased repository", () => {
    saveDerivedRecord("p-a", { owner: "O", name: "R" }, record);
    saveDerivedRecord("p-a", { owner: "o", name: "r" }, { ...record, source: "c".repeat(40) });
    expect(listDerivedRecords("p-a", { owner: "o", name: "R" })).toEqual([expect.objectContaining({ source: "c".repeat(40) })]);
    expect(listDerivedRecords("p-b", { owner: "o", name: "r" })).toEqual([]);
    expect(listDerivedRecords("p-a", { owner: "o", name: "other" })).toEqual([]);
  });

  it("stores nothing that is not a commit id", () => {
    saveDerivedRecord("p-a", { owner: "o", name: "r" }, { ...record, derived: "refs/heads/main" });
    saveDerivedRecord("p-a", { owner: "o", name: "r" }, { ...record, source: "" });
    expect(count()).toBe(0);
  });

  it("goes with its project, and no other project's does", async () => {
    const gone = await project("Records Gone");
    const kept = await project("Records Kept");
    for (const { id } of [gone, kept]) saveDerivedRecord(id, { owner: ORG, name: "x" }, record);

    const result = await deleteProjectWithOptions({ projectId: gone.id, actorUserId: "u-admin", projectNameConfirmation: gone.name, deleteRepositories: false });

    expect(result).toMatchObject({ ok: true });
    expect(listDerivedRecords(gone.id, { owner: ORG, name: "x" })).toEqual([]);
    expect(listDerivedRecords(kept.id, { owner: ORG, name: "x" })).toHaveLength(1);
  });

  it.each([
    ["goes with its repository", false, 0],
    ["stays while another repository of the project names the same GitHub repository", true, 1]
  ])("%s", async (_label, shared, left) => {
    const owner = await project("Records Repo");
    expect(createModuleRepository({ projectId: owner.id, name: "module-one", description: "d" })).toBeDefined();
    const mod = listRepositoriesForProject(owner.id).find((repository) => repository.repositoryType === "module")!;
    const parent = listRepositoriesForProject(owner.id).find((repository) => repository.repositoryType === "parent")!;
    if (shared) {
      getDb().prepare("UPDATE repositories SET github_repo_name = ? WHERE id = ?").run(mod.githubRepoName.toUpperCase(), parent.id);
    }
    const github = { owner: mod.githubOrg, name: mod.githubRepoName };
    saveDerivedRecord(owner.id, github, record);
    saveDerivedRecord(owner.id, { owner: ORG, name: "unrelated" }, record);

    const result = await deleteProjectRepositoryWithOptions({
      projectId: owner.id,
      repositoryId: mod.id,
      actorUserId: "u-admin",
      repositoryNameConfirmation: mod.name,
      deleteRemoteRepository: false,
      removeSubmoduleAndCommitParentFn: () => ({ ok: true, value: { committed: true } })
    });

    expect(result).toMatchObject({ ok: true });
    expect(listDerivedRecords(owner.id, github)).toHaveLength(left);
    expect(listDerivedRecords(owner.id, { owner: ORG, name: "unrelated" })).toHaveLength(1);
  });
});
