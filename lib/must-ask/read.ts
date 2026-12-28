/**
 * Reads a change as the must-ask check needs it: every changed file, whole, before and after, by object id. No diff text:
 * a .gitattributes file, a diff driver or a replacement ref cannot hide anything from it.
 */
import { createHash } from "node:crypto";
import type { ChangedFile, FileVersion } from "./effects";
import { serverScripts } from "./deploy-script";
import { sharedNames } from "./modules";
import { isWholeFile } from "./places";

export type ReadGit = (args: string[]) => Promise<{ status: number | null; stdout: string; timedOut?: boolean; overflowed?: boolean }>;

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ENTRY = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]+) ([0-9a-f]+) [ADMT]$/;
const SUBMODULE = "160000";
/** Of one file. The largest today, the security change log, has 0.3 MB and grows by about 0.07 MB a day. */
export const MAX_FILE_BYTES = 8 * 1024 * 1024;
/** What git may print for one of them, with room to tell a file that is too large from one that just fits. */
export const MAX_READ_BYTES = 2 * MAX_FILE_BYTES;
/** Of all files of a change together, before and after. */
const MAX_CHANGE_BYTES = 64 * 1024 * 1024;
/** Reads running at once: each is a git process of the project's user. */
const PARALLEL = 8;
/**
 * What does not change for an object id, remembered per reader (`ReadGit`; the door makes one per checkout for one run,
 * see `withDoorSeries` in lib/must-ask/main-door.ts) across reads: per commit the names in its tree and the scripts a
 * deploy or the updater runs there (at most MAX_REMEMBERED_COMMITS each). Git does not check a tree or commit against its
 * id, so these live no longer than the reader: a forgery must be in place again at every run. A blob's text (at most
 * MAX_REMEMBERED_BYTES in all) is kept in the reader's `BlobStore`, which may outlive it (`shareBlobStore`), since it is
 * kept only once checked against its id (`isBlobText`). Never a failed read. Whether a path is new depends on history,
 * and is read anew every time.
 */
const MAX_REMEMBERED_BYTES = 64 * 1024 * 1024;
const MAX_REMEMBERED_COMMITS = 64;
export interface BlobStore {
  blobs: Map<string, string>;
  blobBytes: number;
}
export const newBlobStore = (): BlobStore => ({ blobs: new Map(), blobBytes: 0 });
interface Remembered {
  trees: Map<string, string[]>;
  server: Map<string, Set<string>>;
}
const REMEMBERED = new WeakMap<ReadGit, Remembered>();
const BLOB_STORES = new WeakMap<ReadGit, BlobStore>();
/** The checked blob texts `git` keeps, and finds, in `store`: shared by readers of one checkout in turn. */
export function shareBlobStore(git: ReadGit, store: BlobStore): void {
  BLOB_STORES.set(git, store);
}
/** Other work of the app runs between two reads once reading took this long without a break. */
const SLICE_MS = 20;

function recall<T>(map: Map<string, T>, key: string): T | undefined {
  const value = map.get(key);
  if (value !== undefined) {
    map.delete(key);
    map.set(key, value);
  }
  return value;
}

function keep<T>(map: Map<string, T>, key: string, value: T): void {
  map.set(key, value);
  while (map.size > MAX_REMEMBERED_COMMITS) map.delete(map.keys().next().value!);
}

function keepBlob(known: BlobStore, id: string, text: string): void {
  if (text.length > MAX_FILE_BYTES || known.blobs.has(id)) return;
  known.blobs.set(id, text);
  known.blobBytes += text.length;
  while (known.blobBytes > MAX_REMEMBERED_BYTES) {
    const [oldest, value] = known.blobs.entries().next().value!;
    known.blobs.delete(oldest);
    known.blobBytes -= value.length;
  }
}

/**
 * Whether `text` is what the blob `id` holds. `git cat-file blob <id>` does not check a loose object against its id, and
 * agents can write the object store: a forged object would be read, judged and remembered as the file. Blobs are read as
 * `<id>^{blob}`, which git checks against its id first, but an object swapped between that check and the print would
 * pass it, so the text is checked here again. Where git gave bytes that are not text, they came back as U+FFFD and cannot
 * be checked here: undefined, and only git's own check stands for them (docs/security/known-gaps/op-rec-2.md).
 */
export function isBlobText(id: string, text: string): boolean | undefined {
  if (!OBJECT_ID.test(id)) return false;
  const bytes = Buffer.from(text, "utf8");
  if (createHash(id.length === 40 ? "sha1" : "sha256").update(`blob ${bytes.length}\0`).update(bytes).digest("hex") === id) return true;
  return text.includes("\uFFFD") ? undefined : false;
}

