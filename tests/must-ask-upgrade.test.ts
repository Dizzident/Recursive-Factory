/** A data upgrade keeps a copy first, and a step that deletes something is undone unless a person agreed to it. */
import { mkdirSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import Database from "better-sqlite3";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { getDb } from "@/lib/db/connection";
import { getDataSchemaVersionForTests, runDataUpgrades } from "@/lib/mock-db";
import { backUpBeforeUpgrade, guardUpgradeStep } from "@/lib/must-ask/upgrade-guard";
import { lossesFingerprint } from "@/lib/must-ask/upgrade-losses";
import upgradeLosses from "@/lib/must-ask/upgrade-losses.json";
import { TEMPLATE_PROJECT_ID } from "@/lib/playbooks/templates";

import { makeFactoryProject } from "./playbooks-helpers";
import { makeTempDir } from "./temp";

const no = () => false;
let db: Database.Database;
const count = () => (db.prepare("SELECT count(*) AS n FROM records").get() as { n: number }).n;
/** As the app runs it: inside a transaction. */
const upgrade = (step: () => void, approved: (name: string, losses: string[]) => boolean = no) => db.transaction(() => guardUpgradeStep(db, 99, step, approved)).immediate();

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

it("names what is gone the way the list has to", () => {
  const approved = vi.fn(no);
  expect(() => upgrade(() => db.exec("DELETE FROM records WHERE id = '2'; ALTER TABLE plain DROP COLUMN b; DROP TABLE metadata"), approved)).toThrow("upgrade-losses.json");
  expect(approved).toHaveBeenCalledWith("applyUpgradeToV99", ["the table metadata", "the column plain.b", "rows of records"]);
});

it("a table that is built again with a wider key loses nothing", () => {
  const approved = vi.fn(no);
  upgrade(() => db.exec("CREATE TABLE n (type TEXT, id TEXT, part TEXT, json TEXT, PRIMARY KEY (type, id, part)); INSERT INTO n SELECT type, id, 'a', json FROM records; DROP TABLE records; ALTER TABLE n RENAME TO records"), approved);
  expect(approved).not.toHaveBeenCalled();
});

describe("the yes an upgrade needs", () => {
  const STEP = "applyUpgradeToV33";
  /** The step writes the operator's account; here that also deletes a record, or a whole other table's row. */
  function world(answer: object | undefined, also = "") {
    makeFactoryProject();
    const app = getDb();
    app.prepare("DELETE FROM records WHERE type = 'user' AND id = 'u-operator'").run();
    const store = app.prepare("INSERT INTO records (type, id, json, created_at, updated_at) VALUES (?, ?, ?, '2026-01-01', '2026-01-01')");
    store.run("probe", "p1", "{}");
    app.prepare("INSERT INTO metadata (key, value) VALUES ('probe', '1')").run();
    app.exec(`CREATE TEMP TRIGGER lose AFTER INSERT ON main.records WHEN NEW.type = 'user' BEGIN DELETE FROM records WHERE type = 'probe'; ${also} END`);
    if (answer) store.run("attention_item", "ask", JSON.stringify(answer));
    app.prepare("INSERT INTO metadata (key, value) VALUES ('data_schema_version', '32') ON CONFLICT(key) DO UPDATE SET value = '32'").run();
  }
  const yes = (more: { projectId?: string; kind?: string; losses?: string[]; step?: string } = {}) => ({
    id: "ask",
    projectId: more.projectId ?? TEMPLATE_PROJECT_ID,
    status: "answered",
    createdAt: "2026-01-01T00:00:00.000Z",
    decision: {
      // A person's answer names its account and time (lib/must-ask/answers.ts).
      answer: { optionId: "accept", answeredByKind: more.kind ?? "person", answeredByUserId: "u-admin", answeredAt: "2026-12-26T12:00:00.000Z" },
      mustAsk: [{ item: "deletion", key: `upgrade:x#${STEP}`, what: "x", fingerprint: lossesFingerprint(more.step ?? STEP, more.losses ?? ["rows of records"]) }]
    }
  });
  beforeEach(() => {
    Object.assign(upgradeLosses, { [STEP]: ["rows of records"] });
    return () => {
      delete (upgradeLosses as Record<string, unknown>)[STEP];
      getDb().exec("DROP TRIGGER IF EXISTS temp.lose");
    };
  });

  it("is a person's, for exactly what the list enters", () => {
    world(yes());
    runDataUpgrades();
    expect(Number(getDataSchemaVersionForTests())).toBeGreaterThanOrEqual(33);
    expect(getDb().prepare("SELECT 1 FROM records WHERE type = 'probe'").get()).toBeUndefined();
  });

  it.each<[string, object | undefined, string?]>([
    ["nobody was asked", undefined],
    ["it was given in another project", yes({ projectId: "p-other" })],
    ["it was the operator's", yes({ kind: "operator" })],
    ["it was for another step", yes({ step: "applyUpgradeToV32" })],
    ["it was for something else", yes({ losses: ["rows of sessions"] })],
    ["more is gone than the list says", yes(), "DELETE FROM metadata WHERE key = 'probe';"]
  ])("does not count when %s", (_name, answer, also) => {
    world(answer, also);
    expect(() => runDataUpgrades()).toThrow("no person has agreed");
    expect(getDataSchemaVersionForTests()).toBe("32");
    expect(getDb().prepare("SELECT 1 FROM records WHERE type = 'probe'").get()).toBeTruthy();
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
