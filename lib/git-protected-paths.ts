/**
 * Files the app never pushes on a review branch: everything under a root `.github` (workflows, actions, CODEOWNERS)
 * and the CODEOWNERS files GitHub reads at the root and in `docs/`, matched ignoring case, whatever their type. A
 * branch whose unpublished commits change one is pushed as a filtered copy that takes these files from the default
 * branch's tip; a person applies the changes (docs/decisions/0019).
 *
 * Every git command here runs in the private bare mirror through `git`, which lib/git-network.ts gives no key and
 * which talks to no remote. Errors are fixed text: no file name or git output leaves this module in an error.
 */
import { createHash } from "node:crypto";

import { oneLine } from "@/lib/playbooks/text";
import type { HeldFiles } from "@/lib/types";

export type MirrorGit = (args: string[], options?: { input?: string }) => { status: number | null; stdout: string; error?: Error };

export class ProtectedPathsError extends Error {
  constructor(
    readonly reason: "unreadable" | "unrelated" | "diverged" | "foreign",
    message: string
  ) {
    super(message);
  }
}

const OBJECT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const MAX_NAMES = 20;
const MAX_NAME_CHARS = 120;
const MAX_ENTRIES = 1000;
const ABSENT = "absent";
const IDENTITY = ["-c", "user.name=Recursive Factory Bot", "-c", "user.email=recursive-factory-bot@local"];
const HISTORY_PATHSPECS = [":(icase).github", ":(icase)codeowners", ":(icase)docs/codeowners"];

const unreadable = () => new ProtectedPathsError("unreadable", "Refusing to push: the protected files of this branch could not be checked.");

interface Entry {
  mode: string;
  type: string;
  oid: string;
  name: string;
}

const lower = (name: string) => name.toLowerCase();
const isProtectedRoot = (name: string) => lower(name) === ".github" || lower(name) === "codeowners";
const isDocs = (entry: Entry) => entry.type === "tree" && lower(entry.name) === "docs";
const isOwnersFile = (name: string) => lower(name) === "codeowners";
const hashPath = (path: string) => createHash("sha256").update(path).digest("hex");

