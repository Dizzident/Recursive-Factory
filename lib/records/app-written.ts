/**
 * The files only the app writes (decision 0060), and the check that refuses an agent's change to any of them before it is
 * merged into rf/integration. The check compares the two trees git stores, never a working folder, so it covers every
 * route: an edit, a rename or deletion, a symlink or a mode change, a type change of a folder above, another spelling of
 * the name (case, compatibility forms), a merge commit that changes the file, and a script that writes it while the
 * checks run (the app builds its own commit from stored objects; lib/records/write.ts).
 */

export const RECORDS_DIR = "docs/records";
/** The app's change log: one entry per merge, from the records. */
export const APP_LOG = `${RECORDS_DIR}/change-log.md`;
/** History, frozen on 2026-12-26: no one adds to it any more, the app included. */
export const FROZEN_CHANGE_LOG = "docs/security/change-log.md";
export const GAPS_DIR = "docs/security/known-gaps";
export const GAPS_INDEX = `${GAPS_DIR}/index.md`;
export const DECISIONS_DIR = "docs/decisions";
export const DECISIONS_INDEX = `${DECISIONS_DIR}/index.md`;
export const PLAN_FILE = "IMPLEMENTATION_PLAN.md";
/** Sections of the plan whose every item was done, moved there unchanged on 2026-12-26: history, under the records folder. */
export const PLAN_ARCHIVE_DIR = `${RECORDS_DIR}/plan-archive`;
export const STATUS_START = "<!-- app-written status: start. The app writes this part from its task records at each merge; a change to it is refused. -->";
export const STATUS_END = "<!-- app-written status: end -->";

/** Exact files the app writes or keeps frozen, besides everything under `RECORDS_DIR`. */
const FILES = [FROZEN_CHANGE_LOG, GAPS_INDEX, DECISIONS_INDEX];

/** One spelling for every way a name can look the same: compatibility forms folded, case dropped. */
export function foldPath(path: string): string {
  return path.normalize("NFKC").toLowerCase().replace(/\/+$/, "");
}

const FOLDED_DIR = foldPath(RECORDS_DIR);
const FOLDED_FILES = FILES.map(foldPath);

/**
 * Whether a changed path touches what only the app writes: the records folder or anything in it, one of the files, a
 * folder above any of them (a symlink, file or submodule there would replace it), or another spelling of the plan's name.
 * Paths are git's changed files, not folders: a change below a folder does not name the folder.
 */
export function isAppWrittenPath(path: string): boolean {
  const folded = foldPath(path);
  if (folded === FOLDED_DIR || folded.startsWith(`${FOLDED_DIR}/`)) return true;
  // Another spelling of the plan's name, beside the plan itself, could be taken for it.
  if (folded === foldPath(PLAN_FILE) && path !== PLAN_FILE) return true;
  return [FOLDED_DIR, ...FOLDED_FILES].some((protectedPath) => protectedPath === folded || protectedPath.startsWith(`${folded}/`));
}

/** Whether the app itself changes this path at a merge: the records folder and the generated indexes, not the frozen log. */
export function isWrittenByApp(path: string): boolean {
  const folded = foldPath(path);
  return folded === FOLDED_DIR || folded.startsWith(`${FOLDED_DIR}/`) || folded === foldPath(GAPS_INDEX) || folded === foldPath(DECISIONS_INDEX);
}

/**
 * The app's part of the plan: the text from the start marker to the end marker. `null` when the file has no such part;
 * `"malformed"` when the markers are not exactly one pair in order.
 */
export function statusBlock(content: string | undefined): string | null | "malformed" {
  if (content === undefined) return null;
  const starts = content.split(STATUS_START).length - 1;
  const ends = content.split(STATUS_END).length - 1;
  if (!starts && !ends) return null;
  if (starts !== 1 || ends !== 1) return "malformed";
  const start = content.indexOf(STATUS_START);
  const end = content.indexOf(STATUS_END);
  return end > start ? content.slice(start, end + STATUS_END.length) : "malformed";
}

