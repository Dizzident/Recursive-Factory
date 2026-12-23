/**
 * The durable record of the derived review commits the app pushed (docs/decisions/0019): record type
 * `git_derived_commit` in the app database, which agents cannot write. The mirror refs made from it are a working copy.
 * It holds commit ids, the project id, the lower-cased owner/name and the branch, never an address or a key.
 * lib/mock-db.ts imports lib/git-network.ts, so this module must not import lib/mock-db.ts.
 */
import { getDb } from "@/lib/db/connection";

const TYPE = "git_derived_commit";
const OBJECT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

export interface DerivedCommitRecord {
  derived: string;
  source: string;
  branch: string;
}

interface Repository {
  owner: string;
  name: string;
}

const repositoryKey = (repository: Repository) => `${repository.owner}/${repository.name}`.toLowerCase();
const isObjectId = (value: unknown): value is string => typeof value === "string" && OBJECT_ID.test(value);
const OF_PROJECT = "type = ? AND json_valid(json) AND json_extract(json, '$.projectId') = ?";
const OF_REPOSITORY = `${OF_PROJECT} AND json_extract(json, '$.repository') = ?`;

/** Safe to repeat: one record per project, repository and derived commit. Anything but commit ids is not stored. */
export function saveDerivedRecord(projectId: string, repository: Repository, record: DerivedCommitRecord): void {
  const { derived, source, branch } = record;
  if (!isObjectId(derived) || !isObjectId(source)) {
    return;
  }
  const key = repositoryKey(repository);
  const timestamp = new Date().toISOString();
  getDb()
    .prepare(
      `INSERT INTO records (type, id, json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(type, id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`
    )
    .run(TYPE, `${projectId}:${key}:${derived}`, JSON.stringify({ projectId, repository: key, derived, source, branch }), timestamp, timestamp);
}

/** Every branch's records: a commit derived for one branch also counts when another one is pushed. */
export function listDerivedRecords(projectId: string, repository: Repository): DerivedCommitRecord[] {
  const rows = getDb()
    .prepare(`SELECT json FROM records WHERE ${OF_REPOSITORY}`)
    .all(TYPE, projectId, repositoryKey(repository)) as Array<{ json: string }>;
  return rows
    .map((row) => JSON.parse(row.json) as DerivedCommitRecord)
    .filter((record) => isObjectId(record.derived) && isObjectId(record.source));
}

export function deleteDerivedRecordsForProject(projectId: string): void {
  getDb().prepare(`DELETE FROM records WHERE ${OF_PROJECT}`).run(TYPE, projectId);
}

export function deleteDerivedRecordsForRepository(projectId: string, repository: Repository): void {
  getDb().prepare(`DELETE FROM records WHERE ${OF_REPOSITORY}`).run(TYPE, projectId, repositoryKey(repository));
}
