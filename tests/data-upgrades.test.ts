import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { getRuntimeSessionById, upsertRuntimeSessionByComposite } from "@/lib/claude/runtime-session-repo";
import { CURRENT_DATA_SCHEMA_VERSION, getDataSchemaVersionForTests, runDataUpgrades } from "@/lib/mock-db";
import { getDb, resolveDatabasePath } from "@/lib/db/connection";
import { getProjectById, getProjectMaxParallelSessions, getSystemSettings, listAllProjects } from "@/lib/mock-db";
import {
  deletePlaybook,
  getPlaybook,
  installOwnerTemplatesForProject,
  listAttentionItems,
  listAttentionItemsForUser,
  listPlaybooks,
  resolveAttentionItem
} from "@/lib/mock-db";
import { MAX_PATTERNS } from "@/lib/playbooks/ownership";
import type { Playbook } from "@/lib/types";

import { makeFactoryProject } from "./playbooks-helpers";

describe("data upgrades", () => {
  it("sets schema version when metadata version is absent", () => {
    getDb().prepare("DELETE FROM metadata WHERE key = ?").run("data_schema_version");
    expect(getDataSchemaVersionForTests()).toBeUndefined();
    runDataUpgrades();
    expect(getDataSchemaVersionForTests()).toBe(CURRENT_DATA_SCHEMA_VERSION);
  });

  it("is idempotent when already at current schema version", () => {
    runDataUpgrades();
    expect(getDataSchemaVersionForTests()).toBe(CURRENT_DATA_SCHEMA_VERSION);
    const before = getDb().prepare("SELECT value FROM metadata WHERE key = ?").get("repositories_table_migrated_v1") as
      | { value: string }
      | undefined;
    runDataUpgrades();
    expect(getDataSchemaVersionForTests()).toBe(CURRENT_DATA_SCHEMA_VERSION);
    const after = getDb().prepare("SELECT value FROM metadata WHERE key = ?").get("repositories_table_migrated_v1") as
      | { value: string }
      | undefined;
    expect(after?.value).toBe(before?.value);
  });

  it("throws when forced failure is enabled", () => {
    const previous = process.env.RF_FORCE_DATA_UPGRADE_FAILURE;
    getDb().prepare("DELETE FROM metadata WHERE key = ?").run("data_schema_version");
    process.env.RF_FORCE_DATA_UPGRADE_FAILURE = "1";
    try {
      expect(() => runDataUpgrades()).toThrow(/forced data upgrade failure/i);
    } finally {
      if (previous === undefined) {
        delete process.env.RF_FORCE_DATA_UPGRADE_FAILURE;
      } else {
        process.env.RF_FORCE_DATA_UPGRADE_FAILURE = previous;
      }
    }
  });

  it("v8 gives existing projects a parallel-session limit and the system settings the new caps", () => {
    // Put the database back as a v7 one: no limit on the projects, no caps in the settings.
    const db = getDb();
    for (const project of listAllProjects()) {
      const row = db.prepare("SELECT json AS value FROM records WHERE type = 'project' AND id = ?").get(project.id) as { value: string } | undefined;
      const stripped = { ...(JSON.parse(row!.value) as Record<string, unknown>) };
      delete stripped.maxParallelSessions;
      db.prepare("UPDATE records SET json = ? WHERE type = 'project' AND id = ?").run(JSON.stringify(stripped), project.id);
    }
    const settingsRow = db.prepare("SELECT json AS value FROM records WHERE type = 'system_settings' AND id = 'default'").get() as { value: string };
    const strippedSettings = { ...(JSON.parse(settingsRow.value) as Record<string, unknown>) };
    for (const key of ["globalMaxParallelSessions", "backgroundJobCap", "planLaneSize"]) delete strippedSettings[key];
    db.prepare("UPDATE records SET json = ? WHERE type = 'system_settings' AND id = 'default'").run(JSON.stringify(strippedSettings));
    db.prepare("INSERT INTO metadata (key, value) VALUES ('data_schema_version', '7') ON CONFLICT(key) DO UPDATE SET value = '7'").run();

    runDataUpgrades();

    expect(getDataSchemaVersionForTests()).toBe(CURRENT_DATA_SCHEMA_VERSION);
    for (const project of listAllProjects()) {
      expect(getProjectById(project.id)?.maxParallelSessions).toBe(project.id === "p-recursive-factory" ? 3 : 2);
      expect(getProjectMaxParallelSessions(project.id)).toBe(project.id === "p-recursive-factory" ? 3 : 2);
    }
    expect(getSystemSettings()).toMatchObject({ globalMaxParallelSessions: 4, backgroundJobCap: 2, planLaneSize: 1 });
  });

  it("v10 adds the agent host columns to runtime sessions without touching existing rows", () => {
    const db = getDb();
    upsertRuntimeSessionByComposite({
      runtimeSessionId: "rt-v9",
      userId: "u-admin",
      projectId: "p-recursive-core",
      appSessionId: "s-1201",
      tabId: "tab",
      cwd: "/tmp/x",
      snapshotDir: "/tmp/x/rt-v9",
      status: "active",
      started: true,
      claudeSessionId: "claude-1"
    });
    // Put the table back as a v9 one.
    for (const column of ["host_owned", "host_state", "host_last_offset", "paused_at"]) {
      db.exec(`ALTER TABLE claude_runtime_sessions DROP COLUMN ${column}`);
    }
    db.prepare("INSERT INTO metadata (key, value) VALUES ('data_schema_version', '9') ON CONFLICT(key) DO UPDATE SET value = '9'").run();

    runDataUpgrades();

    expect(getDataSchemaVersionForTests()).toBe(CURRENT_DATA_SCHEMA_VERSION);
    const row = getRuntimeSessionById("rt-v9");
    expect(row).toMatchObject({ claudeSessionId: "claude-1", status: "active", started: true, hostOwned: false, hostLastOffset: 0 });
    expect(row?.hostState).toBeUndefined();
    expect(row?.pausedAt).toBeUndefined();
    // Running the upgrade again changes nothing (fresh databases already have the columns).
    db.prepare("INSERT INTO metadata (key, value) VALUES ('data_schema_version', '9') ON CONFLICT(key) DO UPDATE SET value = '9'").run();
    expect(() => runDataUpgrades()).not.toThrow();
  });

  const listIndexes = () =>
    (getDb().prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_list_%' ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name);

  function backToBeforeListIndexes() {
    for (const name of listIndexes()) getDb().exec(`DROP INDEX ${name}`);
    getDb().prepare("UPDATE metadata SET value = '13' WHERE key = 'data_schema_version'").run();
  }

  const storedRecords = () => getDb().prepare("SELECT type, id, json, created_at, updated_at FROM records ORDER BY type, id").all();

  it("v14 adds the list indexes without changing a record, and can run twice", () => {
    const expected = listIndexes();
    expect(expected.length).toBeGreaterThan(20);
    backToBeforeListIndexes();
    const before = storedRecords();

    runDataUpgrades();
    expect(listIndexes()).toEqual(expected);
    expect(storedRecords()).toEqual(before);

    getDb().prepare("UPDATE metadata SET value = '13' WHERE key = 'data_schema_version'").run();
    runDataUpgrades();
    expect(listIndexes()).toEqual(expected);
  });

  it("v14 runs on a database with no records", () => {
    backToBeforeListIndexes();
    getDb().prepare("DELETE FROM records").run();
    runDataUpgrades();
    expect(getDataSchemaVersionForTests()).toBe(CURRENT_DATA_SCHEMA_VERSION);
    expect(listIndexes().length).toBeGreaterThan(20);
  });

  it("loading lib/mock-db creates the list indexes, and the container's startup check accepts the result", async () => {
    backToBeforeListIndexes();
    vi.resetModules();
    await import("@/lib/mock-db");
    expect(listIndexes().length).toBeGreaterThan(20);
    expect(() =>
      execFileSync(process.execPath, [join(process.cwd(), "scripts/run-data-upgrades.mjs")], {
        env: { PATH: process.env.PATH, RF_DB_PATH: resolveDatabasePath() } as unknown as NodeJS.ProcessEnv,
        stdio: "pipe"
      })
    ).not.toThrow();
  });
});

describe("v16: the list index of instruction proposals", () => {
  const INDEX = "idx_list_instruction_owner";
  const hasIndex = () => Boolean(getDb().prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?").get(INDEX));

  function upgradeFromV15() {
    getDb().prepare("UPDATE metadata SET value = '15' WHERE key = 'data_schema_version'").run();
    runDataUpgrades();
    expect(getDataSchemaVersionForTests()).toBe(CURRENT_DATA_SCHEMA_VERSION);
  }

  it.each(["with records", "with no records"])("adds it to an existing database %s, and can run twice", (state) => {
    getDb().exec(`DROP INDEX IF EXISTS ${INDEX}`);
    if (state === "with no records") getDb().prepare("DELETE FROM records").run();
    upgradeFromV15();
    expect(hasIndex()).toBe(true);
    upgradeFromV15();
    expect(hasIndex()).toBe(true);
  });
});

describe("v15: the Security owner reviews lib/git-network.ts", () => {
  const PATH = "lib/git-network.ts";

  function installOwners() {
    const project = makeFactoryProject();
    installOwnerTemplatesForProject(project.id, { enableSchedules: false });
    const owners = listPlaybooks({ projectIds: [project.id] });
    const byName = (name: string) => owners.find((playbook) => playbook.name === name)!;
    return { project, security: byName("Security"), architect: byName("Architect") };
  }

  function store(playbook: Playbook) {
    getDb().prepare("UPDATE records SET json = ? WHERE type = 'playbook' AND id = ?").run(JSON.stringify(playbook), playbook.id);
  }

  function upgradeFromV14() {
    getDb().prepare("UPDATE metadata SET value = '14' WHERE key = 'data_schema_version'").run();
    runDataUpgrades();
    expect(getDataSchemaVersionForTests()).toBe(CURRENT_DATA_SCHEMA_VERSION);
  }

  it("appends the path once, keeps a person's edits and leaves other playbooks alone", () => {
    const { security, architect } = installOwners();
    const edited: Playbook = { ...security, name: "Guard", instructions: "my own", reviewPaths: ["lib/auth*", "my/own/**"], updatedAt: "2026-01-01T00:00:00.000Z" };
    store(edited);

    upgradeFromV14();
    const upgraded = getPlaybook(security.id)!;
    expect(upgraded).toEqual({ ...edited, reviewPaths: ["lib/auth*", "my/own/**", PATH], updatedAt: upgraded.updatedAt });
    expect(upgraded.updatedAt).not.toBe(edited.updatedAt);
    expect(getPlaybook(architect.id)).toEqual(architect);

    upgradeFromV14();
    expect(getPlaybook(security.id)).toEqual(upgraded);
    expect(listAttentionItems()).toEqual([]);
  });

  it.each([
    ["a review path", { reviewPaths: ["lib/**"] }],
    ["an owned path", { ownedPaths: ["docs/security/**", "lib/git-network.ts"], reviewPaths: [] }]
  ])("leaves an owner that already covers it through %s", (_label, paths) => {
    const { security } = installOwners();
    const covering = { ...security, ...paths };
    store(covering);

    upgradeFromV14();

    expect(getPlaybook(security.id)).toEqual(covering);
  });

  it("leaves a full list as it is and raises one item an administrator sees", () => {
    const { project, security } = installOwners();
    const full = { ...security, reviewPaths: Array.from({ length: MAX_PATTERNS }, (_, index) => `area-${index}/**`) };
    store(full);

    upgradeFromV14();
    upgradeFromV14();

    expect(getPlaybook(security.id)).toEqual(full);
    const items = listAttentionItemsForUser("u-admin", "open");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ projectId: project.id, severity: "warning", link: `/playbooks/${security.id}` });
    for (const text of [items[0].title, items[0].detail]) {
      expect(text).toContain("Security");
      expect(text).toContain(project.name);
      expect(text).toContain(PATH);
      expect(text).not.toContain("area-1/");
    }
    // Dismissing it does not add the path.
    resolveAttentionItem(items[0].id, "dismissed", "u-admin");
    expect(getPlaybook(security.id)).toEqual(full);
  });

  it("does not bring back a deleted owner, and runs on a database with no records", () => {
    const { security } = installOwners();
    deletePlaybook(security.id);

    upgradeFromV14();
    expect(getPlaybook(security.id)).toBeUndefined();

    getDb().prepare("DELETE FROM records").run();
    upgradeFromV14();
    // The operator's account (v33) is the only record a later step adds.
    expect(getDb().prepare("SELECT type, id FROM records").all()).toEqual([{ type: "user", id: "u-operator" }]);
  });
});
