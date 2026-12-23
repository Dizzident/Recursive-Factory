/** The UX Designer owner: installation, its documents, what it may change and the tasks it raises. Claude is faked. */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import {
  createPlaybookRun,
  getPlaybook,
  installOwnerTemplatesForAllProjects,
  installOwnerTemplatesForProject,
  listImprovementTasks,
  listPlaybooks,
  updatePlaybook
} from "@/lib/mock-db";
import { askOwner } from "@/lib/playbooks/consult";
import { collectOwnedDocuments } from "@/lib/playbooks/collectors/owned-documents";
import { applyPlaybookReport } from "@/lib/playbooks/output";
import { queueOwnerBootstrapTasks } from "@/lib/playbooks/owner-guidance";
import { findOwnersForPaths } from "@/lib/playbooks/ownership";
import { UX_DESIGNER_TEMPLATE } from "@/lib/playbooks/owner-templates";
import { parsePlaybookReport } from "@/lib/playbooks/schema";
import type { Playbook } from "@/lib/types";
import { makeFactoryProject, makePlaybook } from "./playbooks-helpers";
import { makeTempDir } from "./temp";

const owner = (projectId: string, templateKey = "ux-designer-owner") => listPlaybooks({ projectIds: [projectId] }).find((playbook) => playbook.templateKey === templateKey)!;

/** A second project of the same name, so it is not the factory's own. */
function otherProject() {
  makeFactoryProject();
  const project = makeFactoryProject();
  expect(project.id).not.toBe("p-recursive-factory");
  return project;
}

function installed(enableSchedules = false) {
  const project = otherProject();
  installOwnerTemplatesForProject(project.id, { enableSchedules });
  return { project, ux: owner(project.id) };
}

const edit = (playbook: Playbook, patch: Partial<Playbook>) => {
  const { id: _id, createdAt: _c, updatedAt: _u, templateKey: _t, ...fields } = playbook;
  return updatePlaybook(playbook.id, { ...fields, ...patch });
};

describe("the UX Designer template", () => {
  it("is a weekly owner of docs/design that reviews the interface and the mockups", () => {
    expect(UX_DESIGNER_TEMPLATE).toMatchObject({
      name: "UX Designer",
      owner: true,
      ownedPaths: ["docs/design/**"],
      trigger: { kind: "cron", cron: "0 5 * * 3" },
      supervises: ["plan", "build"]
    });
    const watched = (path: string) => findOwnersForPaths([{ id: "x", projectId: "p", ...UX_DESIGNER_TEMPLATE }], [path]).length;
    for (const path of ["app/page.tsx", "app/(workspace)/projects/[projectId]/page.tsx", "components/panel.tsx", "app/globals.css", "styles/a.css", "tailwind.config.ts", "postcss.config.mjs", "public/icon.png", "screens/Dashboard.tsx", "screens/images/a.png"]) {
      expect(watched(path), path).toBe(1);
    }
    for (const path of ["lib/mock-db.ts", "app/api/x/route.ts", "docs/security/policy.md"]) expect(watched(path), path).toBe(0);
  });

  it("starts as the other owners do: on in new projects, off in existing ones", () => {
    const created = installed(true);
    expect(created.ux.enabled).toBe(true);
    const existing = installed(false);
    expect(existing.ux.enabled).toBe(false);
  });

  it("is switched on in the factory's own project at first install only", () => {
    const project = makeFactoryProject();
    expect(project.id).toBe("p-recursive-factory");
    installOwnerTemplatesForAllProjects();
    const ux = owner(project.id);
    expect(ux.enabled).toBe(true);
    expect(owner(project.id, "architect-owner").enabled).toBe(false);
    expect(edit(ux, { enabled: false })?.ok).toBe(true);
    installOwnerTemplatesForAllProjects();
    expect(getPlaybook(ux.id)?.enabled).toBe(false);
  });

  it("is skipped where another playbook already owns docs/design", () => {
    const project = otherProject();
    makePlaybook({ projectId: project.id, name: "Mine", owner: true, ownedPaths: ["docs/design/**"] });
    installOwnerTemplatesForProject(project.id, { enableSchedules: false });
    expect(listPlaybooks({ projectIds: [project.id] }).map((playbook) => playbook.name).sort()).toEqual(["Architect", "Mine", "Security"]);
  });
});