function reader(git: MirrorGit) {
  const trees = new Map<string, Entry[]>();
  const leafLists = new Map<string, Entry[]>();

  const run = (args: string[], input?: string): string => {
    const result = git(args, input === undefined ? undefined : { input });
    if (result.error || result.status !== 0) {
      throw unreadable();
    }
    return result.stdout;
  };
  /** git's "no" (status 1) is an answer; anything else that is not success is a failure. */
  const ask = (args: string[]): { yes: boolean; stdout: string } => {
    const result = git(args);
    if (result.error || (result.status !== 0 && result.status !== 1)) {
      throw unreadable();
    }
    return { yes: result.status === 0, stdout: result.stdout };
  };
  const ids = (output: string) => output.split("\n").filter((line) => OBJECT_ID.test(line));

  const parse = (output: string): Entry[] =>
    output
      .split("\0")
      .filter(Boolean)
      .map((record) => {
        const match = /^(\d+) (blob|tree|commit) ([0-9a-f]+)\t([\s\S]+)$/.exec(record);
        // A name that is not UTF-8 would be rewritten on the way back into a tree, so it is refused.
        if (!match || match[4].includes("\ufffd")) {
          throw unreadable();
        }
        return { mode: match[1], type: match[2], oid: match[3], name: match[4] };
      });

  const list = (treeish: string): Entry[] => {
    let entries = trees.get(treeish);
    if (!entries) {
      entries = parse(run(["ls-tree", "-z", treeish]));
      trees.set(treeish, entries);
    }
    return entries;
  };

  /** The protected entries of a commit or tree, each named by its path: `.github` itself, not what is under it. */
  const protectedEntries = (treeish: string): Entry[] =>
    list(treeish).flatMap((entry) => {
      if (isProtectedRoot(entry.name)) {
        return [entry];
      }
      return isDocs(entry)
        ? list(entry.oid)
            .filter((child) => isOwnersFile(child.name))
            .map((child) => ({ ...child, name: `${entry.name}/${child.name}` }))
        : [];
    });

  const signature = (entries: Entry[]) => JSON.stringify(entries.map((entry) => [entry.name, entry.mode, entry.oid]).sort());

  /** Every protected file (or link, or submodule): path to `mode id`. */
  const protectedFiles = (treeish: string): Map<string, string> => {
    const files = new Map<string, string>();
    for (const entry of protectedEntries(treeish)) {
      if (entry.type !== "tree") {
        files.set(entry.name, `${entry.mode} ${entry.oid}`);
        continue;
      }
      let leaves = leafLists.get(entry.oid);
      if (!leaves) {
        leaves = parse(run(["ls-tree", "-r", "-z", "--full-tree", entry.oid]));
        leafLists.set(entry.oid, leaves);
      }
      for (const leaf of leaves) {
        files.set(`${entry.name}/${leaf.name}`, `${leaf.mode} ${leaf.oid}`);
      }
    }
    return files;
  };

  const isAncestor = (commit: string, of: string) => ask(["merge-base", "--is-ancestor", commit, of]).yes;
  const mergeBases = (commit: string, others: string[]) => ids(ask(["merge-base", "--all", commit, ...others]).stdout);
  const treeOf = (commit: string) => run(["rev-parse", "--verify", `${commit}^{tree}`]).trim();

  /** `path\0value` for every value the default branch itself had after `since`. */
  const historyValues = (defaultTip: string, since: string): Set<string> => {
    const tokens = run([
      "log",
      "--first-parent",
      "--diff-merges=first-parent",
      "--raw",
      "-z",
      "--no-abbrev",
      "--no-renames",
      "--format=",
      defaultTip,
      `^${since}`,
      "--",
      ...HISTORY_PATHSPECS
    ]).split("\0");
    const values = new Set<string>();
    for (let index = 0; index < tokens.length - 1; index += 1) {
      const match = /^\n*:\d+ (\d+) [0-9a-f]+ ([0-9a-f]+) ([A-Z])/.exec(tokens[index]);
      if (match) {
        index += 1;
        values.add(`${tokens[index]}\0${match[3] === "D" ? ABSENT : `${match[1]} ${match[2]}`}`);
      }
    }
    return values;
  };

  return { run, ask, ids, list, protectedEntries, signature, protectedFiles, isAncestor, mergeBases, treeOf, historyValues };
}

type Reader = ReturnType<typeof reader>;

/**
 * Protected files changed by the commits `tip` would send (those not in the default branch's tip). A commit changes
 * one only when its value differs from every parent's (absence is a value). In a root commit every one counts, and so
 * does each one the default branch has and it lacks: a merge could otherwise take that absence from it unnoticed.
 * Any entry means the branch must not be pushed as it is.
 */
export function findProtectedChanges(git: MirrorGit, tip: string, defaultTip: string | undefined): string[] {
  const read = reader(git);
  const changed = new Set<string>();
  const commits = read.run(["rev-list", "--parents", tip, ...(defaultTip ? ["--not", defaultTip] : [])]).split("\n").filter(Boolean);
  for (const line of commits) {
    const [commit, ...parents] = line.split(" ");
    const own = read.signature(read.protectedEntries(commit));
    if (parents.some((parent) => read.signature(read.protectedEntries(parent)) === own)) {
      continue;
    }
    const files = read.protectedFiles(commit);
    const before = parents.map((parent) => read.protectedFiles(parent));
    if (!parents.length && defaultTip) {
      for (const path of read.protectedFiles(defaultTip).keys()) {
        changed.add(path);
      }
    }
    for (const path of new Set([...files.keys(), ...before.flatMap((map) => [...map.keys()])])) {
      if (before.every((map) => map.get(path) !== files.get(path))) {
        changed.add(path);
      }
    }
  }
  return [...changed].sort();
}

/**
 * Commits the app derived and pushed, as the mirror has them. The durable record is in the app database
 * (lib/git-derived-records.ts); these refs are a working copy, rebuilt by restoreDerivedRefs. Agents can write neither.
 */
