/** A data upgrade keeps a copy first, and a step that deletes something is undone unless a person agreed to it. */
import { mkdirSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import Database from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { backUpBeforeUpgrade, guardUpgradeStep } from "@/lib/must-ask/upgrade-guard";

import { makeTempDir } from "./temp";

const no = () => false;
let db: Database.Database;
const count = () => (db.prepare("SELECT count(*) AS n FROM records").get() as { n: number }).n;
/** As the app runs it: inside a transaction. */
const upgrade = (step: () => void, approved: (name: string) => boolean = no) => db.transaction(() => guardUpgradeStep(db, 99, step, approved)).immediate();

beforeEach(() => {
  const dir = makeTempDir("rf-upgrade-");
  mkdirSync(join(dir, "data"));
  db = new Database(join(dir, "data", "app.sqlite"));
  db.pragma("journal_mode = WAL");
  db.exec("CREATE TABLE records (type TEXT, id TEXT, json TEXT, PRIMARY KEY (type, id)); CREATE TABLE plain (a TEXT, b TEXT); CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT)");
  for (const id of ["1", "2", "3"]) db.prepare("INSERT INTO records VALUES ('session', ?, '{}')").run(id);
  db.exec("INSERT INTO plain VALUES ('x', 'y')");
  return () => db.close();
});

describe("a step that deletes something", () => {
  it.each<[string, () => void, string]>([
    ["every record", () => db.exec("DELETE FROM records"), "3 of 3 rows of records"],
    ["one record", () => db.exec("DELETE FROM records WHERE id = '2'"), "1 of 3 rows of records"],
    ["one record, while it adds others", () => db.exec("DELETE FROM records WHERE id = '2'; INSERT INTO records VALUES ('session', '4', '{}'), ('session', '5', '{}')"), "1 of 3 rows of records"],
    ["a row of a table without a key", () => db.exec("DELETE FROM plain"), "1 of 1 rows of plain"],
    ["a column", () => db.exec("ALTER TABLE plain DROP COLUMN b"), "the column plain.b"],
    ["a table", () => db.exec("DROP TABLE plain"), "the table plain"],
    ["a table under another name", () => db.exec("ALTER TABLE records RENAME TO old"), "the table records"]
  ])("is undone: %s", (_name, step, gone) => {
    expect(() => upgrade(step)).toThrow(`would delete ${gone}`);
    expect(count()).toBe(3);
    expect(db.prepare("SELECT * FROM plain").all()).toEqual([{ a: "x", b: "y" }]);
  });

  it("goes ahead when a person agreed to that step, and only to that one", () => {
    const step = () => db.exec("DELETE FROM records WHERE id = '2'");
    expect(() => upgrade(step, (name) => name === "applyUpgradeToV98")).toThrow("applyUpgradeToV99");
    upgrade(step, (name) => name === "applyUpgradeToV99");
    expect(count()).toBe(2);
  });
});

it("a step that changes and adds records asks nobody", () => {
  const approved = vi.fn(no);
  upgrade(() => db.exec("UPDATE records SET json = '{\"a\":1}'; INSERT INTO records VALUES ('session', '4', '{}'); ALTER TABLE plain ADD COLUMN c TEXT; CREATE TABLE more (id TEXT)"), approved);
  expect(count()).toBe(4);
  expect(approved).not.toHaveBeenCalled();
});

describe("the copy made before an upgrade", () => {
  it("holds everything, also what is still in the write-ahead log, and only the app can read it", () => {
    const path = backUpBeforeUpgrade(db, 99)!;
    expect(dirname(path)).toBe(join(dirname(db.name), "backups"));
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
    const copy = new Database(path, { readonly: true });
    expect(copy.prepare("SELECT count(*) AS n FROM records").get()).toEqual({ n: 3 });
    copy.close();
  });

  it("is not made for a database that holds nothing yet, or one in memory", () => {
    db.exec("DELETE FROM records; DELETE FROM plain; INSERT INTO metadata VALUES ('data_schema_version', '0')");
    expect(backUpBeforeUpgrade(db, 99)).toBeUndefined();
    const memory = new Database(":memory:");
    memory.exec("CREATE TABLE records (id TEXT); INSERT INTO records VALUES ('1')");
    expect(backUpBeforeUpgrade(memory, 99)).toBeUndefined();
    memory.close();
  });

  it("keeps the five newest of its own, whatever version they are for, and nothing else is deleted", () => {
    const folder = join(dirname(db.name), "backups");
    mkdirSync(folder);
    writeFileSync(join(folder, "before-v32-mine.sqlite"), "kept by a person");
    const made = [100, 99, 9, 101, 98, 97, 96].map((version, index) => backUpBeforeUpgrade(db, version, new Date(Date.UTC(2026, 0, 1 + index)))!);
    // A changed file time does not decide it.
    utimesSync(made[6], new Date(0), new Date(0));
    expect(readdirSync(folder).sort()).toEqual([...made.slice(2).map((path) => path.slice(folder.length + 1)), "before-v32-mine.sqlite"].sort());
  });

  it("stops the upgrade when it cannot be made", () => {
    writeFileSync(join(dirname(db.name), "backups"), "a file in the way");
    expect(() => backUpBeforeUpgrade(db, 99)).toThrow();
  });
});
