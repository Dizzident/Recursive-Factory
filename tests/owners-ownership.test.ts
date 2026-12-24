import { describe, expect, it } from "vitest";

import { CURRENT_DATA_SCHEMA_VERSION, getDataSchemaVersionForTests, installOwnerTemplatesForAllProjects, installOwnerTemplatesForProject, listAllProjects, listPlaybooks, createPlaybook, updatePlaybook, deletePlaybook, getPlaybook } from "@/lib/mock-db";
import { detectOwnershipOverlap, findOwnersForPaths, matchesPattern, normalizePattern, normalizeRepoPath, parsePatterns, patternsOverlap } from "@/lib/playbooks/ownership";
import { OWNER_TEMPLATES } from "@/lib/playbooks/owner-templates";
import { makeFactoryProject, makePlaybook, playbookInput } from "./playbooks-helpers";

describe("path patterns", () => {
  it("normalises and rejects unsafe paths", () => {
    expect(normalizeRepoPath("./docs//a/./b.md")).toBe("docs/a/b.md");
    for (const bad of ["", "  ", "../x", "docs/../../x", "/etc/passwd", "C:\\x"]) expect(normalizeRepoPath(bad), bad).toBeUndefined();
    expect(normalizePattern("docs/security/")).toBe("docs/security/**");
    expect(parsePatterns("Owned", ["docs/**", "", "../x", "docs/**"]).errors).toHaveLength(2);
    expect(parsePatterns("Owned", ["docs/**", "docs/**"]).patterns).toEqual(["docs/**"]);
  });

  it("matches CODEOWNERS-style globs", () => {
    expect(matchesPattern("docs/architecture/**", "docs/architecture/a/b.md")).toBe(true);
    expect(matchesPattern("docs/architecture/**", "docs/other.md")).toBe(false);
    expect(matchesPattern("lib/*.ts", "lib/a.ts")).toBe(true);
    expect(matchesPattern("lib/*.ts", "lib/sub/a.ts")).toBe(false);
    expect(matchesPattern("**/actions.ts", "app/x/actions.ts")).toBe(true);
    expect(matchesPattern("**/actions.ts", "actions.ts")).toBe(true);
    expect(matchesPattern("Dockerfile", "Dockerfile")).toBe(true);
    expect(matchesPattern("lib/claude", "lib/claude/one-shot.ts")).toBe(true);
    expect(matchesPattern("lib/a?.ts", "lib/ab.ts")).toBe(true);
    expect(matchesPattern("docs/**", "../docs/a.md")).toBe(false);
  });

  it("finds owners for changed files and detects overlaps", () => {
    const a = { id: "a", name: "A", projectId: "p", ownedPaths: ["docs/architecture/**"], reviewPaths: ["lib/mock-db.ts"] };
    const b = { id: "b", name: "B", projectId: "p", ownedPaths: ["docs/security/**"], reviewPaths: ["Dockerfile", "lib/mock-db.ts"] };
    const found = findOwnersForPaths([a, b], ["lib/mock-db.ts", "docs/security/policy.md", "README.md"]);
    expect(found.map((m) => [m.playbook.id, m.owned, m.watched])).toEqual([
      ["a", [], ["lib/mock-db.ts"]],
      ["b", ["docs/security/policy.md"], ["lib/mock-db.ts"]]
    ]);
    expect(patternsOverlap("docs/**", "docs/a/**")).toBe(true);
    expect(patternsOverlap("docs/architecture/**", "docs/security/**")).toBe(false);
    expect(patternsOverlap("docs/x.md", "docs/**")).toBe(true);
    expect(detectOwnershipOverlap({ ...a, id: "c", ownedPaths: ["docs/**"] }, [a, b]).map((c) => c.playbookId)).toEqual(["a", "b"]);
    expect(detectOwnershipOverlap({ ...a, id: "c", ownedPaths: ["x/**"], reviewPaths: ["docs/**"] }, [a, b])).toEqual([]);
  });
});

describe("owner playbook validation", () => {
  it("needs the owner flag with paths, validates patterns and refuses overlapping owned paths", () => {
    const project = makeFactoryProject();
    const base = { projectId: project.id };
    expect(createPlaybook(playbookInput({ ...base, ownedPaths: ["docs/a/**"] })).ok).toBe(false);
    expect(createPlaybook(playbookInput({ ...base, owner: true })).ok).toBe(false);
    const bad = createPlaybook(playbookInput({ ...base, owner: true, ownedPaths: ["../etc", "/abs"] }));
    expect(bad.ok).toBe(false);

    const first = createPlaybook(playbookInput({ ...base, name: "One", owner: true, ownedPaths: ["docs/one/**"], reviewPaths: ["lib/**"] }));
    expect(first.ok).toBe(true);
    const clash = createPlaybook(playbookInput({ ...base, name: "Two", owner: true, ownedPaths: ["docs/one/sub/**"] }));
    expect(clash).toMatchObject({ ok: false });
    expect(!clash.ok && clash.errors.join(" ")).toContain("already owns");
    // review paths may overlap; another project may own the same path
    expect(createPlaybook(playbookInput({ ...base, name: "Three", owner: true, ownedPaths: ["docs/three/**"], reviewPaths: ["lib/**"] })).ok).toBe(true);
    const other = makeFactoryProject();
    expect(createPlaybook(playbookInput({ projectId: other.id, name: "Four", owner: true, ownedPaths: ["docs/one/**"] })).ok).toBe(true);
    // editing keeps its own paths valid; widening into someone else's is refused
    const one = first.ok ? first.value : undefined;
    const { id: _id, createdAt: _c, updatedAt: _u, templateKey: _t, ...fields } = one!;
    expect(updatePlaybook(one!.id, { ...fields, ownedPaths: ["docs/one/**", "docs/three/**"] })).toMatchObject({ ok: false });
    expect(updatePlaybook(one!.id, { ...fields, ownedPaths: ["docs/one/**", "docs/new/**"] })).toMatchObject({ ok: true });
  });
});

