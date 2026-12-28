/**
 * Writes the app's records into rf/integration (decision 0060). After a merge has passed its review and checks, the app
 * builds one more commit on top of it, from stored git objects only (never a working folder, which the checks' scripts
 * could have changed): its change-log entry, entries for anything that reached rf/integration outside its merges, the
 * notes that wait, and the generated files. rf/integration then moves once, to that commit, so a merge never lands
 * without its entry. Every entry is also kept in the database, which agents cannot reach: a project without the log file
 * keeps its entries there only, and an entry that could not be committed is written with the next one.
 */

import { getLogger } from "@/lib/logging/logger";
import { addAppLogNote, createAttentionItem, getSessionById, listAppLogEntries, listAppLogNotes, listSessionsForProject, markAppLogNotes, readMetadataValue, releaseAppLogNotes, saveAppLogEntry, writeMetadataValue } from "@/lib/mock-db";
import type { AppLogEntryRecord, AppLogNoteRecord } from "@/lib/mock-db";
import { APP_LOG, FROZEN_CHANGE_LOG, logPart, logPartNumber, PLAN_FILE, RECORDS_DIR } from "@/lib/records/app-written";
import { buildEntry, entryId, sessionFields } from "@/lib/records/entry";
import { generatedIndexes } from "@/lib/records/indexes";
import { projectTasks, renderStatus, withStatus } from "@/lib/records/plan-status";
import type { MergeFacts } from "@/lib/records/entry";
import { filePrelude, isPlain, parseLog, renderEntry } from "@/lib/records/format";
import type { Field } from "@/lib/records/format";
import { redactText } from "@/lib/playbooks/text";
import type { Session } from "@/lib/types";

const logger = getLogger("records.write");

/** git as the record writer uses it: stdout, or undefined when git failed. */
export type RecordGit = (args: string[], input?: string) => string | undefined;

const SHA = /^[0-9a-f]{40,64}$/;
const BUILDER_INSTRUCTIONS = /^docs\/[^/]+\/builder-instructions\.md$/i;
const MAX_OUTSIDE_COMMITS = 50;
const MAX_SUBJECT = 300;
/** A part of the log that passed this size is closed; the next entries start a new part (decision 0060). */
export const LOG_PART_BYTES = 500 * 1024;

/** The start of the app's log, when the app creates the file. */
export const LOG_PRELUDE = filePrelude("Change log", [
  "Written by the app only (decision 0060): one entry for each merge into rf/integration, made from the app's records, and one for anything that reached rf/integration outside its merges.",
  "Every value a person, an owner or an agent wrote is quoted as a JSON string. The app refuses any merge that changes this file. The history before 2026-12-26 is in docs/security/change-log.md, which is frozen."
]);

/** A file the record commit writes, whole. */
export interface GeneratedFile {
  path: string;
  content: string;
}

/** What the caller saves once rf/integration has moved (or not). */
export interface PreparedRecords {
  /** The record commit; absent when the project keeps no log file, or the commit could not be made. */
  commit?: string;
  /** New entries, each rendered; their status is the caller's to set. */
  entries: Array<Omit<AppLogEntryRecord, "status" | "createdAt" | "updatedAt">>;
  /** Earlier entries the file now holds: a pending one, or one the file had lost. */
  rewritten: string[];
  /** Earlier pending entries the file at `before` already holds: their commit landed. */
  landed: string[];
  /** Earlier pending entries whose commit never reached rf/integration. */
  notLanded: string[];
  noteIds: string[];
  /** Notes a landed entry already wrote, with that entry, whose mark another merge took or cleared. */
  relinked: Array<{ noteId: string; entryId: string }>;
  /** What a person should look at: the log file lost or changed entries, holds others, or could not be read. */
  problems: LogProblem[];
  /** Why no record commit was made, when one should have been. */
  failure?: string;
  /** The record commit holds the log with the new entries (not only the generated files). */
  logWritten?: boolean;
}

