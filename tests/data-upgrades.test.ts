import { describe, expect, it } from "vitest";

import { CURRENT_DATA_SCHEMA_VERSION, getDataSchemaVersionForTests, runDataUpgrades } from "@/lib/mock-db";
import { getDb } from "@/lib/db/connection";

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
});
