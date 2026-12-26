/**
 * Which files an import could mean by the same name. `@/lib/a` is `lib/a.ts`, but also `lib/a.tsx`, `lib/a/index.js` or a
 * file `lib/a`; the build, the tests and the type check each have an order of their own, so a second one can replace the
 * first in the app while the checks still read the other.
 */
import { posix } from "node:path";

const CODE = /\.[cm]?[jt]sx?$/i;
/** What at least one of the build, the tests and the bundler of the agent host finds without its ending. */
const FOUND = /\.(?:[cm]?[jt]sx?|json|wasm|node|css)$/i;
const DECLARES = /\.d\.[cm]?ts$/i;

/** The names an import can use for a file. */
function namesOf(path: string, ending: RegExp): string[] {
  if (DECLARES.test(path)) return [];
  const name = path.replace(ending, "");
  if (name === path) return posix.extname(path) ? [] : [path];
  // `lib/a/index.ts` is `lib/a` as well.
  return posix.basename(name) === "index" && posix.dirname(name) !== "." ? [name, posix.dirname(name)] : [name];
}

/** For each of `paths`, the other files of the tree that an import of the same name could mean. */
export function sharedNames(tree: readonly string[], paths: readonly string[]): Map<string, string[]> {
  const wanted = new Map<string, string[]>();
  for (const path of paths) {
    // `main` in such a file says which file the folder stands for.
    const names = posix.basename(path) === "package.json" && posix.dirname(path) !== "." ? [posix.dirname(path)] : namesOf(path, CODE);
    for (const name of names) wanted.set(name, [...(wanted.get(name) ?? []), path]);
  }
  const shared = new Map<string, string[]>();
  for (const path of wanted.size ? tree : []) {
    for (const one of new Set(namesOf(path, FOUND).flatMap((name) => wanted.get(name) ?? []))) if (one !== path) shared.set(one, [...(shared.get(one) ?? []), path]);
  }
  return shared;
}

/** A test is started by its own name and imported by nothing. */
export const isTestFile = (path: string) => /^tests\/.*\.test\.[jt]sx?$/.test(path);
