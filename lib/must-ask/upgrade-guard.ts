/**
 * Keeps a data upgrade from deleting stored data unseen. The app copies its database before it converts anything, and a
 * step that leaves fewer records, tables or columns than it found is undone, unless upgrade-losses.json names what is gone
 * and a person said yes to that entry. It compares what is stored, not the code.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import type Database from "better-sqlite3";

import { UPGRADE_LOSSES_FILE } from "./upgrade-losses";

const KEEP_BACKUPS = 5;
const BACKUP = /^before-v\d+-\d{8}T\d{9}Z-\d+\.sqlite$/;

const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;

function tablesOf(database: Database.Database): string[] {
  return (database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map(({ name }) => name);
}

/**
 * A copy of the whole database beside it, readable by the app alone. Nothing to copy in a new or in-memory one. Throws
 * when the copy cannot be made, and the upgrade then does not start.
 */
export function backUpBeforeUpgrade(database: Database.Database, toVersion: number, now: Date = new Date()): string | undefined {
  if (database.memory || !tablesOf(database).some((table) => table !== "metadata" && database.prepare(`SELECT 1 FROM ${quoted(table)} LIMIT 1`).get())) return undefined;
  const folder = join(dirname(database.name), "backups");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, `before-v${toVersion}-${now.toISOString().replace(/[-:.]/g, "")}-${process.pid}.sqlite`);
  // SQLite writes the copy itself, so what is still in the write-ahead log is in it.
  database.prepare("VACUUM INTO ?").run(path);
  chmodSync(path, 0o600);
  const old = readdirSync(folder).filter((name) => BACKUP.test(name)).sort((a, b) => a.slice(a.indexOf("-", 7)).localeCompare(b.slice(b.indexOf("-", 7))));
  for (const name of old.slice(0, -KEEP_BACKUPS)) if (existsSync(join(folder, name))) unlinkSync(join(folder, name));
  return path;
}

interface Stored {
  columns: Map<string, string[]>;
  keys: Map<string, string[]>;
  /** The key of every row, by table. */
  rows: Map<string, Set<string>>;
}

/** `like`: rows of a table that still has the columns of its old key are told apart by those, so a wider key loses none. */
function snapshot(database: Database.Database, like?: Stored): Stored {
  const stored: Stored = { columns: new Map(), keys: new Map(), rows: new Map() };
  for (const table of tablesOf(database)) {
    const columns = database.prepare(`PRAGMA table_info(${quoted(table)})`).all() as Array<{ name: string; pk: number }>;
    const old = like?.keys.get(table);
    const key = old?.length && old.every((name) => columns.some((column) => column.name === name)) ? old : columns.filter(({ pk }) => pk > 0).map(({ name }) => name);
    stored.keys.set(table, key);
    stored.columns.set(table, columns.map(({ name }) => name));
    const rows = database.prepare(`SELECT ${key.length ? key.map(quoted).join(", ") : "rowid"} FROM ${quoted(table)}`).raw().all() as unknown[][];
    stored.rows.set(table, new Set(rows.map((row) => JSON.stringify(row))));
  }
  return stored;
}

/**
 * Runs one step inside the caller's transaction and throws, so that it is rolled back, when something is gone after it.
 * `approved` is asked only then, with what is gone in the words of upgrade-losses.json.
 */
export function guardUpgradeStep(database: Database.Database, toVersion: number, step: () => void, approved: (stepName: string, losses: string[]) => boolean): void {
  const before = snapshot(database);
  step();
  const after = snapshot(database, before);
  const losses: string[] = [];
  const gone = [...before.columns].flatMap(([table, columns]) => {
    const [left, rows] = [after.columns.get(table), after.rows.get(table)];
    if (!left || !rows) {
      losses.push(`the table ${table}`);
      return [`the table ${table}`];
    }
    const lostRows = [...before.rows.get(table)!].filter((key) => !rows.has(key)).length;
    const lostColumns = columns.filter((column) => !left.includes(column));
    losses.push(...(lostRows ? [`rows of ${table}`] : []), ...lostColumns.map((column) => `the column ${table}.${column}`));
    return [...(lostRows ? [`${lostRows} of ${before.rows.get(table)!.size} rows of ${table}`] : []), ...lostColumns.map((column) => `the column ${table}.${column}`)];
  });
  const name = `applyUpgradeToV${toVersion}`;
  if (!gone.length || approved(name, losses)) return;
  throw new Error(
    `The data upgrade to version ${toVersion} would delete ${gone.join(", ")}, and no person has agreed to that. Nothing was changed. Run the previous version of the app. If this is meant to happen, enter ${JSON.stringify({ [name]: losses })} in ${UPGRADE_LOSSES_FILE}; the app then asks the owner about that change before it is accepted.`
  );
}
