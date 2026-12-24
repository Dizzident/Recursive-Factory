/** Choice E changes the Team Manager's template key. Installing again must not make a second one or undo a switch-off. */
import { afterEach, describe, expect, it, vi } from "vitest";

const KEYS = ["team-manager", "team-manager-owner"] as const;
const FACTORY = "p-recursive-factory";

afterEach(() => {
  vi.doUnmock("@/lib/team-manager/gates");
  vi.resetModules();
});

/** The app as built with choice E on or off: the key is fixed when the modules load. */
async function appWith(E: boolean) {
  vi.resetModules();
  vi.doMock("@/lib/team-manager/gates", async (importOriginal) => {
    const real = await importOriginal<typeof import("@/lib/team-manager/gates")>();
    const gates = Object.freeze({ ...real.TEAM_MANAGER_GATES, E });
    return { ...real, TEAM_MANAGER_GATES: gates, TEAM_MANAGER_TEMPLATE_KEY: real.teamManagerTemplateKey(gates) };
  });
  const db = await import("@/lib/mock-db");
  const { makeFactoryProject } = await import("./playbooks-helpers");
  return { db, makeFactoryProject };
}

const managers = (db: typeof import("@/lib/mock-db")) =>
  db.listPlaybooks({ projectIds: [FACTORY] }).filter((playbook) => (KEYS as readonly string[]).includes(playbook.templateKey ?? ""));

describe.each([
  { first: true, then: false },
  { first: false, then: true }
])("installed with choice E $first, restarted with it $then", ({ first, then }) => {
  async function installedThenRestarted(change: (db: typeof import("@/lib/mock-db"), id: string) => void) {
    const before = await appWith(first);
    before.makeFactoryProject();
    before.db.installOwnerTemplatesForProject(FACTORY, { enableSchedules: false });
    const [installed] = managers(before.db);
    expect(installed?.templateKey).toBe(first ? "team-manager-owner" : "team-manager");
    change(before.db, installed!.id);
    const after = await appWith(then);
    after.db.installOwnerTemplatesForAllProjects();
    return { db: after.db, id: installed!.id };
  }

  it("keeps the one Team Manager, still switched off", async () => {
    const { db, id } = await installedThenRestarted((before, playbookId) => before.setPlaybookEnabled(playbookId, false));
    expect(managers(db).map((playbook) => [playbook.id, playbook.enabled])).toEqual([[id, false]]);
  });

  it("does not bring a deleted one back", async () => {
    const { db } = await installedThenRestarted((before, playbookId) => before.deletePlaybook(playbookId));
    expect(managers(db)).toEqual([]);
  });

  it("creates nothing beside one whose install marker is missing", async () => {
    const { db, id } = await installedThenRestarted((before, playbookId) => {
      const templateKey = before.getPlaybook(playbookId)!.templateKey;
      before.writeMetadataValue(`owner_template_installed:${FACTORY}:${templateKey}`, "");
    });
    expect(managers(db).map((playbook) => playbook.id)).toEqual([id]);
  });
});