describe("the UX Designer's documents", () => {
  const PROPOSED = {
    files: [
      { path: "docs/design/design-system.md", content: "# Design system\nSee screens/Dashboard.tsx.\n" },
      { path: "screens/Dashboard.tsx", content: "changed" },
      { path: "docs/security/policy.md", content: "changed" }
    ],
    reason: "The design documents do not exist yet."
  };

  it("can be asked, and cannot change the mockups or Security's documents", async () => {
    const { project, ux } = installed();
    const repoRoot = makeTempDir("rf-ux-");
    const oneShot = async () => ({ ok: true as const, text: JSON.stringify({ answer: "Use the badge in components.", sources: [], confidence: "high", proposedDocChange: PROPOSED }) });
    const result = await askOwner(project.id, ux.id, "Which badge?", { type: "planner" }, { oneShot, repoRoot });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.answer.proposedDocChange?.files.map((file) => file.path)).toEqual(["docs/design/design-system.md"]);
    expect(result.run.owner?.rejectedPaths ?? []).toEqual(["screens/Dashboard.tsx", "docs/security/policy.md"]);
  });

  it("are proposed on its first run, as a documentation task labelled ux", () => {
    const { project, ux } = installed();
    const repoRoot = makeTempDir("rf-ux-empty-");
    expect(collectOwnedDocuments({ project, playbook: ux, now: new Date(), repoRoot })).toContain("NO OWNED DOCUMENT EXISTS YET");
    const report = parsePlaybookReport(JSON.stringify({ summary: "First run.", health: "ok", findings: [], proposedDocChange: PROPOSED }), ux)!;
    const run = createPlaybookRun({ playbookId: ux.id, trigger: "schedule" })!;
    expect(applyPlaybookReport(ux, run, report).improvementTasks).toBe(1);
    const [task] = listImprovementTasks().filter((entry) => entry.projectId === project.id);
    expect(task).toMatchObject({ type: "documentation_update", ownerPlaybookId: ux.id, labels: ["ux"] });
    expect(task.docChange?.files.map((file) => file.path)).toEqual(["docs/design/design-system.md"]);
  });

  it("are asked for by the app when a session starts without them", () => {
    const { project, ux } = installed();
    queueOwnerBootstrapTasks(project.id, makeTempDir("rf-ux-boot-"));
    const task = listImprovementTasks().find((entry) => entry.ownerPlaybookId === ux.id);
    expect(task).toMatchObject({ ownerApproved: false, labels: ["ux"], docChange: { files: [{ path: "docs/design/**" }] } });
  });
});

describe("the UX Designer's findings", () => {
  const findings = (["critical", "warning", "info"] as const).map((severity) => ({ kind: "improvement", severity, title: `Fix ${severity}`, detail: "components/a.tsx departs from screens/a.tsx", recommendation: "Fix it" }));
  const raise = (projectId: string, playbook: Playbook) => {
    const report = parsePlaybookReport(JSON.stringify({ summary: "s", health: "ok", findings }), playbook)!;
    applyPlaybookReport(playbook, createPlaybookRun({ playbookId: playbook.id, trigger: "schedule" })!, report);
    return listImprovementTasks().filter((task) => task.projectId === projectId && task.ownerPlaybookId === playbook.id);
  };

  it("become owner-approved ux tasks with the severity as priority", () => {
    const { project, ux } = installed();
    const tasks = raise(project.id, ux);
    expect(Object.fromEntries(tasks.map((task) => [task.description, task.priority]))).toEqual({ "Fix critical": 80, "Fix warning": 60, "Fix info": 40 });
    expect(tasks.every((task) => task.ownerApproved && task.labels?.join() === "ux")).toBe(true);
  });

  it("leaves other owners' tasks without a priority", () => {
    const { project } = installed();
    const tasks = raise(project.id, owner(project.id, "architect-owner"));
    expect(tasks).toHaveLength(3);
    expect(tasks.every((task) => task.priority === undefined)).toBe(true);
  });
});
