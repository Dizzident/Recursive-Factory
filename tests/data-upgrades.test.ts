import { describe, expect, it } from "vitest";

import { CURRENT_DATA_SCHEMA_VERSION, getDataSchemaVersionForTests, runDataUpgrades } from "@/lib/mock-db";
import { getDb } from "@/lib/db/connection";
import { getProjectById, getProjectMaxParallelSessions, getSystemSettings, listAllProjects } from "@/lib/mock-db";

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
});