function blobAt(git: RecordGit, commit: string, path: string): { content?: string; exists: boolean } | undefined {
  const listed = git(["--no-replace-objects", "ls-tree", "-z", commit, "--", path]);
  if (listed === undefined) return undefined;
  if (!listed) return { exists: false };
  const [meta] = listed.split("\t");
  const [mode, type, blob] = meta.split(" ");
  if (type !== "blob" || mode !== "100644" || !SHA.test(blob ?? "")) return { exists: true };
  const content = git(["--no-replace-objects", "cat-file", "blob", blob]);
  return content === undefined ? undefined : { content, exists: true };
}

function isAncestor(git: RecordGit, ancestor: string, of: string): boolean {
  return git(["--no-replace-objects", "merge-base", "--is-ancestor", ancestor, of]) !== undefined;
}

interface TreeEntry {
  mode: string;
  type: string;
  sha: string;
  name: string;
}

function readTree(git: RecordGit, tree: string): TreeEntry[] | undefined {
  const listed = git(["--no-replace-objects", "ls-tree", "-z", tree]);
  if (listed === undefined) return undefined;
  return listed
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf("\t");
      const [mode, type, sha] = line.slice(0, tab).split(" ");
      return { mode, type, sha, name: line.slice(tab + 1) };
    });
}

/** `tree` with `path` set to `blob`, built with `git mktree` from stored objects. Undefined when a folder on the way is not one. */
export function replaceInTree(git: RecordGit, tree: string | undefined, path: string, blob: string): string | undefined {
  const [first, ...rest] = path.split("/");
  const entries = tree ? readTree(git, tree) : [];
  if (!entries || !first) return undefined;
  const existing = entries.find((entry) => entry.name === first);
  let replacement: TreeEntry;
  if (!rest.length) {
    if (existing && existing.type !== "blob") return undefined;
    replacement = { mode: "100644", type: "blob", sha: blob, name: first };
  } else {
    if (existing && existing.type !== "tree") return undefined;
    const subtree = replaceInTree(git, existing?.sha, rest.join("/"), blob);
    if (!subtree) return undefined;
    replacement = { mode: "040000", type: "tree", sha: subtree, name: first };
  }
  const next = [...entries.filter((entry) => entry.name !== first), replacement];
  const made = git(["mktree", "-z"], next.map((entry) => `${entry.mode} ${entry.type} ${entry.sha}\t${entry.name}\0`).join(""))?.trim();
  return made && SHA.test(made) ? made : undefined;
}

/** A commit on top of `parent` that writes these files whole, from stored objects only. */
export function commitFiles(git: RecordGit, parent: string, files: readonly GeneratedFile[], message: string): string | undefined {
  let tree = git(["--no-replace-objects", "rev-parse", "--verify", `${parent}^{tree}`])?.trim();
  for (const file of files) {
    const blob = git(["hash-object", "-w", "--no-filters", "--stdin"], file.content)?.trim();
    if (!tree || !blob || !SHA.test(blob)) return undefined;
    tree = replaceInTree(git, tree, file.path, blob);
  }
  if (!tree) return undefined;
  const commit = git(["commit-tree", "--no-gpg-sign", tree, "-p", parent, "-m", message])?.trim();
  return commit && SHA.test(commit) ? commit : undefined;
}

const subjectOf = (git: RecordGit, commit: string) => redactText(git(["--no-replace-objects", "log", "-1", "--format=%s", commit])?.trim() ?? "").slice(0, MAX_SUBJECT);

/** The session whose merge a commit is, by the app's records or by the branch the commit merged. */
function sessionOfMerge(git: RecordGit, projectId: string, commit: string, second: string | undefined): { session: Session; byBranch: boolean } | undefined {
  const sessions = listSessionsForProject(projectId);
  // The app's own record of the session names this merge (also one it made earlier and recorded as such).
  const recorded = sessions.find((session) => session.integrationState?.mergedCommit === commit || session.integrationState?.earlierMerges?.includes(commit));
  if (recorded) return { session: recorded, byBranch: false };
  if (!second) return undefined;
  const branches = git(["for-each-ref", "--format=%(refname)", "--points-at", second, "refs/heads/rf/"])?.split("\n").map((line) => line.trim()) ?? [];
  const found = sessions.filter((session) => branches.includes(`refs/heads/${session.branchName ?? `rf/session-${session.id}`}`));
  // An agent can point its own branch at any commit: with more than one candidate none is named.
  return found.length === 1 ? { session: found[0], byBranch: true } : undefined;
}

