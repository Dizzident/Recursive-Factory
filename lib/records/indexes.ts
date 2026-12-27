/**
 * The indexes the app writes at each merge (decision 0060): one line for each known gap and each decision record, made
 * from the files in the merged tree. A gap or a record is a file of its own under a name no other session takes (a
 * session's own id), so two sessions that each add one never touch the same file; only the app writes the index.
 */

import { DECISIONS_DIR, DECISIONS_INDEX, GAPS_DIR, GAPS_INDEX } from "@/lib/records/app-written";
import { filePrelude } from "@/lib/records/format";
import type { GeneratedFile, RecordGit } from "@/lib/records/write";

/** A known gap: `NNN.md` for the gaps numbered before 2026-12-26, `<session id>-<n>.md` or `op-<yyyymmdd>-<n>.md` after. */
export const GAP_NAME = /^(?:(\d{3})|([a-z]{1,8}-[0-9a-z]{1,16}-\d{1,4}))\.md$/;
/** A decision record: `NNNN-slug.md` for those numbered before, `<session id>-<n>-slug.md` or `op-<yyyymmdd>-<n>-slug.md` after. */
export const DECISION_NAME = /^(?:(\d{4})|([a-z]{1,8}-[0-9a-z]{1,16}-\d{1,4}))-[a-z0-9][a-z0-9-]*\.md$/;

const MAX_TITLE = 200;

/**
 * Text from a file as one line of markdown that cannot become a link, an image, HTML, a heading or a table cell, or hide
 * itself: markdown's own characters are escaped and invisible ones written as their code.
 */
