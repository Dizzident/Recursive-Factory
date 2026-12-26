/**
 * Reads a change as the must-ask check needs it: every changed file, whole, before and after, by object id. No diff text:
 * a .gitattributes file, a diff driver or a replacement ref cannot hide anything from it.
 */
import type { ChangedFile, FileVersion } from "./effects";

export type ReadGit = (args: string[]) => Promise<{ status: number | null; stdout: string; timedOut?: boolean; overflowed?: boolean }>;

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ENTRY = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]+) ([0-9a-f]+) [ADMT]$/;
const SUBMODULE = "160000";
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
  const version = async (mode: string, id: string): Promise<FileVersion | undefined> => {
    if (/^0+$/.test(id) && /^0+$/.test(mode)) return undefined;
    return { mode, text: mode === SUBMODULE ? undefined : await read(["cat-file", "blob", id]) };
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
      }
    })
  );
  return files;
}