/** Said of a hand merge whose session was found only by a branch, which an agent can move. */
const BY_BRANCH = "only by its branch pointing at the merged commit; an agent can move its branch, so this does not prove whose work it is";

/**
 * Entries for what reached rf/integration since the app's last entry other than through its own merges: a merge by hand,
 * a direct commit, a merge made while an older version of the app ran, or history that no longer holds the last entry.
 */
function outsideEntries(git: RecordGit, projectId: string, before: string, baseline: string | undefined, at: Date, previous: () => string | undefined, add: (entry: PreparedRecords["entries"][number]) => void): void {
  if (!baseline || baseline === before) return;
  const make = (about: string, sessionId: string | undefined, fields: Field[], mergeCommit?: string) => {
    const id = entryId(at, about, Math.random().toString(36).slice(2));
    add({ id, projectId, ...(sessionId ? { sessionId } : {}), rendered: renderEntry(buildEntry(id, at, fields, previous())), ...(mergeCommit ? { mergeCommit } : {}) });
  };
  if (!isAncestor(git, baseline, before)) {
    make("history", undefined, [
      { label: "What", value: { plain: "rf/integration no longer holds the commit the app's last entry left it at: the app cannot tell what happened in between" } },
      { label: "Last entry left it at", value: { plain: baseline } },
      { label: "rf/integration is now at", value: { plain: before } }
    ]);
    return;
  }
  const listed = git(["--no-replace-objects", "rev-list", "--first-parent", "--reverse", "--parents", `${baseline}..${before}`]);
  if (listed === undefined) {
    make("outside", undefined, [{ label: "What", value: { plain: "commits reached rf/integration outside the app's merges, and git could not list them" } }, { label: "Between", value: { plain: `${baseline} and ${before}` } }]);
    return;
  }
  const commits = listed.split("\n").filter(Boolean).map((line) => line.trim().split(" "));
  const direct: string[] = [];
  for (const [commit, , second] of commits.slice(0, MAX_OUTSIDE_COMMITS)) {
    if (!SHA.test(commit ?? "")) continue;
    const found = second ? sessionOfMerge(git, projectId, commit, second) : undefined;
    if (found) {
      const { session } = found;
      // Named by the session's own record: an earlier version of the app made it (one that wrote no entries, before a
      // switch back and forward again), unless the record says the work was found in rf/integration already
      // (`acceptedCommit`, `mergeMadeByApp` false) or a person said it was merged by hand. Found only by a branch, an
      // agent can have made it. Both of those are steps the app did not make.
      const state = session.integrationState;
      const byHand = state?.mergedCommit === commit && (state.acceptedCommit !== undefined || state.mergeMadeByApp === false || state.mergedByHand?.commit === commit);
      const earlier = !found.byBranch && (Boolean(state?.earlierMerges?.includes(commit)) || !byHand);
      const fields = sessionFields(session, { kind: earlier ? "earlier" : "outside", mergeCommit: commit, branchTip: second }, []);
      make(session.id, session.id, found.byBranch ? [...fields, { label: "Session found", value: { plain: BY_BRANCH } }] : fields, commit);
    } else direct.push(`${commit} ${second ? "(a merge)" : "(a commit)"}: ${subjectOf(git, commit)}`);
  }
  if (direct.length || commits.length > MAX_OUTSIDE_COMMITS) {
    make("outside", undefined, [
      { label: "What", value: { plain: "commits that reached rf/integration outside the app's merges as its data records them, and that no session's record names" } },
      { label: "Commits", value: { list: direct.map((line) => ({ value: { text: line } })) } },
      ...(commits.length > MAX_OUTSIDE_COMMITS ? [{ label: "Not listed", value: { plain: `${commits.length - MAX_OUTSIDE_COMMITS} more commits` } }] : [])
    ]);
  }
}

const lines = (text: string) => text.split("\n").filter((line) => line !== "").join("\n");