export function derivedCommits(git: MirrorGit): string[] {
  const read = reader(git);
  return read.ids(read.run(["for-each-ref", "--format=%(objectname)", "refs/rf-derived/"]));
}

export function recordDerivedCommit(git: MirrorGit, derived: string, source: string): void {
  const read = reader(git);
  read.run(["update-ref", `refs/rf-derived/${derived}`, derived]);
  read.run(["update-ref", `refs/rf-derived-source/${derived}`, source]);
}

/**
 * Makes the refs of recorded derived commits again, for those the mirror holds as commits. A mirror made after a
 * restart may lack some (a branch it has not fetched, a source the branch dropped): that is not an error.
 */
export function restoreDerivedRefs(git: MirrorGit, records: ReadonlyArray<{ derived: string; source: string }>): void {
  if (!records.length) {
    return;
  }
  const read = reader(git);
  const wanted = [...new Set(records.flatMap((record) => [record.derived, record.source]))];
  const commits = new Set(
    read
      .run(["cat-file", "--batch-check=%(objectname) %(objecttype)"], `${wanted.join("\n")}\n`)
      .split("\n")
      .filter((line) => line.endsWith(" commit"))
      .map((line) => line.split(" ")[0])
  );
  const updates = records
    .filter((record) => commits.has(record.derived))
    .flatMap(({ derived, source }) => [
      `update refs/rf-derived/${derived} ${derived}\n`,
      ...(commits.has(source) ? [`update refs/rf-derived-source/${derived} ${source}\n`] : [])
    ]);
  if (updates.length) {
    read.run(["update-ref", "--stdin"], updates.join(""));
  }
}

/** Whether GitHub's review branch holds a derived commit that the branch being pushed does not contain. */
export function holdsMissingDerivedCommit(git: MirrorGit, remoteTip: string, tip: string): boolean {
  // One process however many commits are recorded: the records stay for as long as the project does.
  return reader(git).run(["for-each-ref", "--count=1", `--merged=${remoteTip}`, `--no-merged=${tip}`, "--format=%(objectname)", "refs/rf-derived/"]).trim() !== "";
}

/**
 * Sources of the derived commits that the default branch took and whose source the branch contains. A derived commit
 * that is in the default branch only as the earlier review tip under a later derived commit was not taken: the later
 * one need not hold its work.
 */
function mergedSources(read: Reader, defaultTip: string, tip: string): string[] {
  const merged = new Set(read.ids(read.run(["for-each-ref", `--merged=${defaultTip}`, "--format=%(objectname)", "refs/rf-derived/"])));
  if (!merged.size) {
    return [];
  }
  const derived = new Set(read.ids(read.run(["for-each-ref", "--format=%(objectname)", "refs/rf-derived/"])));
  const taken = new Set([defaultTip]);
  for (const line of read.run(["rev-list", "--parents", defaultTip]).split("\n")) {
    const [commit, ...parents] = line.split(" ");
    if (!derived.has(commit)) {
      parents.forEach((parent) => taken.add(parent));
    }
  }
  const sources = read
    .run(["for-each-ref", `--merged=${tip}`, "--format=%(refname:lstrip=2) %(objectname)", "refs/rf-derived-source/"])
    .split("\n")
    .map((line) => line.split(" "))
    .filter(([commit, source]) => merged.has(commit) && taken.has(commit) && OBJECT_ID.test(source ?? ""))
    .map(([, source]) => source);
  return sources.length ? read.ids(read.run(["merge-base", "--independent", ...sources])) : [];
}

function stripped(read: Reader, treeish: string): Entry[] {
  return read.list(treeish).flatMap((entry) => {
    if (isProtectedRoot(entry.name)) {
      return [];
    }
    if (!isDocs(entry)) {
      return [entry];
    }
    const children = read.list(entry.oid);
    const kept = children.filter((child) => !isOwnersFile(child.name));
    if (kept.length === children.length) {
      return [entry];
    }
    return kept.length ? [{ ...entry, oid: makeTree(read, kept) }] : [];
  });
}