/** The change between two commits; undefined when the list of files could not be read in full. */
export async function readChangedFiles(git: ReadGit, from: string, to: string): Promise<ChangedFile[] | undefined> {
  if (!OBJECT_ID.test(from) || !OBJECT_ID.test(to)) return undefined;
  const known = REMEMBERED.get(git) ?? { trees: new Map(), server: new Map() };
  REMEMBERED.set(git, known);
  const blobs = BLOB_STORES.get(git) ?? newBlobStore();
  BLOB_STORES.set(git, blobs);
  let since = Date.now();
  const read = async (args: string[]) => {
    const result = await git(["--no-replace-objects", ...args]);
    if (Date.now() - since >= SLICE_MS) {
      await new Promise((resolve) => setImmediate(resolve));
      since = Date.now();
    }
    return result.status === 0 && !result.timedOut && !result.overflowed ? result.stdout : undefined;
  };
  const list = await read(["diff-tree", "-r", "-z", "--no-renames", "--ignore-submodules=none", from, to]);
  // A name that is not valid text could stand for two files.
  if (list === undefined || list.includes("\uFFFD") || (list && !list.endsWith("\0"))) return undefined;
  const fields = list ? list.slice(0, -1).split("\0") : [];
  const entries: Array<{ path: string; modes: string[]; ids: string[] }> = [];
  for (let index = 0; index < fields.length; index += 2) {
    const entry = ENTRY.exec(fields[index]);
    const path = fields[index + 1];
    if (!entry || !path) return undefined;
    entries.push({ path, modes: [entry[1], entry[2]], ids: [entry[3], entry[4]] });
  }
  // What stands beside the changed files counts too: another file of the same name, and what a deploy or the updater runs.
  const trees = await Promise.all(
    [from, to].map(async (commit) => {
      const listed = recall(known.trees, commit);
      if (listed) return listed;
      const names = (await read(["ls-tree", "-r", "-z", "--name-only", "--full-tree", commit]))?.split("\0").filter(Boolean);
      if (names) keep(known.trees, commit, names);
      return names;
    })
  );
  if (!trees[0] || !trees[1]) return undefined;
  const sameName = sharedNames(trees[1], entries.filter(({ modes }) => /^0+$/.test(modes[0])).map(({ path }) => path));
  const onServer = await Promise.all(
    trees.map(async (tree, index) => {
      const commit = index ? to : from;
      const scripts = recall(known.server, commit);
      if (scripts) return scripts;
      const found = await serverScripts(new Set(tree), async (path) => {
        const text = await read(["cat-file", "blob", `${commit}:${path}`]);
        return text !== undefined && text.length <= MAX_FILE_BYTES ? text : undefined;
      });
      if (found) keep(known.server, commit, found);
      return found;
    })
  );
  if (!onServer[0] || !onServer[1]) return undefined;
  let total = 0;
  const version = async (mode: string, id: string): Promise<FileVersion | undefined> => {
    if (/^0+$/.test(id) && /^0+$/.test(mode)) return undefined;
    const kept = mode === SUBMODULE || total > MAX_CHANGE_BYTES ? undefined : recall(blobs.blobs, id);
    let text = kept ?? (mode === SUBMODULE || total > MAX_CHANGE_BYTES ? undefined : await read(["cat-file", "blob", `${id}^{blob}`]));
    // One that is not what its id says is one that could not be read: it asks, and is neither remembered nor kept. One
    // kept was checked when it was kept.
    if (kept === undefined && text !== undefined && isBlobText(id, text) === false) text = undefined;
    if (kept === undefined && text !== undefined) keepBlob(blobs, id, text);
    total += text?.length ?? 0;
    // A file that is too large is one that could not be read: it asks.
    return { mode, id, text: text !== undefined && text.length > MAX_FILE_BYTES ? undefined : text };
  };
  const files: ChangedFile[] = new Array(entries.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: PARALLEL }, async () => {
      while (next < entries.length) {
        const index = next;
        next += 1;
        const { path, modes, ids } = entries[index];
        files[index] = { path, before: await version(modes[0], ids[0]), after: await version(modes[1], ids[1]) };
        if (sameName.has(path)) files[index].sameName = sameName.get(path);
        if (onServer.some((scripts) => scripts!.has(path))) files[index].onServer = true;
        // One that was there once and is put back is not new.
        if (!files[index].before && isWholeFile(path)) files[index].isNew = (await read(["--literal-pathspecs", "rev-list", "--full-history", "-n", "1", from, "--", path])) === "";
      }
    })
  );
  return files;
}
