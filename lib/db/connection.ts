import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { getLogger } from "@/lib/logging/logger";
import { resolveRuntimeDataRoot } from "@/lib/runtime-paths";

const DEFAULT_DB_PATH = `${resolveRuntimeDataRoot()}/recursive-factory.sqlite`;
const DEFAULT_TEST_DB_PATH = `${resolveRuntimeDataRoot()}/recursive-factory.test.sqlite`;

let dbInstance: Database.Database | null = null;
let warnedDevDb = false;
const logger = getLogger("db.connection");

function isTestRuntime(): boolean {
  return process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
}

function resolvePath(pathLike: string): string {
  return resolve(process.cwd(), pathLike);
}

export function getDefaultDbPath(): string {
  return resolvePath(process.env.RF_DB_PATH?.trim() || DEFAULT_DB_PATH);
}

export function getDefaultTestDbPath(): string {
  return resolvePath(process.env.RF_TEST_DB_PATH?.trim() || DEFAULT_TEST_DB_PATH);
}

export function resolveDatabasePath(): string {
  const normalPath = getDefaultDbPath();
  const testPath = getDefaultTestDbPath();

  if (isTestRuntime()) {
    if (normalPath === testPath) {
      throw new Error("Test database path overlaps with normal database path. Configure RF_TEST_DB_PATH.");
    }
    return testPath;
  }

  if (!warnedDevDb && process.env.NODE_ENV !== "production") {
    warnedDevDb = true;
    logger.info("using database path", { path: normalPath });
  }
  return normalPath;
}

export function getDb(): Database.Database {
  if (dbInstance) {
    return dbInstance;
  }

  const dbPath = resolveDatabasePath();
  mkdirSync(dirname(dbPath), { recursive: true });

  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("synchronous = NORMAL");

  dbInstance = db;
  return dbInstance;
}

export function closeDbForTests(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}
