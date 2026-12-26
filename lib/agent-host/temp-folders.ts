// Private temp folders of agent conversations: <root>/<random name>, one per conversation, made and removed by the agent
// host (docs/AGENT_HOST.md, docs/decisions/0054-private-temp-folders.md). The root belongs to the host's user (root in
// production) and others may pass through it but not list or change it, so a project user cannot replace an entry in it.
// Everything inside a conversation's folder belongs to that project's user and is deleted as that user.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, chownSync, lstatSync, mkdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";

import { emptyProjectFolder } from "@/lib/project-files";

export const TEMP_ROOT_MODE = 0o711;
export const TEMP_FOLDER_MODE = 0o700;
/** A failed removal is not tried again sooner than this. */
export const REMOVAL_RETRY_MS = 10 * 60 * 1000;
const CHMOD_TIMEOUT_MS = 5 * 60 * 1000;
const NAME_PATTERN = /^(?:[0-9a-f]{16}|[0-9a-f]{32})$/;

/** What the host remembers about a folder it made. `failedAt` is the last failed removal. */
export interface TempRecord {
  name: string;
  runtimeSessionId: string;
  appSessionId: string;
  projectId: string;
  uid: number;
  gid: number;
  failedAt?: string;
}

export type TempFolderErrorCode = "bad_root" | "bad_name" | "root_user" | "not_a_folder" | "wrong_owner";

export class TempFolderError extends Error {
  constructor(readonly code: TempFolderErrorCode) {
    super(`Temp folder refused: ${code}`);
    this.name = "TempFolderError";
  }
}

/** What may be logged of a failure: its name and code only, never its message, stack or a path. */
export function safeTempError(error: unknown): Error {
  const word = (value: unknown) => (typeof value === "string" && /^[A-Za-z0-9_]{1,64}$/.test(value) ? value : "unknown");
  const source = (typeof error === "object" && error ? error : {}) as { name?: unknown; code?: unknown };
  const safe = new Error(word(source.code));
  safe.name = word(source.name);
  safe.stack = undefined;
  return safe;
}

function lstatOrNull(path: string): ReturnType<typeof lstatSync> | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Makes the root if it is absent; throws unless it then is a real folder of `ownerUid` with exactly TEMP_ROOT_MODE. */
export function prepareTempRoot(root: string, ownerUid: number): void {
  try {
    mkdirSync(root, { mode: TEMP_ROOT_MODE });
    // The umask narrows mkdir's mode. Only a folder made here is changed: an existing one is checked, not repaired.
    chmodSync(root, TEMP_ROOT_MODE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const stat = lstatSync(root);
  if (!stat.isDirectory() || stat.uid !== ownerUid || (Number(stat.mode) & 0o7777) !== TEMP_ROOT_MODE) {
    throw new TempFolderError("bad_root");
  }
}

export function newTempName(): string {
  return randomBytes(8).toString("hex");
}

/** A new folder for one conversation. Fails when the name exists. */
export function createTempFolder(root: string, record: TempRecord): string {
  const path = join(root, record.name);
  mkdirSync(path, { mode: TEMP_FOLDER_MODE });
  try {
    chmodSync(path, TEMP_FOLDER_MODE);
    chownSync(path, record.uid, record.gid);
  } catch (error) {
    rmdirSync(path);
    throw error;
  }
  return path;
}

/** Whether the recorded folder is still there as a real folder of `uid`. */
export function isOwnTempFolder(root: string, name: string, uid: number): boolean {
  const stat = lstatOrNull(join(root, name));
  return Boolean(stat?.isDirectory() && stat.uid === uid);
}

/**
 * Gives the user back write and search permission on its own folders, so they can be emptied. Run as that user.
 * `-P` does not walk into links and `--no-dereference` does not change what a link points at. A failure is not reported:
 * emptying the folder then fails if it mattered.
 */
function openFolderModes(record: TempRecord, path: string): Promise<void> {
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  return new Promise((done, fail) => {
    const child = spawn("chmod", ["-R", "-P", "--no-dereference", "u+rwX", "--", path], {
      cwd: "/",
      env: { PATH: process.env.PATH ?? "" } as unknown as NodeJS.ProcessEnv,
      ...(isRoot ? { uid: record.uid, gid: record.gid } : {}),
      stdio: "ignore",
      timeout: CHMOD_TIMEOUT_MS,
      killSignal: "SIGKILL"
    });
    child.once("error", fail);
    child.once("exit", () => done());
  });
}

/**
 * Removes one recorded folder. What is inside is walked and deleted only by processes of the folder's recorded project
 * user, never by root: a record with root's uid or group, or without either, is refused. This process (root in
 * production) does one thing itself, a non-recursive `rmdir` of the emptied folder, because no project user can change
 * the root's entries; for the same reason none can swap that entry. A folder that is already gone counts as removed.
 *
 * The link check covers the folder itself. Links inside it are left alone by chmod's flags and by the remove helper
 * (`fs.rmSync` removes a link, never its target). Another process of the same user can change the content while this
 * runs: it can then only reach what that user can reach, or make the removal fail (threat model Known gaps).
 */
export async function removeTempFolder(root: string, rootOwnerUid: number, record: TempRecord): Promise<void> {
  if (!NAME_PATTERN.test(record.name)) throw new TempFolderError("bad_name");
  // As root, these ids are what the delete switches to: anything but a plain user's would leave it running as root.
  if (![record.uid, record.gid].every((id) => Number.isInteger(id) && id > 0)) throw new TempFolderError("root_user");
  prepareTempRoot(root, rootOwnerUid);
  const path = join(root, record.name);
  const stat = lstatOrNull(path);
  if (!stat) return;
  if (!stat.isDirectory()) throw new TempFolderError("not_a_folder");
  if (stat.uid !== record.uid) throw new TempFolderError("wrong_owner");
  await openFolderModes(record, path);
  await emptyProjectFolder({ uid: record.uid, gid: record.gid }, root, path);
  try {
    rmdirSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}
