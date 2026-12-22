/**
 * Whether a package.json change only moves the version strings of dependencies that are already there. Both readings must
 * agree: the changed lines of the diff (so nothing else was touched in the text) and the two parsed files (so a line that
 * looks like a version is really one of a dependency). Anything unreadable or unexpected is not version-only.
 */
import { isDeepStrictEqual } from "node:util";

const SECTIONS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
/** One dependency line as npm writes it: four spaces, name, value, an optional comma and nothing else. */
const LINE = /^ {4}"((?:@[a-z0-9~._-]+\/)?[a-z0-9~._-]+)": "([^"\\]*)",?$/;
/** A version or range of the registry package: no tag, address, path or alias, which would change where it comes from. */
const COMPARATOR = /^(?:\^|~|>=?|<=?|=)?v?\d+(?:\.(?:\d+|x|\*)){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/** npm reads these as a file in the repository, even when the rest looks like a version (`1.0.0-x.tgz`). */
const LOCAL_FILE = /\.(?:tgz|tar\.gz|tar)$/i;

const isVersion = (value: unknown): boolean =>
  typeof value === "string" && value.split(/ \|\| | /).every((part) => COMPARATOR.test(part) && !LOCAL_FILE.test(part));

/** The removed and added lines of a unified diff; undefined when a hunk is missing or cut short. */
export function changedLines(diff: string): { removed: string[]; added: string[] } | undefined {
  const lines = diff.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const removed: string[] = [];
  const added: string[] = [];
  let before = 0;
  let after = 0;
  let hunks = 0;
  for (const line of lines) {
    if (before > 0 || after > 0) {
      if (line.startsWith("-")) {
        removed.push(line.slice(1));
        before -= 1;
      } else if (line.startsWith("+")) {
        added.push(line.slice(1));
        after -= 1;
      } else if (line.startsWith(" ")) {
        before -= 1;
        after -= 1;
      } else if (!line.startsWith("\\")) {
        return undefined;
      }
      continue;
    }
    const header = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (header) {
      before = Number(header[1] ?? 1);
      after = Number(header[2] ?? 1);
      hunks += 1;
    } else if (hunks && !line.startsWith("\\")) {
      return undefined;
    }
  }
  return hunks && before === 0 && after === 0 ? { removed, added } : undefined;
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The dependency names whose version differs; undefined when anything else differs. */
function bumpedNames(before: Record<string, unknown>, after: Record<string, unknown>): string[] | undefined {
  if (!isDeepStrictEqual(Object.keys(before).sort(), Object.keys(after).sort())) return undefined;
  const names: string[] = [];
  for (const key of Object.keys(before)) {
    if (isDeepStrictEqual(before[key], after[key])) continue;
    if (!SECTIONS.includes(key)) return undefined;
    const old = before[key] as Record<string, unknown> | null;
    const next = after[key] as Record<string, unknown> | null;
    if (!old || !next || typeof old !== "object" || typeof next !== "object" || Array.isArray(old) || Array.isArray(next)) return undefined;
    if (!isDeepStrictEqual(Object.keys(old).sort(), Object.keys(next).sort())) return undefined;
    for (const name of Object.keys(old)) {
      if (old[name] === next[name]) continue;
      if (!isVersion(old[name]) || !isVersion(next[name])) return undefined;
      names.push(name);
    }
  }
  return names;
}

export function isVersionOnlyPackageChange(diff: string, contents: { before: string; after: string } | undefined): boolean {
  const header = diff.split("\n@@")[0];
  if (/^(new file|deleted file|old mode|new mode|rename |copy |similarity |Binary |GIT binary)/m.test(header)) return false;
  const lines = changedLines(diff);
  const before = contents && parseObject(contents.before);
  const after = contents && parseObject(contents.after);
  if (!lines || !before || !after) return false;
  const names = (changed: string[]) => changed.map((line) => LINE.exec(line)?.[1]);
  const removed = names(lines.removed);
  const added = names(lines.added);
  const bumped = bumpedNames(before, after);
  if (!bumped?.length || [...removed, ...added].includes(undefined)) return false;
  if (![...lines.removed, ...lines.added].every((line) => isVersion(LINE.exec(line)![2]))) return false;
  return isDeepStrictEqual(removed.sort(), added.sort()) && isDeepStrictEqual(added, bumped.sort());
}
