/**
 * Reads a change as the must-ask check needs it: every changed file, whole, before and after, by object id. No diff text:
 * a .gitattributes file, a diff driver or a replacement ref cannot hide anything from it.
 */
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

/** The change between two commits; undefined when the list of files could not be read in full. */
export async function readChangedFiles(git: ReadGit, from: string, to: string): Promise<ChangedFile[] | undefined> {
  if (!OBJECT_ID.test(from) || !OBJECT_ID.test(to)) return undefined;
  const read = async (args: string[]) => {
    const result = await git(["--no-replace-objects", ...args]);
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
  const trees = await Promise.all([from, to].map(async (commit) => (await read(["ls-tree", "-r", "-z", "--name-only", "--full-tree", commit]))?.split("\0").filter(Boolean)));
  if (!trees[0] || !trees[1]) return undefined;
  const sameName = sharedNames(trees[1], entries.filter(({ modes }) => /^0+$/.test(modes[0])).map(({ path }) => path));
  const onServer = await Promise.all(trees.map((tree, index) => serverScripts(new Set(tree), async (path) => {
    const text = await read(["cat-file", "blob", `${index ? to : from}:${path}`]);
    return text !== undefined && text.length <= MAX_FILE_BYTES ? text : undefined;
  })));
  if (!onServer[0] || !onServer[1]) return undefined;
  let total = 0;
  const version = async (mode: string, id: string): Promise<FileVersion | undefined> => {
    if (/^0+$/.test(id) && /^0+$/.test(mode)) return undefined;
    const text = mode === SUBMODULE || total > MAX_CHANGE_BYTES ? undefined : await read(["cat-file", "blob", id]);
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
