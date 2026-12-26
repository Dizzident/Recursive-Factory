import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { collectOwnedDocuments } from "@/lib/playbooks/collectors/owned-documents";
import { ARCHITECT_TEMPLATE, OWNER_DOC_PATHS, QUALITY_MANAGER_TEMPLATE, SECURITY_TEMPLATE, UX_DESIGNER_TEMPLATE } from "@/lib/playbooks/owner-templates";
import type { Playbook, Project } from "@/lib/types";
import { makeTempDir } from "./temp";

const PROJECT = { id: "p-docs" } as Project;
const owner = (ownedPaths: readonly string[]) => ({ id: "pb-owner", projectId: PROJECT.id, ownedPaths: [...ownedPaths] }) as unknown as Playbook;
const load = (ownedPaths: readonly string[], repoRoot = process.cwd()) => collectOwnedDocuments({ project: PROJECT, playbook: owner(ownedPaths), now: new Date(), repoRoot });

/** The files the collector showed in full or in part, the ones it could not load, and the ones the size cap left out. */
function shown(text: string) {
  const headings = [...text.matchAll(/^### (\S+)\n(.*)$/gm)];
  const omitted = /\(documents not shown, size cap: ([^)]*)\)/.exec(text)?.[1]?.split(", ") ?? [];
  return {
    loaded: headings.filter(([, , first]) => !first.startsWith("(unreadable")).map(([, path]) => path),
    unreadable: headings.filter(([, , first]) => first.startsWith("(unreadable")).map(([, path]) => path),
    omitted
  };
}

describe("what the owners load of this repository's documents", () => {
  it("shows Security the threat model, the policy and the list of known gaps, each loaded, not cut out by size", () => {
    const { loaded, unreadable, omitted } = shown(load(OWNER_DOC_PATHS.security));
    expect(loaded).toEqual(expect.arrayContaining(["docs/security/threat-model.md", "docs/security/policy.md", "docs/security/known-gaps/index.md", "docs/security/host-safety-list.md"]));
    expect(unreadable).toEqual([]);
    expect(omitted).toEqual([]);
    expect(load(OWNER_DOC_PATHS.security)).toContain("Each known gap is a file of its own");
  });

  it("does not spend Security's room on the frozen change log or on each gap's own file, and says so", () => {
    const text = load(OWNER_DOC_PATHS.security);
    expect(text).not.toContain("### docs/security/change-log.md");
    expect(text).not.toContain("### docs/security/known-gaps/001.md");
    expect(text).toContain("docs/security/change-log.md (frozen history");
    expect(text).toContain("docs/security/known-gaps/*.md (listed in docs/security/known-gaps/index.md");
  });

  it("loads no owner document of this repository as larger than the limit", () => {
    for (const template of [ARCHITECT_TEMPLATE, SECURITY_TEMPLATE, UX_DESIGNER_TEMPLATE, QUALITY_MANAGER_TEMPLATE]) {
      expect(shown(load(template.ownedPaths ?? [])).unreadable, template.name).toEqual([]);
    }
  });

  it("shows the Architect the index of decisions rather than one record cut short", () => {
    const text = load(OWNER_DOC_PATHS.architect);
    expect(text).not.toContain("### docs/decisions/0001-sqlite-generic-records.md");
    expect(text).toContain("docs/decisions/*.md (listed in docs/decisions/index.md");
    // Overviews and indexes come first, so the shared room shows the map before any one long document.
    expect(shown(text).loaded.slice(0, 2)).toEqual(["docs/architecture/overview.md", "docs/decisions/index.md"]);
  });

  it("still loads a gap file, a record or the old change log of a project that has no index for them", () => {
    const root = makeTempDir("rf-owned-docs-");
    const files: Record<string, string> = {
      "docs/security/known-gaps/001.md": "1. **Only gap.** Text.\n",
      "docs/security/change-log.md": "# Security change log\n\n- a line\n",
      "docs/decisions/0001-start.md": "# 0001 Start\n"
    };
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
    expect(shown(load(OWNER_DOC_PATHS.security, root)).loaded).toEqual(["docs/security/change-log.md", "docs/security/known-gaps/001.md"]);
    expect(shown(load(OWNER_DOC_PATHS.architect, root)).loaded).toEqual(["docs/decisions/0001-start.md"]);
  });
});