describe("owner templates", () => {
  it("ship an Architect, a Security owner, a UX Designer and a Quality Manager with disjoint owned paths, and the Team Manager owning none", () => {
    expect(OWNER_TEMPLATES.map((t) => t.name)).toEqual(["Architect", "Security", "UX Designer", "Quality Manager", "Team Manager"]);
    const [architect, security] = OWNER_TEMPLATES;
    expect(architect.ownedPaths).toEqual(["docs/architecture/**", "docs/decisions/**"]);
    expect(security.ownedPaths).toEqual(["docs/security/**"]);
    for (const path of ["lib/mock-db.ts", "lib/scheduler.ts", "lib/startup.ts", "lib/claude/one-shot.ts", "SPEC.md", "IMPLEMENTATION_PLAN.md", "package.json"]) {
      expect(findOwnersForPaths([{ id: "x", projectId: "p", ...architect }], [path]), path).toHaveLength(1);
    }
    for (const path of ["lib/project-user-runtime.ts", "lib/git-runtime.ts", "lib/git-network.ts", "Dockerfile", "docker-compose.yml", "package-lock.json", "app/(workspace)/x/actions.ts", "lib/logging/logger.ts", "scripts/container-entrypoint.sh", "lib/auth.ts"]) {
      expect(findOwnersForPaths([{ id: "x", projectId: "p", ...security }], [path]), path).toHaveLength(1);
    }
    expect(security.collectors[0]).toBe("owned_documents");
    expect(architect.collectors[0]).toBe("owned_documents");
  });

  it("are installed for a project once, schedules as asked, without clobbering edits or deletions", () => {
    const project = makeFactoryProject();
    expect(installOwnerTemplatesForProject(project.id, { enableSchedules: false })).toBe(5);
    const owners = listPlaybooks({ projectIds: [project.id] });
    expect(owners.map((p) => p.name).sort()).toEqual(["Architect", "Quality Manager", "Security", "Team Manager", "UX Designer"]);
    // The Team Manager is installed with the owners but is not one.
    expect(owners.filter((p) => !p.owner).map((p) => p.name)).toEqual(["Team Manager"]);
    // The first project of this name is the factory's own, where the UX Designer's and Quality Manager's schedules start on.
    expect(project.id).toBe("p-recursive-factory");
    expect(owners.filter((p) => p.enabled).map((p) => p.name).sort()).toEqual(["Quality Manager", "Team Manager", "UX Designer"]);
    const architect = owners.find((p) => p.name === "Architect")!;
    expect(installOwnerTemplatesForProject(project.id, { enableSchedules: false })).toBe(0);
    deletePlaybook(architect.id);
    installOwnerTemplatesForAllProjects();
    expect(getPlaybook(architect.id)).toBeUndefined();
    expect(listPlaybooks({ projectIds: [project.id] }).map((p) => p.name).sort()).toEqual(["Quality Manager", "Security", "Team Manager", "UX Designer"]);
    const enabled = makeFactoryProject();
    installOwnerTemplatesForProject(enabled.id, { enableSchedules: true });
    expect(listPlaybooks({ projectIds: [enabled.id] }).every((p) => p.enabled)).toBe(true);
  });

  it("skip a template whose owned paths overlap an existing playbook", () => {
    const project = makeFactoryProject();
    makePlaybook({ projectId: project.id, name: "Mine", owner: true, ownedPaths: ["docs/**"] });
    installOwnerTemplatesForProject(project.id, { enableSchedules: false });
    // The Team Manager owns no path, so nothing overlaps it.
    expect(listPlaybooks({ projectIds: [project.id] }).map((p) => p.name).sort()).toEqual(["Mine", "Team Manager"]);
  });

  it("reach existing projects at start-up (upgrade to schema v9), disabled", () => {
    expect(getDataSchemaVersionForTests()).toBe(CURRENT_DATA_SCHEMA_VERSION);
    const count = installOwnerTemplatesForAllProjects();
    expect(count).toBeGreaterThan(0);
    for (const project of listAllProjects()) {
      const owners = listPlaybooks({ projectIds: [project.id] }).filter((p) => p.owner);
      expect(owners.length, project.id).toBe(3);
      // The exceptions: the UX Designer's and Quality Manager's schedules are on in the factory's own project.
      expect(owners.filter((p) => p.enabled).map((p) => p.templateKey)).toEqual(project.id === "p-recursive-factory" ? ["ux-designer-owner"] : []);
    }
  });
});