/**
 * One thing wrong in the log, with a key that stays the same while it lasts (the part and line, or the entry id), so that
 * it is reported once and not at every merge (`reportProblems`).
 */
export interface LogProblem {
  kind: "form" | "doubled" | "lost" | "unknown";
  key: string;
  /** The entry id, or for `form` where in the log and what. */
  what: string;
}

/**
 * Compares the log's parts at `before` with the entries the database says it holds. An entry no part holds, or holds
 * changed, is written again; one the app wrote and confirmed is also named for a person, as are entries the database has
 * no record of and lines that are none of its forms. Nothing is removed.
 */
function checkFile(parts: readonly LogPartFile[], held: readonly AppLogEntryRecord[]): { present: string[]; restore: AppLogEntryRecord[]; problems: LogProblem[] } {
  const inFile = new Map<string, string>();
  const counts = new Map<string, number>();
  const all: Array<{ id: string }> = [];
  const formProblems: LogProblem[] = [];
  for (const part of parts) {
    const parsed = parseLog(part.content);
    formProblems.push(...parsed.problems.slice(0, 5).map((problem) => ({ kind: "form" as const, key: `form:${part.number}:${problem}`, what: `part ${part.number}, ${problem}` })));
    for (const entry of parsed.entries) {
      // An id twice would let a changed copy hide behind an exact one (the map keeps the last, in part order): it is named.
      inFile.set(entry.id, lines(entry.text));
      counts.set(entry.id, (counts.get(entry.id) ?? 0) + 1);
      all.push(entry);
    }
  }
  const doubled = [...counts].filter(([, count]) => count > 1).map(([entryId]) => entryId);
  const known = new Set(listedIds(held));
  const restore = held.filter((entry) => inFile.get(entry.id) !== lines(entry.rendered));
  const lost = restore.filter((entry) => entry.status === "written");
  const unknown = [...new Set(all.filter((entry) => !known.has(entry.id)).map((entry) => entry.id))];
  return {
    present: held.filter((entry) => !restore.includes(entry)).map((entry) => entry.id),
    restore,
    problems: [
      ...formProblems.slice(0, 5),
      ...doubled.map((entryId) => ({ kind: "doubled" as const, key: `doubled:${entryId}`, what: entryId })),
      ...lost.map((entry) => ({ kind: "lost" as const, key: `lost:${entry.id}`, what: entry.id })),
      ...unknown.map((entryId) => ({ kind: "unknown" as const, key: `unknown:${entryId}`, what: entryId }))
    ]
  };
}

const listedIds = (entries: readonly AppLogEntryRecord[]) => entries.map((entry) => entry.id);

export interface RecordInput {
  projectId: string;
  git: RecordGit;
  before: string;
  mergeCommit: string;
  session: Session;
  facts: MergeFacts;
  /** Files generated from the merge's tree (indexes, the plan's status), written in the same commit. */
  generated?: GeneratedFile[];
  now?: Date;
}

/**
 * Prepares the entries of one merge and, where the project keeps the log file, the record commit that holds them. It does
 * not move any branch and saves nothing: the caller saves the entries as pending first, moves rf/integration with a
 * compare-and-swap, then marks them. It throws nothing that git or the records cause; such a failure is in `failure`.
 */