/** How the app's check reads git: argument lists only, and stdout or undefined. */
export type ReadGit = (args: string[]) => string | undefined;

/** The plan's text and mode at a commit; null when the file is not there, undefined when git could not say. */
function planAt(git: ReadGit, commit: string): { text: string; mode: string } | null | undefined {
  const listed = git(["--no-replace-objects", "ls-tree", "-z", commit, "--", PLAN_FILE]);
  if (listed === undefined) return undefined;
  if (!listed) return null;
  const [meta] = listed.split("\t");
  const [mode, type, blob] = meta.split(" ");
  if (type !== "blob" || !/^[0-9a-f]{40,64}$/.test(blob ?? "")) return { text: "", mode: mode ?? "" };
  const text = git(["--no-replace-objects", "cat-file", "blob", blob]);
  return text === undefined ? undefined : { text, mode };
}

/**
 * The plan's app part as it must stay: the status block, or for a plan whose markers are already not one pair in order
 * (a hand commit), everything from the first marker to the end of the last, so that part cannot be rewritten either.
 */
function appPart(text: string | undefined): string | null {
  const block = statusBlock(text);
  if (block !== "malformed") return block;
  const content = text ?? "";
  const present = [STATUS_START, STATUS_END].filter((marker) => content.includes(marker));
  const first = Math.min(...present.map((marker) => content.indexOf(marker)));
  const last = Math.max(...present.map((marker) => content.lastIndexOf(marker) + marker.length));
  return `malformed:${content.slice(first, last)}`;
}

export type AppWrittenCheck = { ok: true } | { ok: false; paths: string[] } | { ok: false; unreadable: string };

/**
 * What a merge result changes of the app's files, compared with rf/integration before it. Every changed path of the two
 * trees is looked at, by name and by mode; the plan's app part must be the same text in both.
 */
export function appWrittenChanges(git: ReadGit, before: string, merged: string): AppWrittenCheck {
  const listed = git(["--no-replace-objects", "diff-tree", "-r", "-z", "--no-renames", "--name-only", "--ignore-submodules=none", before, merged]);
  if (listed === undefined) return { ok: false, unreadable: "git could not list what the merge changes" };
  const paths = listed.split("\0").filter(Boolean).filter(isAppWrittenPath);
  const [planBefore, planAfter] = [planAt(git, before), planAt(git, merged)];
  if (planBefore === undefined || planAfter === undefined) return { ok: false, unreadable: `git could not read ${PLAN_FILE}` };
  const blockBefore = appPart(planBefore?.text);
  const blockAfter = appPart(planAfter?.text);
  if (blockBefore !== blockAfter) paths.push(`${PLAN_FILE} (the part between the app's status markers)`);
  // The app writes only an ordinary file: another mode would stop it from writing the status again.
  else if (blockBefore !== null && planBefore && planAfter && planBefore.mode !== planAfter.mode) paths.push(`${PLAN_FILE} (its mode)`);
  return paths.length ? { ok: false, paths: [...new Set(paths)] } : { ok: true };
}

/** What the hand-back tells the session; names come from the branch and are cleaned by the caller. */
export function appWrittenHandBack(paths: readonly string[]): string {
  return [
    "Your branch changes files that only the app writes, so it was not merged:",
    ...paths.map((path) => `- ${path}`),
    `Undo those changes: restore each file to its version on rf/integration (\`git checkout rf/integration -- <path>\`, or remove a file you added) and commit, then merge rf/integration again. The app writes ${APP_LOG}, the indexes ${GAPS_INDEX} and ${DECISIONS_INDEX}, and the status part of ${PLAN_FILE} itself, from its records, at each merge. ${FROZEN_CHANGE_LOG} is history and is frozen: name each loosening under \`Loosenings:\` in your final report instead of writing a change-log line.`
  ].join("\n");
}
