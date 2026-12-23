import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { makeTempDir, removeTempDirs } from "./temp";

// The container entrypoint runs scripts/run-data-upgrades.mjs, which creates the database with only its version table,
// and then this script. On a new data root (a first start, or CI's --fresh-root checks) there are no projects yet.
describe("bootstrap-project-users on a new data root", () => {
  afterEach(() => {
    removeTempDirs();
  });

  function run(dbPath: string) {
    const root = makeTempDir("rf-bootstrap-fresh-");
    return spawnSync(process.execPath, [resolve("scripts/bootstrap-project-users.mjs")], {
      encoding: "utf8",
      env: { ...process.env, RF_DB_PATH: dbPath, RF_SOURCE_CODE_ROOT: join(root, "code"), RF_USER_HOME_ROOT: join(root, "homes") }
    });
  }

  it("does nothing when the database holds only the version table", () => {
    const dbPath = join(makeTempDir("rf-bootstrap-db-"), "app.sqlite");
    const db = new Database(dbPath);
    db.exec("CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.close();

    const result = run(dbPath);

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("does nothing when there is no database yet", () => {
    const result = run(join(makeTempDir("rf-bootstrap-db-"), "missing.sqlite"));

    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("still stops on a database that has other tables but no records table", () => {
    const dbPath = join(makeTempDir("rf-bootstrap-db-"), "app.sqlite");
    const db = new Database(dbPath);
    db.exec("CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE job_runs (id TEXT)");
    db.close();

    const result = run(dbPath);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("no records table");
  });

  it("still fails on a records table it cannot read as expected", () => {
    const dbPath = join(makeTempDir("rf-bootstrap-db-"), "app.sqlite");
    const db = new Database(dbPath);
    db.exec("CREATE TABLE records (kind TEXT)");
    db.close();

    const result = run(dbPath);

    expect(result.status).not.toBe(0);
  });
});