export function prepareRecords(input: RecordInput): PreparedRecords {
  const { projectId, git, before, mergeCommit, session } = input;
  const at = input.now ?? new Date();
  const result: PreparedRecords = { entries: [], rewritten: [], landed: [], notLanded: [], noteIds: [], relinked: [], problems: [] };
  const all = listAppLogEntries(projectId);
  // A pending entry whose record commit rf/integration does not hold never landed: the branch did not move to it.
  const pending = all.filter((entry) => entry.status === "pending");
  // Decided from where the branch was to move (`head`: the record commit, or the merge when there was none), so an entry
  // without a record commit (no log file, or a commit that could not be made) is decided too.
  result.notLanded = pending.filter((entry) => {
    const moved = entry.head ?? entry.recordCommit;
    return moved !== undefined && !isAncestor(git, moved, before);
  }).map((entry) => entry.id);
  const landedOrKept = all.filter((entry) => entry.status !== "not_landed" && !result.notLanded.includes(entry.id));
  const last = landedOrKept.at(-1);
  let previous = last?.id;
  const add = (entry: PreparedRecords["entries"][number]) => {
    result.entries.push(entry);
    previous = entry.id;
  };
  outsideEntries(git, projectId, before, last?.head, at, () => previous, add);

  // Notes for other sessions, in their own entries; this session's go in its entry.
  // Notes of an entry that never landed wait again (startRecords releases them too).
  // A note a landed entry already wrote never waits again, even when a merge that ran beside it (another process) took or
  // cleared its mark: it is linked back to that entry.
  const written = new Map<string, string>();
  for (const entry of landedOrKept) for (const noteId of entry.noteIds ?? []) written.set(noteId, entry.id);
  const notes = listAppLogNotes(projectId);
  for (const note of notes) {
    const by = written.get(note.id);
    if (by && note.entryId !== by) result.relinked.push({ noteId: note.id, entryId: by });
  }
  const waiting = notes.filter((note) => !written.has(note.id) && (!note.entryId || result.notLanded.includes(note.entryId)));
  const mine = waiting.filter((note) => note.sessionId === session.id);
  const others = new Map<string, AppLogNoteRecord[]>();
  for (const note of waiting.filter((entry) => entry.sessionId !== session.id)) others.set(note.sessionId ?? "", [...(others.get(note.sessionId ?? "") ?? []), note]);
  for (const [sessionId, notes] of others) {
    const id = entryId(at, sessionId || "note", Math.random().toString(36).slice(2));
    const known = sessionId ? getSessionById(sessionId) : undefined;
    add({
      id,
      projectId,
      ...(sessionId ? { sessionId } : {}),
      rendered: renderEntry(
        buildEntry(
          id,
          at,
          [
            { label: "What", value: { plain: "a note from the app's records, not about a merge" } },
            ...(sessionId ? [{ label: "Session", value: known && isPlain(sessionId) ? { plain: sessionId } : { text: sessionId } }] : []),
            { label: "Notes from the app", value: { list: notes.map((note) => ({ value: { text: note.text } })) } }
          ],
          previous
        )
      )
    });
    result.noteIds.push(...notes.map((note) => note.id));
  }
  const id = entryId(at, session.id, Math.random().toString(36).slice(2));
  const instructions = (input.facts.changed ?? []).map((line) => line.replace(/^\S+\s+/, "")).filter((path) => BUILDER_INSTRUCTIONS.test(path));
  const ownNotes = [
    ...mine.map((note) => note.text),
    ...(instructions.length
      ? [`This merge changes builder instructions (${instructions.length} file${instructions.length === 1 ? "" : "s"}, listed above). A rule there is prompt text only and changes no code, access or gate; it takes effect for planners and builders only once the instruction gate accepts it, and a person answers that gate where its rules say so.`]
      : [])
  ];
  add({ id, projectId, sessionId: session.id, rendered: renderEntry(buildEntry(id, at, sessionFields(session, input.facts, ownNotes), previous)), mergeCommit });
  result.noteIds.push(...mine.map((note) => note.id));
  result.entries[result.entries.length - 1].noteIds = [...result.noteIds];

  // The indexes the project keeps, from the merge's tree; written only where they change.
  const generated = [...(input.generated ?? []), ...generatedIndexes(git, before, mergeCommit), ...generatedPlan(git, mergeCommit, projectId)].filter((entry) => blobAt(git, mergeCommit, entry.path)?.content !== entry.content);
  const message = `Record ${isPlain(session.id) ? session.id : "a session"} in the app's records\n\nWritten by the app from its records (decision 0060).`;
  const commitOnly = (files: GeneratedFile[]) => {
    if (!files.length) return result;
    const commit = commitFiles(git, mergeCommit, files, message);
    if (!commit) result.failure = "git could not make the record commit";
    else result.commit = commit;
    return result;
  };

  // The log, where the project keeps one at `before`: its parts, the last of which gets the new entries.
  const parts = logParts(git, before);
  // Without the log the indexes and the plan's status are still written; the entries wait in the database.
  const withoutLog = (why: string) => {
    commitOnly(generated);
    result.failure = result.failure ? `${why}, and ${result.failure}` : why;
    return result;
  };
  if (parts === undefined) return withoutLog(`git could not read ${APP_LOG}`);
  if (typeof parts === "string") return withoutLog(parts);
  if (!parts.length) {
    // A project that kept the security change log, which agents wrote, gets the app's log in its place.
    const older = blobAt(git, before, FROZEN_CHANGE_LOG);
    if (older === undefined) return withoutLog(`git could not read ${FROZEN_CHANGE_LOG}`);
    if (!older.exists) return commitOnly(generated);
    parts.push({ number: 1, path: APP_LOG, content: LOG_PRELUDE });
  }
  const held = landedOrKept.filter((entry) => entry.status === "written" || entry.status === "pending");
  const checked = checkFile(parts, held);
  result.problems.push(...checked.problems);
  result.rewritten = checked.restore.map((entry) => entry.id);
  result.landed = checked.present.filter((entryId) => pending.some((entry) => entry.id === entryId));
  // A part that passed LOG_PART_BYTES is closed: new entries, and entries an earlier part lost, start the next one.
  const newest = parts[parts.length - 1]!;
  const target = Buffer.byteLength(newest.content) < LOG_PART_BYTES ? newest : { number: newest.number + 1, path: logPart(newest.number + 1), content: partPrelude(newest.number + 1) };
  const content = `${target.content.replace(/\n*$/, "\n\n")}${checked.restore.map((entry) => entry.rendered).join("")}${result.entries.map((entry) => entry.rendered).join("")}`;
  commitOnly([{ path: target.path, content }, ...generated]);
  if (result.commit) {
    result.logWritten = true;
    for (const entry of result.entries) entry.recordCommit = result.commit;
  }
  return result;
}