export function inlineText(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  const cut = line.length > MAX_TITLE ? `${line.slice(0, MAX_TITLE)}…` : line;
  return cut
    .replace(/[\\`*_{}[\]()<>#+!|~&]/g, (char) => `\\${char}`)
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb]|[\ud800-\udfff]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/** A gap's title: its first bold part, without the number the old list gave it. */
export function gapTitle(content: string): string {
  const first = content.split("\n").find((line) => line.trim()) ?? "";
  const bold = /\*\*([^*]+)\*\*/.exec(first)?.[1];
  return (bold ?? first.replace(/^\s*\d+\.\s+/, "")).trim() || "(no title)";
}

/** A record's title: its first heading, without its number. */
export function decisionTitle(content: string): string {
  const heading = content.split("\n").find((line) => line.startsWith("# ")) ?? "";
  return heading.replace(/^#\s+(?:\d{4}[.:]?\s+)?/, "").trim() || "(no title)";
}

export interface IndexedFile {
  name: string;
  content: string;
}

/** Numbered ones by number, then the rest by name: the same files give the same index. */
function ordered<T extends IndexedFile>(files: readonly T[], pattern: RegExp): T[] {
  const key = (name: string) => pattern.exec(name)?.[1];
  return [...files].sort((a, b) => {
    const [x, y] = [key(a.name), key(b.name)];
    if (x && y) return Number(x) - Number(y);
    if (x || y) return x ? -1 : 1;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
}

export const GAPS_PRELUDE = filePrelude("Known gaps", [
  "Written by the app at each merge (decision 0060); a change to this file is refused. One line for each file in this folder.",
  "A gap is a file of its own: `NNN.md` for the gaps the threat model numbered before decision 0060, which keep their numbers, and `<session id>-<n>.md` for a new one, so two sessions never take the same name. Citing a gap by its number or id stays valid."
]);

export const DECISIONS_PRELUDE = filePrelude("Decision records", [
  "Written by the app at each merge (decision 0060); a change to this file is refused. One line for each record in this folder; README.md explains the format.",
  "A record is `NNNN-slug.md` for those numbered before 2026-12-26 and `<session id>-<n>-slug.md` for a new one, so two sessions never take the same name."
]);

export function renderGapsIndex(files: readonly IndexedFile[]): string {
  const gaps = ordered(files.filter((file) => GAP_NAME.test(file.name)), GAP_NAME);
  const lines = gaps.map((file) => {
    const id = file.name.slice(0, -3);
    return `- [${/^\d{3}$/.test(id) ? String(Number(id)) : id}](${file.name}): ${inlineText(gapTitle(file.content))}`;
  });
  return `${GAPS_PRELUDE}${lines.length ? `${lines.join("\n")}\n` : "No known gaps.\n"}`;
}

export function renderDecisionsIndex(files: readonly IndexedFile[]): string {
  const records = ordered(files.filter((file) => DECISION_NAME.test(file.name)), DECISION_NAME);
  const lines = records.map((file) => `- [${file.name.slice(0, -3)}](${file.name}): ${inlineText(decisionTitle(file.content))}`);
  return `${DECISIONS_PRELUDE}${lines.length ? `${lines.join("\n")}\n` : "No decision records.\n"}`;
}

const SHA = /^[0-9a-f]{40,64}$/;

/** The ordinary files directly in a folder of a commit, read as stored objects. Undefined when git could not say. */
function filesIn(git: RecordGit, commit: string, folder: string, pattern: RegExp): IndexedFile[] | undefined {
  const listed = git(["--no-replace-objects", "ls-tree", "-z", `${commit}:${folder}`]);
  if (listed === undefined) return undefined;
  const wanted: Array<{ name: string; blob: string }> = [];
  for (const entry of listed.split("\0").filter(Boolean)) {
    const tab = entry.indexOf("\t");
    const [mode, type, blob] = entry.slice(0, tab).split(" ");
    const name = entry.slice(tab + 1);
    if (mode !== "100644" || type !== "blob" || !SHA.test(blob ?? "") || !pattern.test(name)) continue;
    wanted.push({ name, blob: blob! });
  }
  if (!wanted.length) return [];
  // All in one git process: one each (about 400 for 200 decisions and 200 gaps) took over 20 seconds per merge.
  const together = readBlobs(git, wanted.map(({ blob }) => blob));
  const files: IndexedFile[] = [];
  for (const [index, { name, blob }] of wanted.entries()) {
    const content = together ? together[index] : git(["--no-replace-objects", "cat-file", "blob", blob]);
    if (content === undefined) return undefined;
    files.push({ name, content });
  }
  return files;
}

/**
 * The blobs, in order, read by one `git cat-file --batch`; undefined when that cannot be read exactly (git failed, an
 * object is missing or not a blob, or a size does not match the text as read, as for a file that is not UTF-8), and the
 * caller then reads each on its own as before.
 */
export function readBlobs(git: RecordGit, blobs: readonly string[]): string[] | undefined {
  const out = git(["--no-replace-objects", "cat-file", "--batch"], `${blobs.join("\n")}\n`);
  if (out === undefined) return undefined;
  const bytes = Buffer.from(out, "utf8");
  const contents: string[] = [];
  let at = 0;
  for (const blob of blobs) {
    const end = bytes.indexOf(0x0a, at);
    if (end < 0) return undefined;
    const header = /^([0-9a-f]{40,64}) blob (\d+)$/.exec(bytes.subarray(at, end).toString("latin1"));
    if (!header || header[1] !== blob) return undefined;
    const size = Number(header[2]);
    const start = end + 1;
    if (start + size >= bytes.length || bytes[start + size] !== 0x0a) return undefined;
    contents.push(bytes.subarray(start, start + size).toString("utf8"));
    at = start + size + 1;
  }
  return at === bytes.length ? contents : undefined;
}

const existsAt = (git: RecordGit, commit: string, path: string) => Boolean(git(["--no-replace-objects", "ls-tree", "-z", commit, "--", path])?.trim());

/**
 * The indexes to write for a merge: each one the project keeps at `before` (the app does not add one to a project that has
 * none), made from the merge's tree. Undefined entries are skipped: an index that cannot be made stays as it was.
 */
export function generatedIndexes(git: RecordGit, before: string, merged: string): GeneratedFile[] {
  const out: GeneratedFile[] = [];
  const indexes = [
    { path: GAPS_INDEX, folder: GAPS_DIR, pattern: GAP_NAME, render: renderGapsIndex },
    { path: DECISIONS_INDEX, folder: DECISIONS_DIR, pattern: DECISION_NAME, render: renderDecisionsIndex }
  ];
  for (const index of indexes) {
    if (!existsAt(git, before, index.path)) continue;
    const files = filesIn(git, merged, index.folder, index.pattern);
    if (files) out.push({ path: index.path, content: index.render(files) });
  }
  return out;
}