function makeTree(read: Reader, entries: Entry[]): string {
  const input = entries.map((entry) => `${entry.mode} ${entry.type} ${entry.oid}\t${entry.name}\0`).join("");
  return read.run(["mktree", "-z", "--missing"], input).trim();
}

/** A three-way merge of trees, with renames off so nothing is carried into or out of the protected folders. */
function mergeTrees(read: Reader, base: string, ours: string, theirs: string): string | undefined {
  const [b, o, t] = [base, ours, theirs].map((tree) => read.run([...IDENTITY, "commit-tree", "-m", "merge input", tree]).trim());
  const result = read.ask([
    "-c",
    "merge.renames=false",
    "-c",
    "merge.directoryRenames=false",
    "-c",
    "merge.renormalize=false",
    "-c",
    "core.attributesFile=/dev/null",
    "merge-tree",
    "--write-tree",
    `--merge-base=${b}`,
    o,
    t
  ]);
  const tree = result.stdout.split("\n")[0];
  return result.yes && OBJECT_ID.test(tree) ? tree : undefined;
}

/** The default tip's protected files put into a merged tree; undefined when a file is where `docs` has to be. */
function withDefaultProtected(read: Reader, merged: string, defaultTree: string): string | undefined {
  const entries = stripped(read, merged);
  for (const entry of read.list(defaultTree)) {
    if (isProtectedRoot(entry.name)) {
      entries.push(entry);
      continue;
    }
    if (!isDocs(entry)) {
      continue;
    }
    const owners = read.list(entry.oid).filter((child) => isOwnersFile(child.name));
    if (!owners.length) {
      continue;
    }
    const index = entries.findIndex((candidate) => candidate.name === entry.name);
    if (index >= 0 && entries[index].type !== "tree") {
      return undefined;
    }
    const children = index >= 0 ? read.list(entries[index].oid) : [];
    const folder = { ...entry, oid: makeTree(read, [...children, ...owners]) };
    if (index >= 0) entries[index] = folder;
    else entries.push(folder);
  }
  return makeTree(read, entries);
}

function heldFiles(read: Reader, changed: string[], tip: string, defaultTip: string, since: string): HeldFiles | undefined {
  const branch = read.protectedFiles(tip);
  const main = read.protectedFiles(defaultTip);
  const differing = changed.filter((path) => branch.get(path) !== main.get(path));
  if (!differing.length) {
    return undefined;
  }
  // A version the default branch already had (and changed again since) is not held back from anyone.
  const had = read.historyValues(defaultTip, since);
  const paths = differing.filter((path) => !had.has(`${path}\0${branch.get(path) ?? ABSENT}`));
  if (!paths.length) {
    return undefined;
  }
  return {
    names: paths.slice(0, MAX_NAMES).map((path) => oneLine(path.replace(/[\u0080-\u009f\u2028\u2029]/g, " "), MAX_NAME_CHARS)),
    omitted: Math.max(0, paths.length - MAX_NAMES),
    entries: paths.slice(0, MAX_ENTRIES).map((path) => ({ path: hashPath(path), value: branch.get(path) ?? ABSENT })),
    since,
    ...(paths.length > MAX_ENTRIES ? { incomplete: true } : {})
  };
}

/** True when the default branch has, or has had since the branch left it, every held file as the branch has it. */
export function defaultBranchHasHeld(git: MirrorGit, defaultTip: string, held: HeldFiles): boolean {
  if (held.incomplete || !held.entries.length || !OBJECT_ID.test(held.since)) {
    return false;
  }
  const read = reader(git);
  const current = new Map([...read.protectedFiles(defaultTip)].map(([path, value]) => [hashPath(path), value]));
  const open = held.entries.filter((entry) => (current.get(entry.path) ?? ABSENT) !== entry.value);
  if (!open.length) {
    return true;
  }
  const had = new Set(
    [...read.historyValues(defaultTip, held.since)].map((item) => {
      const [path, value] = item.split("\0");
      return `${hashPath(path)}\0${value}`;
    })
  );
  return open.every((entry) => had.has(`${entry.path}\0${entry.value}`));
}