/** One part of the app's change log as it is at a commit. */
interface LogPartFile {
  number: number;
  path: string;
  content: string;
}

/**
 * The parts of the app's change log at `commit`, by number (`logPartNumber`), read as stored objects; undefined when git
 * could not say, the reason when one is not an ordinary file.
 */
function logParts(git: RecordGit, commit: string): LogPartFile[] | string | undefined {
  const listed = git(["--no-replace-objects", "ls-tree", "-z", commit, "--", `${RECORDS_DIR}/`]);
  if (listed === undefined) return undefined;
  const parts: LogPartFile[] = [];
  for (const line of listed.split("\0").filter(Boolean)) {
    const tab = line.indexOf("\t");
    const path = line.slice(tab + 1);
    const number = path.startsWith(`${RECORDS_DIR}/`) ? logPartNumber(path.slice(RECORDS_DIR.length + 1)) : undefined;
    if (number === undefined) continue;
    const [mode, type, blob] = line.slice(0, tab).split(" ");
    if (type !== "blob" || mode !== "100644" || !SHA.test(blob ?? "")) return `${path} is not an ordinary file`;
    const content = git(["--no-replace-objects", "cat-file", "blob", blob!]);
    if (content === undefined) return undefined;
    parts.push({ number, path, content });
  }
  return parts.sort((one, other) => one.number - other.number);
}

/** The start of part `n` of the log, which the app creates when part `n - 1` passed LOG_PART_BYTES. */
export function partPrelude(n: number): string {
  return filePrelude(`Change log, part ${n}`, [
    `Written by the app only (decision 0060), after ${logPart(n - 1)}: one entry for each merge into rf/integration, made from the app's records, and one for anything that reached rf/integration outside its merges.`,
    `A part that passed ${LOG_PART_BYTES / 1024} KB is closed: the app adds nothing to it and never writes it again, and an entry it lost or holds changed is written again in the newest part. Every value a person, an owner or an agent wrote is quoted as a JSON string. The app refuses any merge that changes a part.`
  ]);
}

