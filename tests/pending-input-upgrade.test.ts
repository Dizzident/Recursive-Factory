import { describe, expect, it } from "vitest";

import { getDb } from "@/lib/db/connection";
import { createSession, CURRENT_DATA_SCHEMA_VERSION, getDataSchemaVersionForTests, runDataUpgrades, writeMetadataValue } from "@/lib/mock-db";

const UPDATED_AT = "2026-01-02T03:04:05.000Z";

function newSession(): string {
  return createSession({ projectId: "p-recursive-core", userId: "u-admin", agentId: "a-fullstack", initialPrompt: "Upgrade" }).id;
}

/** The status is no longer part of the type, so the old row is written as stored data. */
function writeStatus(id: string, status: string): void {
  getDb()
    .prepare("UPDATE records SET json = json_set(json, '$.status', ?, '$.updatedAt', ?), updated_at = ? WHERE type = 'session' AND id = ?")
    .run(status, UPDATED_AT, UPDATED_AT, id);
}

function sessionRows(): Array<{ id: string; json: string; updated_at: string }> {
  return getDb().prepare("SELECT id, json, updated_at FROM records WHERE type = 'session' ORDER BY id").all() as Array<{ id: string; json: string; updated_at: string }>;
}

function upgradeFromPreviousVersion(): void {
  writeMetadataValue("data_schema_version", String(Number(CURRENT_DATA_SCHEMA_VERSION) - 1));
  runDataUpgrades();
  expect(getDataSchemaVersionForTests()).toBe(CURRENT_DATA_SCHEMA_VERSION);
}

describe("data upgrade: the pending_input session status is removed", () => {
  it("moves only pending_input sessions to refining, changes nothing else and is safe to repeat", () => {
    const old = newSession();
    writeStatus(old, "pending_input");
    for (const status of ["approved", "executing", "completed", "failed"]) writeStatus(newSession(), status);
    const before = sessionRows();

    upgradeFromPreviousVersion();

    const expected = before.map((row) => (row.id === old ? { ...row, json: JSON.stringify({ ...JSON.parse(row.json), status: "refining" }) } : row));
    expect(sessionRows()).toEqual(expected);

    upgradeFromPreviousVersion();
    expect(sessionRows()).toEqual(expected);
  });

  it("runs on a database with no sessions", () => {
    getDb().prepare("DELETE FROM records WHERE type = 'session'").run();
    upgradeFromPreviousVersion();
    expect(sessionRows()).toEqual([]);
  });
});
