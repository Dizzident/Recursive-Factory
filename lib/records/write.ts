/**
 * Writes the app's records into rf/integration (decision 0060). After a merge has passed its review and checks, the app
 * builds one more commit on top of it, from stored git objects only (never a working folder, which the checks' scripts
 * could have changed): its change-log entry, entries for anything that reached rf/integration outside its merges, the
 * notes that wait, and the generated files. rf/integration then moves once, to that commit, so a merge never lands
 * without its entry. Every entry is also kept in the database, which agents cannot reach: a project without the log file
 * keeps its entries there only, and an entry that could not be committed is written with the next one.
 */

import { addAppLogNote, createAttentionItem, getSessionById, listAppLogEntries, listAppLogNotes, listSessionsForProject, markAppLogNotes, releaseAppLogNotes, saveAppLogEntry } from "@/lib/mock-db";
import type { AppLogEntryRecord, AppLogNoteRecord } from "@/lib/mock-db";
import { APP_LOG, FROZEN_CHANGE_LOG, PLAN_FILE } from "@/lib/records/app-written";
import { buildEntry, entryId, sessionFields } from "@/lib/records/entry";
import { generatedIndexes } from "@/lib/records/indexes";
import { projectTasks, renderStatus, withStatus } from "@/lib/records/plan-status";
import type { MergeFacts } from "@/lib/records/entry";
import { filePrelude, isPlain, parseLog, renderEntry } from "@/lib/records/format";
import type { Field } from "@/lib/records/format";
import { redactText } from "@/lib/playbooks/text";
import type { Session } from "@/lib/types";

/** git as the record writer uses it: stdout, or undefined when git failed. */
export type RecordGit = (args: string[], input?: string) => string | undefined;

const SHA = /^[0-9a-f]{40,64}$/;
const BUILDER_INSTRUCTIONS = /^docs\/[^/]+\/builder-instructions\.md$/i;
const MAX_OUTSIDE_COMMITS = 50;
const MAX_SUBJECT = 300;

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
  problems: string[];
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
  const recorded = sessions.find((session) => session.integrationState?.mergedCommit === commit);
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
      const fields = sessionFields(session, { kind: "outside", mergeCommit: commit, branchTip: second }, []);
      make(session.id, session.id, found.byBranch ? [...fields, { label: "Session found", value: { plain: BY_BRANCH } }] : fields, commit);
    } else direct.push(`${commit} ${second ? "(a merge)" : "(a commit)"}: ${subjectOf(git, commit)}`);
  }
  if (direct.length || commits.length > MAX_OUTSIDE_COMMITS) {
    make("outside", undefined, [
      { label: "What", value: { plain: "commits that reached rf/integration outside the app's merges, and that no session's record names" } },
      { label: "Commits", value: { list: direct.map((line) => ({ value: { text: line } })) } },
      ...(commits.length > MAX_OUTSIDE_COMMITS ? [{ label: "Not listed", value: { plain: `${commits.length - MAX_OUTSIDE_COMMITS} more commits` } }] : [])
    ]);
  }
}

const lines = (text: string) => text.split("\n").filter((line) => line !== "").join("\n");

/**
 * Compares the log file at `before` with the entries the database says it holds. An entry it lacks or holds changed is
 * written again; one the app wrote and confirmed is also named for a person, as are entries the app did not write and lines
 * that are none of its forms. Nothing is removed.
 */
function checkFile(content: string, held: readonly AppLogEntryRecord[]): { present: string[]; restore: AppLogEntryRecord[]; problems: string[] } {
  const parsed = parseLog(content);
  const inFile = new Map(parsed.entries.map((entry) => [entry.id, lines(entry.text)]));
  // An id twice would let a changed copy hide behind an exact one (the map keeps the last).
  const counts = new Map<string, number>();
  for (const entry of parsed.entries) counts.set(entry.id, (counts.get(entry.id) ?? 0) + 1);
  const doubled = [...counts].filter(([, count]) => count > 1).map(([entryId]) => entryId);
  const known = new Set(listedIds(held));
  const restore = held.filter((entry) => inFile.get(entry.id) !== lines(entry.rendered));
  const lost = restore.filter((entry) => entry.status === "written");
  return {
    present: held.filter((entry) => !restore.includes(entry)).map((entry) => entry.id),
    restore,
    problems: [
      ...parsed.problems.slice(0, 5).map((problem) => `the log file has ${problem}`),
      ...(doubled.length ? [`the log file holds ${doubled.length} entr${doubled.length === 1 ? "y" : "ies"} more than once (${doubled.slice(0, 5).map((entryId) => (isPlain(entryId) ? entryId : "(an unreadable id)")).join(", ")})`] : []),
      ...(lost.length ? [`the log file lost or changed ${lost.length} entr${lost.length === 1 ? "y" : "ies"} the app wrote (${lost.slice(0, 5).map((entry) => entry.id).join(", ")}); the app writes them again`] : []),
      ...parsed.entries.filter((entry) => !known.has(entry.id)).slice(0, 5).map((entry) => `the log file holds an entry the app did not write: ${isPlain(entry.id) ? entry.id : "(an unreadable id)"}`)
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

  // The file, where the project keeps one at `before`.
  const file = blobAt(git, before, APP_LOG);
  if (file === undefined) {
    result.failure = `git could not read ${APP_LOG}`;
    return result;
  }
  if (!file.exists) {
    // A project that kept the security change log, which agents wrote, gets the app's log in its place.
    const older = blobAt(git, before, FROZEN_CHANGE_LOG);
    if (older === undefined) {
      result.failure = `git could not read ${FROZEN_CHANGE_LOG}`;
      return result;
    }
    if (!older.exists) return commitOnly(generated);
    file.content = LOG_PRELUDE;
  }
  if (file.content === undefined) {
    result.failure = `${APP_LOG} is not an ordinary file`;
    return result;
  }
  const held = landedOrKept.filter((entry) => entry.status === "written" || entry.status === "pending");
  const checked = checkFile(file.content, held);
  result.problems.push(...checked.problems);
  result.rewritten = checked.restore.map((entry) => entry.id);
  result.landed = checked.present.filter((entryId) => pending.some((entry) => entry.id === entryId));
  const content = `${file.content.replace(/\n*$/, "\n\n")}${checked.restore.map((entry) => entry.rendered).join("")}${result.entries.map((entry) => entry.rendered).join("")}`;
  commitOnly([{ path: APP_LOG, content }, ...generated]);
  if (result.commit) {
    result.logWritten = true;
    for (const entry of result.entries) entry.recordCommit = result.commit;
  }
  return result;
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
        createAttentionItem({
          projectId: input.projectId,
          severity: "warning",
          title: "The app could not write its change log",
          detail: `${prepared.failure}. The merge of ${isPlain(input.session.id) ? input.session.id : "a session"} landed without its entry; the entry is kept in the app's records and is written with the next merge.`,
          recommendation: `Look at ${APP_LOG} on rf/integration in the project's shared checkout.`,
          link,
          key: "records/log-not-written"
        });
      }
      if (prepared.problems.length) {
        createAttentionItem({
          projectId: input.projectId,
          severity: "warning",
          title: "The app's change log on rf/integration differs from its records",
          detail: `${prepared.problems.join("; ")}. Only the app writes this file, and it refuses any merge that changes it, so a change came from outside its merges. Nothing was removed; the records in the app are complete.`,
          recommendation: `Compare ${APP_LOG} with its history on rf/integration.`,
          link,
          key: "records/log-differs"
        });
      }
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