/** The plan with its status part written from the task records, where the merged plan has the app's markers. */
function generatedPlan(git: RecordGit, mergeCommit: string, projectId: string): GeneratedFile[] {
  const plan = blobAt(git, mergeCommit, PLAN_FILE)?.content;
  const content = plan === undefined ? undefined : withStatus(plan, renderStatus(projectTasks(projectId)));
  return content === undefined ? [] : [{ path: PLAN_FILE, content }];
}

export interface StartedRecords {
  /** Where rf/integration is to move: the record commit, or the merge when there is none. */
  target: string;
  /** Saves how it ended: `moved` when rf/integration now holds `target`. */
  settle(moved: boolean): void;
}

/**
 * Prepares the records of a merge and saves its entries as pending before rf/integration moves, so that a stop at any
 * point leaves them in the database: the next merge then writes an entry that did not land as not landed, and one that
 * landed as written.
 */
export function startRecords(input: RecordInput): StartedRecords {
  const prepared = prepareRecords(input);
  const target = prepared.commit ?? input.mergeCommit;
  const keepsFile = Boolean(prepared.logWritten) || Boolean(prepared.failure);
  const byId = new Map(listAppLogEntries(input.projectId).map((entry) => [entry.id, entry]));
  for (const id of prepared.notLanded) {
    const entry = byId.get(id);
    if (entry) saveAppLogEntry({ ...entry, status: "not_landed" });
  }
  // Their notes go to the next entry instead (this merge's, if they are this session's).
  releaseAppLogNotes(input.projectId, prepared.notLanded);
  for (const { noteId, entryId: by } of prepared.relinked) markAppLogNotes([noteId], by);
  for (const id of prepared.landed) {
    const entry = byId.get(id);
    if (entry) saveAppLogEntry({ ...entry, status: "written" });
  }
  // `appCommit`: the commit this app built, stored as such now; `head` can be `before`, a tip the project's agents can move.
  for (const entry of prepared.entries) saveAppLogEntry({ ...entry, status: "pending", head: target, ...(prepared.commit ? { appCommit: prepared.commit } : {}), ...(prepared.logWritten ? { recordCommit: prepared.commit } : {}) });
  const ownEntry = prepared.entries.at(-1)?.id;
  markAppLogNotes(prepared.noteIds, ownEntry);
  const link = `/projects/${input.projectId}/sessions/${input.session.id}`;
  return {
    target,
    settle(moved) {
      const now = new Map(listAppLogEntries(input.projectId).map((entry) => [entry.id, entry]));
      if (!moved) {
        for (const entry of prepared.entries) {
          const saved = now.get(entry.id);
          if (saved) saveAppLogEntry({ ...saved, status: "not_landed" });
        }
        markAppLogNotes(prepared.noteIds, undefined, ownEntry);
        return;
      }
      const done = prepared.logWritten ? "written" : keepsFile ? "pending" : "database_only";
      for (const id of [...prepared.entries.map((entry) => entry.id), ...(prepared.logWritten ? prepared.rewritten : [])]) {
        const saved = now.get(id);
        if (saved) saveAppLogEntry({ ...saved, status: saved.status === "written" ? "written" : done, ...(prepared.logWritten ? { recordCommit: prepared.commit } : {}) });
      }
      if (prepared.failure) {
        // The reason, which can name files and git, goes to the server log; the notice says it in plain words.
        logger.warn("the change log entry of a merge was not written", { projectId: input.projectId, sessionId: input.session.id, why: prepared.failure });
        createAttentionItem({
          projectId: input.projectId,
          severity: "warning",
          title: "The app could not write its change log",
          detail: `The app combined a session's work, but could not add its entry to the project's change log. Nothing is lost: the entry is kept in the app and is written with a later merge, and the work goes on as usual.`,
          recommendation: "Nothing to do now. If this notice keeps coming back, tell the person who looks after the server: something in the project's copy of the code stops the app from writing the log.",
          link,
          key: "records/log-not-written"
        });
      }
      reportProblems(input.projectId, prepared.problems, link, Boolean(prepared.logWritten));
    }
  };
}

