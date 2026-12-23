#!/usr/bin/env node
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import Database from "better-sqlite3";

const METADATA_DATA_SCHEMA_VERSION = "data_schema_version";
const CURRENT_DATA_SCHEMA_VERSION = Number(process.env.RF_CURRENT_DATA_SCHEMA_VERSION || "21");
const dbPath = resolve(process.cwd(), process.env.RF_DB_PATH || "/srv/recursive-factory/data/recursive-factory.sqlite");

function ensureMetadataTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
}

function readVersion(db) {
  const row = db.prepare("SELECT value FROM metadata WHERE key = ?").get(METADATA_DATA_SCHEMA_VERSION);
  if (!row || typeof row.value !== "string") {
    return 0;
  }
  const parsed = Number(row.value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid ${METADATA_DATA_SCHEMA_VERSION} value: ${String(row.value)}`);
  }
  return parsed;
}

function main() {
  if (process.env.RF_FORCE_DATA_UPGRADE_FAILURE === "1") {
    throw new Error("Forced data upgrade failure (RF_FORCE_DATA_UPGRADE_FAILURE=1).");
  }

  mkdirSync(dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  try {
    ensureMetadataTable(db);
    const current = readVersion(db);
    if (current > CURRENT_DATA_SCHEMA_VERSION) {
      throw new Error(
        `Database schema version ${current} is newer than supported ${CURRENT_DATA_SCHEMA_VERSION}. Refusing startup.`
      );
    }
  } finally {
    db.close();
  }
}

main();