function commitMessage(held: HeldFiles | undefined): string {
  const names = held ? `\n\n${held.names.map((name) => `- ${name}`).join("\n")}${held.omitted ? `\n(and ${held.omitted} more)` : ""}` : "";
  return `Review copy without .github and CODEOWNERS changes\n\nThese files are taken from the default branch. A person applies the branch's changes to them.${names}\n`;
}

/**
 * The filtered copy of `tip`: its changes besides the protected files, applied to the default branch's tip, whose
 * protected files it keeps. `commit` is undefined when that leaves nothing to review. With `remoteTip` (GitHub's
 * review branch) the commit descends from it, so the push is never forced.
 */
export function deriveReviewCommit(
  git: MirrorGit,
  input: { tip: string; defaultTip: string; defaultBranch: string; remoteTip?: string; changed: string[] }
): { commit?: string; held?: HeldFiles } {
  const read = reader(git);
  const { tip, defaultTip, defaultBranch, remoteTip } = input;
  const diverged = () =>
    new ProtectedPathsError(
      "diverged",
      `Nothing was pushed: files under .github and CODEOWNERS are held back, and the rest of the branch could not be applied on top of ${defaultBranch}. ` +
        `${defaultBranch} may contain an earlier filtered push as a squash or rebase merge. Ask the session to merge origin/${defaultBranch} ` +
        "(and rf/integration if relevant) into its branch, resolve and push again. Merge filtered branches with a merge commit."
    );

  const bases = read.mergeBases(defaultTip, [tip]);
  if (!bases.length) {
    throw new ProtectedPathsError("unrelated", "Nothing was pushed: the branch has no common history with the default branch.");
  }
  if (bases.length > 1) {
    throw diverged();
  }
  const [natural] = bases;

  // What the default branch already took from earlier filtered pushes counts as common history.
  let base = makeTree(read, stripped(read, natural));
  const included = [natural];
  for (const source of mergedSources(read, defaultTip, tip)) {
    if (read.isAncestor(source, natural)) {
      continue;
    }
    const shared = read.mergeBases(source, included);
    const combined =
      shared.length === 1
        ? mergeTrees(read, makeTree(read, stripped(read, shared[0])), base, makeTree(read, stripped(read, source)))
        : undefined;
    if (!combined) {
      throw diverged();
    }
    base = combined;
    included.push(source);
  }

  const merged = mergeTrees(read, base, makeTree(read, stripped(read, defaultTip)), makeTree(read, stripped(read, tip)));
  const tree = merged && withDefaultProtected(read, merged, read.treeOf(defaultTip));
  if (!tree) {
    throw diverged();
  }
  if (read.signature(read.protectedEntries(tree)) !== read.signature(read.protectedEntries(defaultTip))) {
    throw unreadable();
  }

  const held = heldFiles(read, input.changed, tip, defaultTip, natural);
  if (tree === read.treeOf(defaultTip)) {
    return { held };
  }

  const parents = [defaultTip];
  if (remoteTip && !read.isAncestor(remoteTip, defaultTip)) {
    const records = derivedCommits(git);
    if (!records.includes(remoteTip) && !read.isAncestor(remoteTip, tip)) {
      throw new ProtectedPathsError("foreign", "Nothing was pushed: the review branch on GitHub holds commits the app did not push.");
    }
    const [, firstParent] = read.run(["rev-list", "--parents", "-n", "1", remoteTip]).trim().split(" ");
    if (records.includes(remoteTip) && firstParent === defaultTip && read.treeOf(remoteTip) === tree) {
      return { commit: remoteTip, held };
    }
    parents.push(remoteTip);
  }
  const commit = read
    .run([...IDENTITY, "commit-tree", tree, ...parents.flatMap((parent) => ["-p", parent]), "-F", "-"], commitMessage(held))
    .trim();
  return { commit, held };
}