/** What a merge changed, as "status path" lines from the stored trees; undefined when git could not say. */
export function changedFiles(git: RecordGit, before: string, merged: string): string[] | undefined {
  const listed = git(["--no-replace-objects", "diff-tree", "-r", "-z", "--no-renames", "--name-status", "--ignore-submodules=none", before, merged]);
  if (listed === undefined) return undefined;
  const fields = listed.split("\0").filter((field, index, all) => field !== "" || index < all.length - 1);
  const lines: string[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) lines.push(`${fields[index]} ${fields[index + 1]}`);
  return lines;
}

/** A fact for the next entry about a session, in the app's own sentences. */
export function noteForLog(projectId: string, sessionId: string | undefined, text: string): void {
  addAppLogNote({ projectId, sessionId, text });
}

/** The keys of the log problems already reported, per project: each is reported once while it lasts. */
export const reportedProblemsKey = (projectId: string) => `records_reported_problems:${projectId}`;
const MAX_REPORTED_PROBLEMS = 5000;
const named = (ids: readonly string[]) => {
  const shown = ids.slice(0, 5).map((entryId) => (isPlain(entryId) ? entryId : "(an unreadable id)")).join(", ");
  return ids.length > 5 ? `${shown} and ${ids.length - 5} more` : shown;
};
const entryCount = (count: number) => `${count} entr${count === 1 ? "y" : "ies"}`;

/**
 * Tells a person, once, about each problem in the log that was not there at the last merge, in words that hold however it
 * came about: a change outside the app's merges, or the app's data put back to an earlier copy (which forgets entries the
 * log still holds). A problem that went away and comes back is told again. The stored keys are the current problems.
 */
function reportProblems(projectId: string, problems: readonly LogProblem[], link: string, logWritten: boolean): void {
  let reported: string[] = [];
  try {
    const stored = JSON.parse(readMetadataValue(reportedProblemsKey(projectId)) ?? "[]") as unknown;
    if (Array.isArray(stored)) reported = stored.filter((key): key is string => typeof key === "string");
  } catch {
    reported = [];
  }
  const fresh = problems.filter((problem) => !reported.includes(problem.key));
  const keys = problems.map((problem) => problem.key).slice(0, MAX_REPORTED_PROBLEMS);
  // Marked as told only after the notice: a notice that failed is tried again at the next merge.
  const remember = () => {
    if (keys.length !== reported.length || keys.some((key, index) => key !== reported[index])) writeMetadataValue(reportedProblemsKey(projectId), JSON.stringify(keys));
  };
  if (!fresh.length) return remember();
  const of = (kind: LogProblem["kind"]) => fresh.filter((problem) => problem.kind === kind).map((problem) => problem.what);
  const unknown = of("unknown");
  const doubled = of("doubled");
  const lost = of("lost");
  const form = of("form");
  const said = [
    ...(unknown.length
      ? [`It holds ${entryCount(unknown.length)} that the app's own data does not have (${named(unknown)}). That happens when the app's data was put back to an earlier copy, which forgets what the app recorded after it, or when someone changed the log outside the app. The entries stay in the log, and the app adds nothing in their place.`]
      : []),
    ...(doubled.length ? [`It holds ${entryCount(doubled.length)} more than once (${named(doubled)}). The app reads the last copy of each and removes none.`] : []),
    ...(lost.length
      ? [`${entryCount(lost.length)} the app wrote ${lost.length === 1 ? "is" : "are"} missing or changed (${named(lost)}). ${logWritten ? `The app wrote ${lost.length === 1 ? "it" : "them"} again at the end of the log, from its own data.` : `The app writes ${lost.length === 1 ? "it" : "them"} again at the end of the log with a later merge, from its own data.`}`]
      : []),
    ...(form.length ? [`Some lines are not in the form the app writes (${form.slice(0, 5).join("; ")}). The app leaves them as they are.`] : [])
  ];
  createAttentionItem({
    projectId,
    severity: "warning",
    title: "The project's change log does not match the app's records",
    detail: `${said.join(" ")} Each of these is told once; the log is checked again at every merge.`,
    recommendation: "If the app's data was put back to an earlier copy, nothing needs doing. Otherwise tell the person who looks after the server, so that they find out who changed the log.",
    link,
    key: "records/log-differs"
  });
  remember();
}
