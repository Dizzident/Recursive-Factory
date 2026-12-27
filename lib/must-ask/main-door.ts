/**
 * The door to `main` (B8, decision 0062). What on the owner's must-ask list a change does is read again for the whole
 * change from `main` to a commit of rf/integration: work combined into rf/integration that does such a thing waits
 * there, and neither it nor anything after it goes to `main` or is deployed until a person said yes to exactly that
 * effect. The owner is asked once a day, in one question that lists each group of merges that brought effects in. "Allow
 * all" lets all of it go; "Undo <n> only" reverts that group's merges, and later ones that changed the same files where git
 * cannot keep them, with one commit the app makes on rf/integration, and lets the rest go; "Undo all" reverts every group.
 *
 * Only a person's yes counts (`personAnswered`, answers.ts): not the operator's, a delegate's or an owner's. The owners may
 * settle only what decision 0057 lets them settle, a change to an approval rule that every owner, Security among them,
 * judged as only stricter or deciding the same. Anything that cannot be read or judged means no.
 */
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { resolve } from "node:path";

import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { latestQuestion } from "@/lib/autonomy/decision-keys";
import { requestDecision, withdrawDecision } from "@/lib/autonomy/decisions";
import { NOT_FINISHED_START } from "@/lib/session-status";
import { findMergeOverrides, readRemoteBranchTip, resolveGitMode, runGit } from "@/lib/git-runtime";
import type { GitRuntimeMode, RuntimeFailure, RuntimeResult } from "@/lib/git-runtime";
import { projectCheckoutPaths } from "@/lib/git-worktrees";
import { getProjectIntegrationState, INTEGRATION_BRANCH, isSavedMove } from "@/lib/integration-state";
import { getLogger, serializeError } from "@/lib/logging/logger";
import {
  autopilotActorUserId,
  createAttentionItem,
  getAttentionItem,
  getGithubAuthorization,
  getParentRepositoryByProjectId,
  getSessionById,
  getSystemSettings,
  inWriteTransaction,
  integrationKeptIntentsKey,
  listAllProjects,
  listAttentionItems,
  listAppLogEntries,
  listAutopilotAudit,
  listSessionsForProject,
  mainDoorDayKey,
  mainDoorRevertsKey,
  readMetadataValue,
  writeMetadataValue
} from "@/lib/mock-db";
import { redactText } from "@/lib/playbooks/text";
import { isWrittenByApp, PLAN_FILE, statusBlock } from "@/lib/records/app-written";
import { withStatus } from "@/lib/records/plan-status";
import type { AttentionItem, DecisionAction } from "@/lib/types";

import { mustAskEffects } from "./effects";
import type { MustAskEffect } from "./effects";
import { allowedFingerprints, answeredFingerprints, describeMustAsk, mustAskRule, ownSecrets } from "./gate";
import { MUST_ASK_ITEMS } from "./items";
import { MAX_READ_BYTES, readChangedFiles } from "./read";
import type { ReadGit } from "./read";

const logger = getLogger("must-ask.main-door");

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const GIT_TIMEOUT_MS = 60_000;
/** First-parent steps looked at between `main` and a commit; more cannot be judged, which means no. */
export const MAX_STEPS = 200;
/** The audit rule of a revert the app made. */
export const REVERTED_RULE = "must_ask_reverted";
/** How many audit entries are read for those records; an older revert is not found, which means no. */
const AUDIT_DEPTH = 5000;
/** The app's identity on the commit it makes, as for the files it holds back (lib/git-protected-paths.ts). */
const IDENTITY = ["-c", "user.name=Recursive Factory Bot", "-c", "user.email=recursive-factory-bot@local"];
/** As for every git command of the integration worker (lib/integration.ts): history is read from the commits themselves. */
const TRUE_HISTORY = ["core.useReplaceRefs=false", "core.commitGraph=false", "core.multiPackIndex=false", "log.showSignature=false", "diff.orderFile=/dev/null", "maintenance.auto=false", "gc.auto=0"].flatMap((setting) => ["-c", setting]);
const MAX_REVERT_TRIES = 3;

export type MainDoorAction = Extract<DecisionAction, { type: "record_only"; topic: "main_door" }>;

/** What the door says about one commit. */
export interface MainDoorVerdict {
  /** Whether `main` may be moved to `commit` and that be deployed, as far as these checks go. */
  allowed: boolean;
  /** Why not, one plain sentence each. Empty when allowed. */
  reasons: string[];
  /** What the change from `main` to the commit does on the must-ask list with no yes yet. */
  open: MustAskEffect[];
  commit: string;
  /** The `main` it was compared with, when it could be read. */
  main?: string;
}

interface Git {
  /** Exact output, or undefined when git failed. */
  text(args: string[], input?: string): string | undefined;
  read: ReadGit;
}

function gitFor(projectId: string, mode?: GitRuntimeMode): Git {
  const cwd = projectCheckoutPaths(getSystemSettings().sourceCodeRoot, projectId).sharedRepoPath;
  const text = (args: string[], input?: string) => {
    const result = runGit({ projectId, cwd, args: [...TRUE_HISTORY, "--no-replace-objects", ...args], mode, timeoutMs: GIT_TIMEOUT_MS, maxOutputBytes: MAX_READ_BYTES, ...(input === undefined ? {} : { input }) });
    return result.ok ? result.value.stdout : undefined;
  };
  return {
    text,
    read: async (args) => {
      const out = text(args);
      return { status: out === undefined ? 1 : 0, stdout: out ?? "" };
    }
  };
}

const objectId = (git: Git, rev: string) => {
  const id = git.text(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`])?.trim();
  return id && OBJECT_ID.test(id) ? id : undefined;
};

type MainReader = (projectId: string, mode?: GitRuntimeMode) => RuntimeResult<string> | RuntimeFailure;

/**
 * The commit GitHub's `main` is at now, read as the door reads it: through the app's own GitHub access and mirror
 * (lib/git-network.ts), never a ref the checkout had or a value another part of the app recorded.
 */
const readGitHubMain: MainReader = (projectId, mode) => {
  const parent = getParentRepositoryByProjectId(projectId);
  if (!parent || !/^[\w./-]+$/.test(parent.defaultBranch)) return { ok: false, error: "git_failure", errorDescription: "The project has no default branch the app can read." };
  const actor = autopilotActorUserId(projectId);
  const authorization = actor ? getGithubAuthorization(actor, parent.githubOrg) : undefined;
  if (!authorization) return { ok: false, error: "git_failure", errorDescription: "The app has no GitHub access for this project." };
  return readRemoteBranchTip({ projectId, cwd: projectCheckoutPaths(getSystemSettings().sourceCodeRoot, projectId).sharedRepoPath, githubOrg: parent.githubOrg, githubRepoName: parent.githubRepoName, branch: parent.defaultBranch, accessToken: authorization.accessToken, mode });
};

let mainReader: MainReader = readGitHubMain;

/** Tests have no GitHub: they say where main is. Undefined puts back the real read. */
export function setGitHubMainForTests(reader: MainReader | undefined): void {
  mainReader = reader ?? readGitHubMain;
}

/** GitHub's `main`, as a commit the shared checkout has; a reason when either cannot be read. */
function mainOf(projectId: string, git: Git, mode?: GitRuntimeMode): { main: string } | { reason: string } {
  const read = mainReader(projectId, mode);
  if (!read.ok) return { reason: redactText(read.errorDescription) };
  const main = objectId(git, read.value);
  return main === read.value ? { main } : { reason: `GitHub's main (${read.value.slice(0, 12)}) could not be found in the app's checkout.` };
}

/** GitHub's main, as a commit the shared checkout has (`mainOf`); undefined when either cannot be read. */
export function mainOnGitHub(projectId: string, mode?: GitRuntimeMode): string | undefined {
  const read = mainOf(projectId, gitFor(projectId, mode), mode);
  return "main" in read ? read.main : undefined;
}

/** Says, once while it lasts, that GitHub's main could not be read; the caller tries again at its next run. */
function noteUnreadMain(projectId: string, what: string, reason: string): void {
  const title = "The app could not read main on GitHub";
  logger.warn("main on GitHub could not be read", { projectId, what, reason });
  if (listAttentionItems({ projectIds: [projectId], status: "open" }).some((item) => item.title === title && item.detail.includes(what))) return;
  createAttentionItem({
    projectId,
    severity: "warning",
    title,
    detail: `${what} needs the commit main is at on GitHub, and it could not be read: ${reason} Nothing is taken as having no question; the app tries again at its next run.`,
    recommendation: "If this lasts, check the project's GitHub connection."
  });
}

/** The first-parent line from `commit` back to `main`, oldest first; undefined when `main` is not on it within MAX_STEPS. */
function firstParentSteps(git: Git, main: string, commit: string): string[] | undefined {
  const listed = git.text(["rev-list", "--first-parent", `--max-count=${MAX_STEPS + 1}`, `${main}..${commit}`]);
  if (listed === undefined) return undefined;
  const steps = listed.split("\n").filter(Boolean);
  if (steps.length > MAX_STEPS || !steps.every((step) => OBJECT_ID.test(step))) return undefined;
  const oldest = steps.at(-1);
  return !oldest || objectId(git, `${oldest}^1`) === main ? steps.reverse() : undefined;
}

/** The effects of the change between two commits that no person allowed and the owners did not settle; undefined when it could not be read. */
async function openEffects(projectId: string, git: Git, from: string, to: string): Promise<MustAskEffect[] | undefined> {
  try {
    const files = await readChangedFiles(git.read, from, to);
    if (!files) return undefined;
    const answered = answeredFingerprints(projectId);
    return mustAskEffects(files, ownSecrets()).filter(({ fingerprint }) => !answered.has(fingerprint));
  } catch (error) {
    logger.error("could not read the change at the door to main", { projectId, error: serializeError(error) });
    return undefined;
  }
}

/**
 * Why the checkout's history cannot be trusted, or undefined when it can: a graft or shallow list changes which parents
 * git reports, and an alternate object store can lend it objects the app never wrote. The app writes none of them.
 * In the mock mode git is not run at all.
 */
function historyRewrites(projectId: string, deps: { mode?: GitRuntimeMode; git?: Git }): string | undefined {
  if (deps.git || resolveGitMode(deps.mode) === "mock") return undefined;
  const cwd = projectCheckoutPaths(getSystemSettings().sourceCodeRoot, projectId).sharedRepoPath;
  const found = findMergeOverrides({ projectId, cwd, mode: deps.mode });
  if (!found.ok) return `The project's checkout could not be checked for rewritten history: ${found.reason}.`;
  if (found.found.some((path) => /(?:^|\/)(?:info\/grafts|shallow)$/.test(path))) return "The project's checkout has a graft or shallow list, which changes the history git reports.";
  const alternates = runGit({ projectId, cwd, args: ["rev-parse", "--git-path", "objects/info/alternates"], mode: deps.mode, timeoutMs: GIT_TIMEOUT_MS });
  if (!alternates.ok) return "The project's checkout could not be checked for borrowed objects.";
  try {
    const file = lstatSync(resolve(cwd, alternates.value.stdout.replace(/\n$/, "")));
    if (!file.isFile() || file.size > 0) return "The project's checkout borrows objects from another store, which the app did not write.";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "The project's checkout could not be checked for borrowed objects.";
  }
  return undefined;
}

/** What a yes to a change from `main` to `tip` that could not be read is for: exactly that range. */
export const unreadFingerprint = (main: string, tip: string) => createHash("sha256").update(JSON.stringify(["unread:main", main, tip])).digest("hex").slice(0, 32);

/**
 * A move of rf/integration the app saved and kept unrecorded after a stop (`integrationKeptIntentsKey`, written by
 * `resumeInterruptedMerge`, lib/integration.ts): a merge the app built, reviewed and checked and was about to put in
 * place, which the door counts as the app's as it counts a recorded merge.
 */
export interface KeptMove {
  sessionId: string;
  /** The merge the app made; absent when nothing was combined. */
  mergeCommit?: string;
  /** Where the move was to go: the app's records commit, or its merge. */
  target?: string;
  /**
   * A person's or the owner's explicit no to the session's work after the move was kept (kept out, sent back, or the
   * session stopped), written once and kept, also after a later yes.
   */
  no?: { at: string; why: string };
}

/** Why a kept move has a no (`markKeptNo`). */
export const KEPT_OUT = "a person kept its session out or sent it back";
export const STOPPED = "its session was stopped";

/** The undo commits the app made of each merge it took out of rf/integration (`applyRequestedReverts`), from its audit. */
export function undosOf(projectId: string): Map<string, string[]> {
  const undos = new Map<string, string[]>();
  for (const entry of listAutopilotAudit(projectId, AUDIT_DEPTH)) {
    if (entry.ruleId !== REVERTED_RULE || entry.kind !== "automatic" || typeof entry.refs?.undone !== "string" || typeof entry.refs.commit !== "string") continue;
    for (const merge of entry.refs.undone.split(",")) undos.set(merge, [...(undos.get(merge) ?? []), entry.refs.commit]);
  }
  return undos;
}

/** A path a merge changed against its first parent, with its entry before and after (null where there was none). */
interface PathChange {
  path: string;
  before: Entry | null;
  after: Entry | null;
}

const entryOf = (mode: string, id: string, name: string): Entry | null => (mode === "000000" ? null : { mode, type: mode === "160000" ? "commit" : mode === "040000" ? "tree" : "blob", id, name });

/** Every path `merge` changed against its first parent, read from object ids; undefined when it could not be read. */
function changesOf(git: Git, merge: string): PathChange[] | undefined {
  const listed = git.text(["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", "--ignore-submodules=none", `${merge}^1`, merge]);
  if (listed === undefined) return undefined;
  const fields = listed.split("\0");
  if (fields.at(-1) === "") fields.pop();
  const changes: PathChange[] = [];
  for (let index = 0; index < fields.length; index += 2) {
    const meta = /^:([0-7]{6}) ([0-7]{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) [A-Z]$/.exec(fields[index]!);
    const path = fields[index + 1];
    if (!meta || path === undefined) return undefined;
    changes.push({ path, before: entryOf(meta[1]!, meta[3]!, path), after: entryOf(meta[2]!, meta[4]!, path) });
  }
  return changes;
}

/** The entries of `paths` in `commit`'s tree, by exact path (absent ones left out); undefined when it could not be read. */
function entriesAt(git: Git, commit: string, paths: readonly string[]): Map<string, Entry> | undefined {
  if (!paths.length) return new Map();
  const listed = git.text(["--literal-pathspecs", "ls-tree", "-r", "-z", "--full-tree", commit, "--", ...paths]);
  if (listed === undefined) return undefined;
  return new Map(parseEntries(listed).map((entry) => [entry.name, entry]));
}

const sameEntry = (one: Entry | null | undefined, other: Entry | null | undefined) => (one?.mode ?? null) === (other?.mode ?? null) && (one?.id ?? null) === (other?.id ?? null);

/**
 * Whether `undo` puts back every path `merge` changed exactly as it was before the merge (mode and object id), read
 * from object ids: what the door and the integration worker take as an undo of a kept merge, never the record alone.
 */
function undoClears(git: Git, merge: string, undo: string): boolean {
  const changes = changesOf(git, merge);
  const now = changes && entriesAt(git, undo, changes.map(({ path }) => path));
  return Boolean(changes?.length && now && changes.every(({ path, before }) => sameEntry(now.get(path), before)));
}

/** Stands for the undo of a merge that changed nothing (`clearingUndos`): it clears the merge wherever the merge is. */
export const NOTHING_TO_UNDO = "nothing-to-undo";

/**
 * The undos the app recorded of each of `merges` (`undosOf`) that put back what the merge changed (`undoClears`), or
 * `NOTHING_TO_UNDO` for a merge that changed nothing. The door and the integration worker count only these.
 */
export function clearingUndos(projectId: string, merges: readonly string[], mode?: GitRuntimeMode, git: Git = gitFor(projectId, mode)): Map<string, string[]> {
  const recorded = undosOf(projectId);
  const clearing = new Map<string, string[]>();
  for (const merge of new Set(merges)) {
    if (!OBJECT_ID.test(merge)) continue;
    // A merge that changed nothing against its first parent has nothing to undo: a no on it clears by itself.
    if (changesOf(git, merge)?.length === 0) {
      clearing.set(merge, [NOTHING_TO_UNDO]);
      continue;
    }
    const undos = (recorded.get(merge) ?? []).filter((undo) => OBJECT_ID.test(undo) && undoClears(git, merge, undo));
    if (undos.length) clearing.set(merge, undos);
  }
  return clearing;
}

/** The no a kept move carries: the one written on it, or its session stopped and not yet written (`resumeInterruptedMerge` writes it). */
export function keptNo(move: KeptMove): KeptMove["no"] {
  if (move.no) return move.no;
  const session = getSessionById(move.sessionId);
  return session?.status === "failed" && session.endReason === "stopped" ? { at: "", why: STOPPED } : undefined;
}

/**
 * Whether the door counts a kept move as the app's on `steps` (the first-parent line it judges, oldest first). Two
 * questions. Who made it: the app, so it counts, with no end in time. Whether somebody said no to it since (`keptNo`):
 * then it counts only where an undo the app made of its merge, which `clearingUndos` found puts back what the merge
 * changed (`undos`; none when not given), stands after it on `steps`, and the door refuses it otherwise. A hold of its session that only waits for an answer (`awaiting_review` with a held merge) makes the door
 * wait while it lasts, and writes nothing.
 */
export function keptMoveCounts(projectId: string, move: KeptMove, steps: readonly string[], undos: ReadonlyMap<string, readonly string[]> = new Map()): boolean {
  if (typeof move.mergeCommit !== "string" || !OBJECT_ID.test(move.mergeCommit)) return false;
  if (keptNo(move)) {
    const at = steps.indexOf(move.mergeCommit);
    return at >= 0 && (undos.get(move.mergeCommit) ?? []).some((undo) => undo === NOTHING_TO_UNDO || steps.indexOf(undo) > at);
  }
  const state = getSessionById(move.sessionId)?.integrationState;
  return !(state?.status === "awaiting_review" && state.heldTree);
}

/** The kept moves as stored; a list that cannot be read gives none, and an entry that cannot be read (`isSavedMove`) is left out. */
function readKeptMoves(projectId: string): KeptMove[] {
  try {
    const list: unknown = JSON.parse(readMetadataValue(integrationKeptIntentsKey(projectId)) || "[]");
    return Array.isArray(list) ? list.filter((entry): entry is KeptMove => isSavedMove(entry)) : [];
  } catch {
    return [];
  }
}

/**
 * Writes a no on the kept moves of one session that have none, when a person or the owner keeps its work out or sends
 * it back. In one immediate transaction that reads the list again first, so another process writing it waits or this
 * one waits, and nothing is lost; a write that still fails throws, so the answer is not taken as saved. Changes nothing
 * when the list cannot be read.
 */
export function markKeptNo(projectId: string, sessionId: string, why: string): void {
  const key = integrationKeptIntentsKey(projectId);
  inWriteTransaction(() => {
    let list: unknown;
    try {
      list = JSON.parse(readMetadataValue(key) || "[]");
    } catch {
      return;
    }
    if (!Array.isArray(list)) return;
    const at = new Date().toISOString();
    const marked = (list as Array<KeptMove | null>).filter((entry) => typeof entry === "object" && entry !== null && entry.sessionId === sessionId && !entry.no);
    for (const entry of marked) entry!.no = { at, why };
    if (marked.length) writeMetadataValue(key, JSON.stringify(list));
  });
}

/**
 * Asks the app's undo (`applyRequestedReverts`, with all its checks) to take exactly one merge out of rf/integration and
 * nothing else (`only`), unless such a request is waiting already or one gave up after its tries on this same `tip` of
 * rf/integration (its `blocked` entry in the last `AUDIT_DEPTH` audit entries); on a tip that moved since it asks again. `id` names the request where an undo of an owner's no names the decision. True
 * when it asked.
 */
export function askUndo(projectId: string, id: string, merge: string, what: string, tip: string): boolean {
  const requests = readReverts(projectId);
  if (requests.some((request) => request.decisionId === id)) return false;
  if (listAutopilotAudit(projectId, AUDIT_DEPTH).some((entry) => entry.ruleId === REVERTED_RULE && entry.kind === "blocked" && entry.refs?.decisionId === id && entry.refs.tip === tip)) return false;
  writeMetadataValue(revertsKey(projectId), JSON.stringify([...requests, { decisionId: id, files: [], culprits: [merge], fingerprints: [], what: [what], tries: 0, only: true }]));
  return true;
}

/**
 * The moves of rf/integration the app kept unrecorded after a stop that count on `steps` (`keptMoveCounts`), each with
 * the merge it made (`mergeCommit`; never a commit it found had brought work in) and where the move was to go (`target`,
 * its records commit).
 */
function keptMoves(projectId: string, git: Git, steps: readonly string[]): Array<{ mergeCommit: string; target?: string }> {
  const moves = readKeptMoves(projectId);
  const undos = clearingUndos(projectId, moves.flatMap((move) => (keptNo(move) && typeof move.mergeCommit === "string" ? [move.mergeCommit] : [])), undefined, git);
  return moves.flatMap((move) => (keptMoveCounts(projectId, move, steps, undos) ? [{ mergeCommit: move.mergeCommit!, ...(typeof move.target === "string" ? { target: move.target } : {}) }] : []));
}

/**
 * Merge commits the app made into rf/integration, and the reverts it made there: each merged session's merge where the
 * app made it itself (`mergeMadeByApp`; never a commit it found had brought held work in, `broughtInBy`, nor one of a
 * record that does not say), and the ones it made for a session before it was queued or combined again
 * (`earlierMerges`), whatever its state now, and the merges of moves it kept (`keptMoves`).
 */
function madeByApp(projectId: string, git: Git, steps: readonly string[]): Set<string> {
  const made = new Set(
    listSessionsForProject(projectId).flatMap((session) => {
      const state = session.integrationState;
      return [...(state?.earlierMerges ?? []), ...(state?.status === "merged" && state.mergeMadeByApp === true && state.mergedCommit ? [state.mergedCommit] : [])];
    })
  );
  for (const entry of listAutopilotAudit(projectId, AUDIT_DEPTH)) if (entry.ruleId === REVERTED_RULE && entry.refs?.commit) made.add(entry.refs.commit);
  for (const { mergeCommit } of keptMoves(projectId, git, steps)) made.add(mergeCommit);
  return made;
}

/** The states of an entry whose commit landed or may have; "not_landed" and anything else is no. */
const LANDED: ReadonlySet<string> = new Set(["written", "pending", "database_only"]);
/** The only kind of file the app writes in its records commits (`commitFiles`, lib/records/write.ts). */
const ORDINARY_FILE = "100644";

/**
 * The commits on `steps` (the first-parent line from `main`, oldest first) that the app wrote for its own records
 * (decision 0060, lib/records/write.ts): saved as one it built itself on one of its entries that landed or may have
 * (`recordCommit`, the commit that holds the entry, or `appCommit`, stored when the app built it, which is the records
 * commit where the project keeps no log file; never `head`, which can be a tip the project's agents moved), or as the
 * target of a move it kept (`keptMoves`), with one
 * parent, and changing nothing but what the app writes there, as ordinary files (the records folder, the generated
 * indexes, and the plan's status part, the rest of the plan unchanged). The parent is a merge or revert the app made, a
 * records commit found so on this same line before it, or exactly `main`: held work that was in rf/integration already
 * gets its records commit on top of whatever rf/integration was at, which is often the records commit of the merge
 * before it, and after main moved there, main itself. Anything that cannot be read is not one.
 */
function recordCommits(projectId: string, git: Git, main: string, steps: readonly string[], made: ReadonlySet<string>): Set<string> {
  const saved = new Set(listAppLogEntries(projectId).flatMap((entry) => (LANDED.has(entry.status) ? [entry.recordCommit, entry.appCommit].filter((commit): commit is string => typeof commit === "string") : [])));
  // The records commit of a move the app kept after a stop, whose entry the session's next try may have replaced.
  for (const { target } of keptMoves(projectId, git, steps)) if (target) saved.add(target);
  const found = new Set<string>();
  for (const step of steps) {
    if (made.has(step) || !saved.has(step)) continue;
    if (onlyRecords(git, step, (parent) => made.has(parent) || found.has(parent) || parent === main)) found.add(step);
  }
  return found;
}

function onlyRecords(git: Git, step: string, parentAccepted: (parent: string) => boolean): boolean {
  const parents = git.text(["rev-list", "--parents", "--max-count=1", step])?.trim().split(" ");
  if (!parents || parents.length !== 2 || parents[0] !== step || !parentAccepted(parents[1]!)) return false;
  // Plumbing, with submodules never left out, as `appWrittenChanges` and `readChangedFiles` read changes: neither the
  // repository's settings nor a `.gitmodules` file can hide a path.
  const listed = git.text(["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", "--ignore-submodules=none", `${step}^1`, step]);
  if (listed === undefined) return false;
  const fields = listed.split("\0");
  if (fields.at(-1) === "") fields.pop();
  for (let index = 0; index < fields.length; index += 2) {
    const meta = /^:[0-7]{6} ([0-7]{6}) [0-9a-f]+ [0-9a-f]+ [A-Z]$/.exec(fields[index]!);
    const path = fields[index + 1];
    // An ordinary file afterwards: no removal (mode 000000), link, executable or submodule.
    if (!meta || meta[1] !== ORDINARY_FILE || path === undefined) return false;
    if (!isWrittenByApp(path) && !(path === PLAN_FILE && samePlanBesideStatus(git, step))) return false;
  }
  return true;
}

/** Whether the plan at `step` differs from its parent's in the app's status part only. */
function samePlanBesideStatus(git: Git, step: string): boolean {
  const [before, after] = [git.text(["show", `${step}^1:${PLAN_FILE}`]), git.text(["show", `${step}:${PLAN_FILE}`])];
  if (before === undefined || after === undefined) return false;
  const old = statusBlock(before);
  if (old === null || old === "malformed") return false;
  return withStatus(after, old) === before;
}

/**
 * Whether `main` may be moved to `commit`, for the updates builder (B11), and why not. `main` is the commit main is at on
 * GitHub, as the caller read it from GitHub itself: the shared checkout's `origin/<default>` is a ref the project's agents
 * can write, and a later one there would take steps out of what is judged. All of these must hold: the commit is a full
 * id that exists, on rf/integration, with `main` on its first-parent line within MAX_STEPS (so the move is a fast-forward
 * and never forced); the checkout has no grafts, shallow list or alternate object store, which could hide or forge steps;
 * every step on that line is a merge the app made, a revert it made or a commit it wrote for its own records (`recordCommits`); and the change from `main` to it does nothing on
 * the must-ask list that no person allowed. Anything that cannot be read or judged means no. It does not look at the
 * checks or GitHub's CI: the caller does.
 */
export async function mayGoToMain(input: { projectId: string; commit: string; main: string }, deps: { mode?: GitRuntimeMode; git?: Git } = {}): Promise<MainDoorVerdict> {
  const { projectId, commit } = input;
  const no = (reason: string, main?: string): MainDoorVerdict => ({ allowed: false, reasons: [reason], open: [], commit, ...(main ? { main } : {}) });
  try {
    if (!OBJECT_ID.test(commit)) return no("It is not a full commit id.");
    if (typeof input.main !== "string" || !OBJECT_ID.test(input.main)) return no("The commit main is at on GitHub was not given as a full commit id.");
    const git = deps.git ?? gitFor(projectId, deps.mode);
    const main = objectId(git, input.main);
    if (main !== input.main) return no("The commit main is at could not be read in the project's checkout.");
    const rewritten = historyRewrites(projectId, deps);
    if (rewritten) return no(rewritten, main);
    if (objectId(git, commit) !== commit) return no("The commit is not in the project's checkout.", main);
    if (commit === main) return { allowed: true, reasons: [], open: [], commit, main };
    const tip = objectId(git, `refs/heads/${INTEGRATION_BRANCH}`);
    if (!tip || (tip !== commit && git.text(["merge-base", "--is-ancestor", commit, tip]) === undefined)) return no(`The commit is not on ${INTEGRATION_BRANCH}.`, main);
    const steps = firstParentSteps(git, main, commit);
    if (!steps) return no(`Main is not on the first-parent line of the commit within ${MAX_STEPS} steps, so moving it would not be a plain fast-forward of combined work.`, main);
    const made = madeByApp(projectId, git, steps);
    const records = recordCommits(projectId, git, main, steps, made);
    const strange = steps.filter((step) => !made.has(step) && !records.has(step));
    const reasons = strange.length ? [`${strange.length === 1 ? "A step" : `${strange.length} steps`} since main ${strange.length === 1 ? "is" : "are"} not a merge, revert or records commit the app recorded: ${strange.slice(0, 5).map((step) => step.slice(0, 12)).join(", ")}${strange.length > 5 ? ", …" : ""}.`] : [];
    const open = await openEffects(projectId, git, main, commit);
    if (!open) {
      // Only a person's yes to exactly this range, unread, lets it pass.
      if (allowedFingerprints(projectId).has(unreadFingerprint(main, commit))) return { allowed: reasons.length === 0, reasons, open: [], commit, main };
      return { allowed: false, reasons: [...reasons, "The app could not read all of what the change since main does, so it cannot tell whether it needs the owner."], open: [], commit, main };
    }
    reasons.push(...[...new Set(open.map(({ what }) => redactText(what)))].map((what) => `Waits for the owner's yes: ${what}`));
    return { allowed: reasons.length === 0, reasons, open, commit, main };
  } catch (error) {
    logger.error("the door to main could not judge a commit", { projectId, error: serializeError(error) });
    return no("The app could not judge the commit.");
  }
}

/**
 * `mayGoToMain` with `main` read from GitHub as the daily question reads it, for the operator's command
 * (scripts/main-door.mjs). `commit` absent: rf/integration's tip. A reason, and never "allowed", when GitHub or the
 * branch cannot be read.
 */
export async function mayGoToMainNow(projectId: string, commit?: string, deps: { mode?: GitRuntimeMode } = {}): Promise<MainDoorVerdict> {
  const git = gitFor(projectId, deps.mode);
  const at = commit ?? objectId(git, `refs/heads/${INTEGRATION_BRANCH}`) ?? "";
  const read = mainOf(projectId, git, deps.mode);
  if ("reason" in read) return { allowed: false, reasons: [`Main on GitHub could not be read: ${read.reason}`], open: [], commit: at };
  return mayGoToMain({ projectId, commit: at, main: read.main }, { ...deps, git });
}

/**
 * The newest commit on rf/integration's first-parent line that may go to `main` (as read from GitHub, see `mayGoToMain`);
 * undefined when there is none beyond it.
 */
export async function newestForMain(projectId: string, main: string, deps: { mode?: GitRuntimeMode; git?: Git } = {}): Promise<MainDoorVerdict | undefined> {
  const git = deps.git ?? gitFor(projectId, deps.mode);
  const tip = objectId(git, `refs/heads/${INTEGRATION_BRANCH}`);
  const steps = main && tip ? firstParentSteps(git, main, tip) : undefined;
  for (const step of [...(steps ?? [])].reverse()) {
    const verdict = await mayGoToMain({ projectId, commit: step, main }, { ...deps, git });
    if (verdict.allowed) return verdict;
  }
  return undefined;
}

/** The files each first-parent step changed against its first parent; undefined when one could not be read. */
function filesOfSteps(git: Git, steps: readonly string[]): Map<string, string[]> | undefined {
  const files = new Map<string, string[]>();
  for (const step of steps) {
    const listed = git.text(["diff-tree", "-r", "-z", "--no-renames", "--name-only", "--ignore-submodules=none", `${step}^1`, step]);
    if (listed === undefined) return undefined;
    files.set(step, listed.split("\0").filter(Boolean));
  }
  return files;
}

/**
 * What an undo takes out: the steps that changed one of `files` (or are named in `culprits`), and every later step that
 * changed a file one of those changed, so that each file goes back to what it was before the first of them touched it.
 */
export function revertSet(steps: readonly string[], files: ReadonlyMap<string, readonly string[]>, target: { files: readonly string[]; culprits: readonly string[] }): { steps: string[]; files: Map<string, string> } {
  const wanted = new Set(target.files);
  const taken: string[] = [];
  /** Each file, with the first step taken out that changed it. */
  const first = new Map<string, string>();
  for (const step of steps) {
    const changed = files.get(step) ?? [];
    if (!target.culprits.includes(step) && !changed.some((file) => wanted.has(file) || first.has(file))) continue;
    taken.push(step);
    for (const file of changed) if (!first.has(file)) first.set(file, step);
  }
  return { steps: taken, files: first };
}

/** The sessions whose merge is one of these commits. */
function sessionsOf(projectId: string, commits: readonly string[]): string[] {
  const recorded = listSessionsForProject(projectId).flatMap((session) => (session.integrationState?.mergedCommit && commits.includes(session.integrationState.mergedCommit) ? [session.id] : []));
  // Also the sessions of merges the app kept after a stop (`readKeptMoves`).
  const kept = readKeptMoves(projectId).flatMap((move) => (move.mergeCommit && commits.includes(move.mergeCommit) ? [move.sessionId] : []));
  return [...new Set([...recorded, ...kept])];
}

const dayKey = mainDoorDayKey;
const revertsKey = mainDoorRevertsKey;

/** Merges held for the owner's yes because their effect would take hold at once (holdForOwner, lib/integration.ts). */
function heldMerges(projectId: string): Array<{ sessionId: string; tree: string; effects: MustAskEffect[] }> {
  return listSessionsForProject(projectId).flatMap((session) => {
    const state = session.integrationState;
    const held = state?.mustAskHeld;
    return session.status === "completed" && state?.status === "awaiting_review" && state.heldTree && held?.tree === state.heldTree && held.effects.length ? [{ sessionId: session.id, tree: held.tree, effects: held.effects }] : [];
  });
}

/** Whether the day's question about work that waits was answered already, by anyone. */
function answeredOn(projectId: string, day: string): boolean {
  return listAttentionItems({ projectIds: [projectId], status: "answered" }).some(({ decision }) => decision?.action.type === "record_only" && decision.action.topic === "main_door" && (decision.action.day ?? decision.answer?.answeredAt.slice(0, 10)) === day);
}

/**
 * Once a day per project: one question with every group of merges since `main` that brought in effects no person allowed.
 * An earlier open question that is not exactly this one is withdrawn.
 * Nothing is asked again the same day, whatever is combined meanwhile.
 */
export async function raiseMainDoorQuestions(now: Date = new Date(), deps: { mode?: GitRuntimeMode } = {}): Promise<void> {
  for (const project of listAllProjects()) {
    try {
      await raiseFor(project.id, now, deps);
    } catch (error) {
      logger.error("could not ask about work that waits before main", { projectId: project.id, error: serializeError(error) });
    }
  }
}

async function raiseFor(projectId: string, now: Date, deps: { mode?: GitRuntimeMode }): Promise<void> {
  const day = now.toISOString().slice(0, 10);
  if (!getParentRepositoryByProjectId(projectId)) return;
  // No GitHub to read: as before, nothing runs in mock mode.
  if (resolveGitMode(deps.mode) === "mock") return;
  const held = heldMerges(projectId);
  if (readMetadataValue(dayKey(projectId)) === day) {
    // One question a day: a merge held later joins the day's question while it is open, and waits for the next day's
    // once it was answered. Nothing else is asked again the same day.
    if (answeredOn(projectId, day)) return;
    const asked = new Set(openMainDoorQuestions(projectId).flatMap(({ decision }) => ((decision!.action as MainDoorAction).groups ?? []).flatMap(({ held: one }) => (one ? [`${one.sessionId}:${one.tree}`] : []))));
    if (held.every(({ sessionId, tree }) => asked.has(`${sessionId}:${tree}`))) return;
  }
  const git = gitFor(projectId, deps.mode);
  const combined = objectId(git, `refs/heads/${INTEGRATION_BRANCH}`);
  if (!combined && !held.length) return;
  const read = mainOf(projectId, git, deps.mode);
  // The day is not marked: the next run asks again.
  if ("reason" in read) return noteUnreadMain(projectId, "Today's question about work that waits before main", read.reason);
  const { main } = read;
  // No rf/integration yet: only held merges wait.
  const tip = combined ?? main;
  writeMetadataValue(dayKey(projectId), day);
  const steps = tip === main ? [] : firstParentSteps(git, main, tip);
  const files = steps && filesOfSteps(git, steps);
  const open = tip === main ? [] : await openEffects(projectId, git, main, tip);
  const unread = !steps || !files || !open;
  const groups = new Map<string, { effects: MustAskEffect[]; culprits: string[]; held?: { sessionId: string; tree: string } }>();
  if (unread) {
    // Which merge brought it in is not known: an undo takes out all of them.
    groups.set("unread", { culprits: steps ?? [], effects: [{ item: "rules", key: "unread:main", what: `The app could not read all of what ${INTEGRATION_BRANCH} changes since main (up to ${tip.slice(0, 12)}), so it cannot tell whether it does something that needs you.`, fingerprint: unreadFingerprint(main, tip) }] });
  } else {
    for (const effect of open) {
      const culprits = steps.filter((step) => (effect.path ? files.get(step)!.includes(effect.path) : true));
      const key = culprits.join(",");
      const group = groups.get(key) ?? { effects: [], culprits };
      group.effects.push(effect);
      groups.set(key, group);
    }
  }
  // Not combined yet: each held merge is a group of its own, after the combined work.
  for (const { sessionId, tree, effects } of held) groups.set(`held:${sessionId}`, { effects, culprits: [], held: { sessionId, tree } });
  // An undo the owner asked for comes first: what it is for is not asked about again meanwhile.
  const pending = new Set(readReverts(projectId).flatMap(undoneFingerprints));
  // In the order they were combined, the oldest first.
  const order = (culprits: readonly string[]) => Math.min(...culprits.map((step) => steps?.indexOf(step) ?? -1).filter((at) => at >= 0), Number.MAX_SAFE_INTEGER);
  const asked = [...groups.values()].filter(({ effects }) => !effects.some(({ fingerprint }) => pending.has(fingerprint))).sort((one, other) => order(one.culprits) - order(other.culprits));
  const keys = new Set<string>();
  if (asked.length) {
    // All of it in one question: the merges are part of it, so the same effect brought in again, after an undo, is asked
    // about again, and the same groups after their question was withdrawn or answered make a new question, never none.
    const base = `must-ask:main:${createHash("sha256").update(JSON.stringify(asked.map(({ effects, culprits, held: one }) => [effects.map(({ fingerprint }) => fingerprint).sort(), culprits, ...(one ? [one.sessionId, one.tree] : [])]))).digest("hex").slice(0, 32)}`;
    const { latest, nextKey } = latestQuestion(projectId, base);
    const key = latest?.status === "open" ? latest.decision!.dedupeKey : nextKey;
    keys.add(key);
    const parts = asked.map(({ effects, culprits, held: one }) => {
      if (one) return { effects, culprits, held: one, undo: undefined, later: [] };
      const found = files ? revertSet(steps!, files, { files: effects.flatMap(({ path }) => (path ? [path] : [])), culprits: effects.some(({ path }) => !path) ? culprits : [] }) : undefined;
      const undo = found?.steps.length ? found : undefined;
      return { effects, culprits, held: undefined, undo, later: undo ? sessionsOf(projectId, undo.steps.filter((step) => !culprits.includes(step))) : [] };
    });
    const several = parts.length > 1;
    // A held merge is undone by keeping it out.
    const undoable = parts.flatMap((part, index) => (part.undo || part.held ? [index] : []));
    const all = parts.flatMap(({ effects }) => effects);
    const waiting = parts.flatMap(({ held: one }) => (one ? [one.sessionId] : []));
    const sessions = [...sessionsOf(projectId, parts.flatMap(({ culprits }) => culprits)), ...waiting];
    const items = [...new Set(all.map(({ item }) => MUST_ASK_ITEMS[item]))];
    requestDecision({
      projectId,
      dedupeKey: key,
      title: `Needs your yes before it goes live (${items.join(", ")}): ${sessions.length ? sessions.join(", ") : "combined work"}`,
      question: waiting.length === parts.length
        ? `Accepted work would do ${several ? `${parts.length} things` : "something"} you asked to decide yourself, as soon as it is combined. It is not combined until you answer. Should it be?`
        : `Work would do ${several ? `${parts.length} things` : "something"} you asked to decide yourself. What is combined into ${INTEGRATION_BRANCH} waits there: neither it nor anything combined after it goes to main or live until you answer.${waiting.length ? " Work not combined yet waits to be combined." : ""} Should it go ahead?`,
      context: [
        ...parts.map((part, index) => describePart(projectId, git, part, several ? index + 1 : undefined)),
        `If you allow ${several ? "all of it" : "it"}, it may go ahead; a later change of the same thing asks again. If you undo ${several ? "one, or all" : "it"}, the app reverts combined work on ${INTEGRATION_BRANCH} with a commit of its own, and keeps work not combined yet out, so nothing of it goes live; ${several ? "the rest may go ahead when you undo only one" : "it is asked about again if it comes again"}.`,
        "You are asked once a day, with everything that waits then. What comes after you answered waits for the next day's question."
      ].join("\n\n"),
      options: [
        { id: "allow", label: several ? "Allow all" : "Allow it", description: `${several ? "All of it" : "It"} may go to main and live. A later change of the same thing asks again.` },
        ...(several ? undoable.map((index) => ({ id: `undo-${index}`, label: `Undo ${index + 1} only, allow the rest`, description: `${parts[index].held ? `The app keeps ${index + 1} out` : `The app reverts ${index + 1} on ${INTEGRATION_BRANCH} with a commit of its own${parts[index].later.length ? ", with the later work named there" : ""}`}; the rest may go ahead.` })) : []),
        ...(undoable.length ? [{ id: "revert", label: several ? (undoable.length === parts.length ? "Undo all" : "Undo all that can be undone") : "Undo it", description: waiting.length === parts.length ? `The app keeps ${several ? "them" : "it"} out.` : `The app reverts ${several ? "them" : "it"} on ${INTEGRATION_BRANCH} with a commit of its own${parts.some(({ later }) => later.length) ? ", with the later work named above" : ""}${waiting.length ? ", and keeps work not combined yet out" : ""}.` }] : [])
      ],
      ruleId: mustAskRule(all),
      link: `/projects/${projectId}/autonomy`,
      action: {
        type: "record_only",
        topic: "main_door",
        main,
        tip,
        day,
        files: [...new Set(all.flatMap(({ path }) => (path ? [path] : [])))],
        culprits: [...new Set(parts.flatMap(({ culprits }) => culprits))],
        groups: parts.map(({ effects, culprits, held: one }) => ({ files: one ? [] : [...new Set(effects.flatMap(({ path }) => (path ? [path] : [])))], culprits, fingerprints: effects.map(({ fingerprint }) => fingerprint), ...(one ? { held: one } : {}) }))
      },
      mustAsk: all
    });
  }
  for (const item of openMainDoorQuestions(projectId)) if (!keys.has(item.decision!.dedupeKey)) withdrawDecision(projectId, item.decision!.dedupeKey);
  logger.info("asked about work that waits before main", { projectId, groups: asked.length, unread });
}

/** One group of the daily question: what it would do, which merges brought it, what the owners said, and what an undo takes out. */
function describePart(projectId: string, git: Git, part: { effects: MustAskEffect[]; culprits: string[]; later: string[]; held?: { sessionId: string } }, number: number | undefined): string {
  const { effects, culprits, later } = part;
  if (part.held) return [`${number === undefined ? "" : `${number}. `}${describeMustAsk(effects)}`, `Work from ${part.held.sessionId}, not combined yet: this would take hold as soon as it is combined, before any deploy, so it waits for your answer. Undoing it keeps it out.`, refusedBefore(projectId, effects)].filter(Boolean).join("\n");
  const brought = culprits.length ? `Brought in by ${culprits.map((step) => { const id = sessionsOf(projectId, [step])[0]; return id ? `${id} (merge ${step.slice(0, 12)})` : `commit ${step.slice(0, 12)}`; }).join(", ")}.` : "";
  return [
    `${number === undefined ? "" : `${number}. `}${describeMustAsk(effects)}`,
    brought,
    ownersOn(projectId, git, culprits),
    refusedBefore(projectId, effects),
    later.length ? `Undoing it also takes out later work that changed the same files: ${later.join(", ")}. That work can be done again.` : ""
  ].filter(Boolean).join("\n");
}

/**
 * What the owners said about the merges, and what the app suggests from that. Their approval was of the work as a whole,
 * not of this effect, so the app suggests allowing it only when every owner asked approved every merge it came with.
 */
function ownersOn(projectId: string, git: Git, culprits: readonly string[]): string {
  const sessions = culprits.map((step) => listSessionsForProject(projectId).find((session) => session.integrationState?.mergedCommit === step));
  if (!sessions.length || sessions.some((session) => !session)) return "Owners: the app has no review of all of it (a merge it did not make, or an undo). Suggested answer: none; look at it yourself.";
  // The owners reviewed one commit of each session's branch: only when that is the one each merge brought in.
  const other = culprits.flatMap((step, index) => {
    const record = sessions[index]!.reviewRecord;
    // No review at all: said below, as not approved.
    if (!record) return [];
    const merged = objectId(git, `${step}^2`);
    return merged === record.commit && !record.recheck ? [] : [`${sessions[index]!.id} (reviewed ${record.commit.slice(0, 12)}${record.recheck ? ", being reviewed again" : ""}, merged ${merged ? merged.slice(0, 12) : "an unread commit"})`];
  });
  if (other.length) return `Owners: what they reviewed is not what was merged for ${other.join(", ")}. Suggested answer: none; look at it yourself.`;
  const approved = sessions.every((session) => session!.reviewRecord?.ownersApproved && session!.reviewRecord.ownerIds.length > 0 && !session!.integrationState?.personMustAccept);
  const owners = new Set(sessions.flatMap((session) => session!.reviewRecord?.ownerIds ?? []));
  return approved
    ? `Owners: all ${owners.size} owner${owners.size === 1 ? "" : "s"} asked approved the work it came with, without asking for you. Suggested answer: allow it, if the sentence above is what you want.`
    : "Owners: not every owner approved the work it came with, or a merge was held for a person. Suggested answer: none; look at it yourself.";
}

/** The fingerprints an undo is for: its group's, or every effect of its question when it was asked before groups. */
function undoneFingerprints(request: RevertRequest): string[] {
  return request.fingerprints ?? (getAttentionItem(request.decisionId)?.decision?.mustAsk ?? []).map(({ fingerprint }) => fingerprint);
}

/** When the same effect was undone before on an answer, it says so: it came back. */
function refusedBefore(projectId: string, effects: readonly MustAskEffect[]): string {
  const wanted = new Set(effects.map(({ fingerprint }) => fingerprint));
  const earlier = listAttentionItems({ projectIds: [projectId] }).filter(({ status, decision }) => {
    if (status !== "answered" || decision?.action.type !== "record_only" || decision.action.topic !== "main_door") return false;
    const optionId = decision.answer?.optionId ?? "";
    const one = /^undo-(\d+)$/.exec(optionId);
    const undone = one ? (decision.action.groups?.[Number(one[1])]?.fingerprints ?? []) : optionId === "revert" ? (decision.mustAsk ?? []).map(({ fingerprint }) => fingerprint) : [];
    return undone.some((fingerprint) => wanted.has(fingerprint));
  });
  return earlier.length ? `It was undone before on an answer of ${earlier.at(-1)!.decision!.answer!.answeredAt.slice(0, 10)}, and was combined again since.` : "";
}

function openMainDoorQuestions(projectId: string): AttentionItem[] {
  return listAttentionItems({ projectIds: [projectId], status: "open" }).filter(({ decision }) => decision?.action.type === "record_only" && decision.action.topic === "main_door");
}

interface RevertRequest {
  decisionId: string;
  /** The group of the question it undoes; absent for one asked before questions held groups, which it undoes whole. */
  group?: number;
  files: string[];
  culprits: string[];
  what: string[];
  /** Of the effects it undoes. */
  fingerprints?: string[];
  tries: number;
  /** The tip of rf/integration its last clash was on (`tries` counts the clashes on that tip). */
  clashTip?: string;
  /** Asked for by the app itself (`askUndo`): exactly the culprits are taken out, never later work with them. */
  only?: true;
}

function readReverts(projectId: string): RevertRequest[] {
  try {
    const value = JSON.parse(readMetadataValue(revertsKey(projectId)) ?? "[]") as unknown;
    return Array.isArray(value) ? (value as RevertRequest[]) : [];
  } catch {
    return [];
  }
}

export const hasRequestedReverts = (projectId: string) => readReverts(projectId).length > 0;

/** The answer to a question about work that waits before main. A yes needs nothing more: it is the stored answer itself. */
export async function answerMainDoor(
  item: AttentionItem,
  optionId: string,
  schedule: (projectId: string) => unknown,
  /** Lets a held merge be combined, or keeps it out (answerIntegrationReview, lib/integration.ts). */
  decideHeld: (sessionId: string, tree: string, optionId: "allow" | "keep_out") => Promise<string> | string = () => ""
): Promise<string> {
  const action = item.decision?.action;
  if (action?.type !== "record_only" || action.topic !== "main_door") return "Nothing to do.";
  const one = /^undo-(0|[1-9]\d{0,3})$/.exec(optionId);
  if (optionId !== "allow" && optionId !== "revert" && !one) return "Nothing was changed.";
  const effects = item.decision!.mustAsk ?? [];
  // Groups, or the whole question as one when it was asked before questions held groups.
  const groups = action.groups ?? [{ files: action.files, culprits: action.culprits, fingerprints: effects.map(({ fingerprint }) => fingerprint) }];
  const chosen = optionId === "allow" ? [] : one ? [Number(one[1])] : groups.map((_group, index) => index);
  if (chosen.some((index) => !groups[index])) return "Nothing was changed.";
  // Merges that waited for this answer: kept out when undone, and otherwise free to be combined, where the integration
  // worker still finds the person's yes itself before it combines anything.
  const notes: string[] = [];
  const said = () => notes.filter(Boolean).map((note) => ` ${note}`).join("");
  for (const [index, { held }] of groups.entries()) {
    if (!held) continue;
    try {
      notes.push(await decideHeld(held.sessionId, held.tree, chosen.includes(index) ? "keep_out" : "allow"));
    } catch (error) {
      // Nothing more of the answer is carried out: what still waits is in the next day's question again.
      logger.error("an answer about work that waits before main could not be carried out", { projectId: item.projectId, decisionId: item.id, sessionId: held.sessionId, error: serializeError(error) });
      return `${NOT_FINISHED_START} for the work of ${held.sessionId}. That work still waits, nothing more of your answer was carried out, and the next day's question asks again about what is left.${said()}`;
    }
  }
  if (optionId === "allow") return `Allowed; it may go ahead. A later change of the same thing asks again.${said()}`;
  const requests = readReverts(item.projectId);
  for (const index of chosen) {
    const { files, culprits, fingerprints } = groups[index];
    // Only what can be undone: a group with no step of its own was offered no undo.
    if (!culprits.length && !files.length) continue;
    if (requests.some((request) => request.decisionId === item.id && (request.group ?? 0) === index)) continue;
    const mine = new Set(fingerprints);
    requests.push({ decisionId: item.id, group: index, files, culprits, fingerprints, what: effects.filter(({ fingerprint }) => mine.has(fingerprint)).map(({ what }) => what), tries: 0 });
  }
  writeMetadataValue(revertsKey(item.projectId), JSON.stringify(requests));
  schedule(item.projectId);
  if (chosen.every((index) => groups[index].held)) return `${one ? `Kept ${Number(one[1]) + 1} out; the rest may go ahead.` : "Kept out."}${said()}`;
  return one
    ? `The app undoes ${Number(one[1]) + 1} on ${INTEGRATION_BRANCH} with a commit of its own, at the next run of its integration worker; the rest may go ahead.${said()}`
    : `The app undoes it on ${INTEGRATION_BRANCH} with a commit of its own, at the next run of its integration worker.${said()}`;
}

/**
 * Carries out the undos asked for, in the order they were answered. Each is one commit on rf/integration that puts every
 * file the undone steps changed back to what it was before the first of them, checked to leave the files of the effects
 * as they are on main; the branch moves only from the tip it was built on. Runs inside the integration worker. Returns
 * the new tip, when one was made.
 */
export function applyRequestedReverts(projectId: string, deps: { mode?: GitRuntimeMode } = {}): string | undefined {
  const requests = readReverts(projectId);
  if (!requests.length) return undefined;
  const git = gitFor(projectId, deps.mode);
  const read = mainOf(projectId, git, deps.mode);
  // Not a try: the undos wait, and the next run tries again.
  if ("reason" in read) {
    noteUnreadMain(projectId, "Undoing the work you rejected", read.reason);
    return undefined;
  }
  // A checkout whose history is rewritten: no undo is tried, none counts as a try, and the next run tries again.
  const rewritten = historyRewrites(projectId, deps);
  if (rewritten) {
    noteUndoWaits(projectId, rewritten);
    return undefined;
  }
  let head: string | undefined;
  const left: RevertRequest[] = [];
  for (const request of requests) {
    const done = revertOne(projectId, git, request, read.main);
    if (done.ok) {
      head = done.commit ?? head;
      continue;
    }
    // Only a clash counts as a try; anything else in the way waits, said once, and the next run tries again.
    if (!done.clash) {
      noteUndoWaits(projectId, done.reason);
      left.push(request);
      continue;
    }
    // Counted per tip of rf/integration: on a tip that moved since, the tries start again.
    const tries = done.tip && request.clashTip !== done.tip ? 1 : request.tries + 1;
    if (tries < MAX_REVERT_TRIES) left.push({ ...request, tries, ...(done.tip ? { clashTip: done.tip } : {}) });
    else {
      // Never tried again by itself: a person looks at it.
      createAttentionItem(
        request.only
          ? {
              projectId,
              severity: "warning",
              title: `The app could not take a kept merge out of ${INTEGRATION_BRANCH}`,
              detail: `${request.what.map((what) => redactText(what)).join(" ")} The app tried ${MAX_REVERT_TRIES} times to take out exactly that merge: ${done.reason} It took out nothing else. The merge still waits there, and nothing after it goes to main.`,
              recommendation: `Revert that merge on ${INTEGRATION_BRANCH} by hand, or ask the operator to.`
            }
          : {
              projectId,
              severity: "warning",
              title: "The app could not undo work you rejected",
              detail: `You said it should not go live, and the app tried ${MAX_REVERT_TRIES} times to revert it on ${INTEGRATION_BRANCH}: ${done.reason} It still waits there, and nothing after it goes to main.\n\n${request.what.map((what) => `- ${redactText(what)}`).join("\n")}`,
              recommendation: `Revert it on ${INTEGRATION_BRANCH} by hand, or ask the operator to.`
            }
      );
      recordAutopilotEvent({ projectId, ruleId: REVERTED_RULE, kind: "blocked", summary: "Could not undo work the owner rejected", outcome: done.reason, refs: { decisionId: request.decisionId, ...(done.tip ? { tip: done.tip } : {}) } });
    }
  }
  writeMetadataValue(revertsKey(projectId), JSON.stringify(left));
  return head;
}

/** An undo that was not made: a clash when what is on rf/integration does not let it be made, else something in the way. */
type RevertFailure = { ok: false; reason: string; clash?: true; tip?: string };

/**
 * What exactly undoing `merge` on `tip` changes, without any merge: each path the merge changed goes back to its entry
 * before the merge, and only where `tip` still has exactly the merge's entry (mode and object id). A clash when any path
 * differs, so later work on that path is never taken out with it.
 */
function exactUndo(git: Git, tip: string, merge: string): { changes: Map<string, Entry | null> } | RevertFailure {
  const changes = changesOf(git, merge);
  const now = changes && entriesAt(git, tip, changes.map(({ path }) => path));
  if (!changes || !now) return { ok: false, reason: "What the merge changed could not be read." };
  const moved = changes.filter(({ path, after }) => !sameEntry(now.get(path), after));
  if (moved.length) return { ok: false, clash: true, tip, reason: `Later work on ${INTEGRATION_BRANCH} changed ${moved.length === 1 ? "a file" : `${moved.length} files`} the merge changed (${moved.slice(0, 3).map(({ path }) => redactText(path)).join(", ")}${moved.length > 3 ? ", …" : ""}), so taking out only that merge is not possible.` };
  return { changes: new Map(changes.map(({ path, before }) => [path, before])) };
}

/**
 * One undo, built from object ids with no merge: a commit on the tip of rf/integration whose tree is the tip's with
 * files put back. One the app asked for by itself (`only`) takes out exactly its merge (`exactUndo`) or nothing. One a
 * person asked for puts back every file the undone steps changed to what it was before the first of them, together with
 * later work on those files, which the question named (`revertSet`); where that is no more than the undone steps, it is
 * exact as well. The branch moves only from the tip it was built on.
 */
/** Says, once while it lasts, that an undo waits for something in the way that is not a clash. */
function noteUndoWaits(projectId: string, reason: string): void {
  logger.warn("an undo on the integration branch waits", { projectId, reason });
  createAttentionItem({
    projectId,
    severity: "warning",
    title: `An undo on ${INTEGRATION_BRANCH} waits`,
    detail: `The app could not make an undo it was asked for: ${reason} This is not counted as one of its tries; it tries again at each run, and nothing after the work to undo goes to main meanwhile.`,
    recommendation: "If this lasts, ask the operator to look at the project's checkout."
  });
}

function revertOne(projectId: string, git: Git, request: RevertRequest, main: string): { ok: true; commit?: string } | RevertFailure {
  const tip = objectId(git, `refs/heads/${INTEGRATION_BRANCH}`);
  if (!tip) return { ok: false, reason: "The integration branch could not be read." };
  const steps = tip === main ? [] : firstParentSteps(git, main, tip);
  const files = steps && filesOfSteps(git, steps);
  if (!steps || !files) return { ok: false, reason: `The steps of ${INTEGRATION_BRANCH} since main could not be read.` };
  const culprits = request.culprits.filter((step) => steps.includes(step));
  const closure = revertSet(steps, files, { files: request.files, culprits });
  if (!closure.steps.length) {
    logger.info("nothing left to undo", { projectId, decisionId: request.decisionId });
    return { ok: true };
  }
  const before = git.text(["rev-parse", "--verify", `${tip}^{tree}`])?.trim();
  if (!before) return { ok: false, reason: `${INTEGRATION_BRANCH} could not be read.` };
  const direct = steps.filter((step) => culprits.includes(step) || (files.get(step) ?? []).some((file) => request.files.includes(file)));
  let undo: { steps: string[] };
  let changes: Map<string, Entry | null>;
  if (request.only) {
    if (culprits.length !== 1) return { ok: false, reason: "The undo names no single merge to take out." };
    const exact = exactUndo(git, tip, culprits[0]!);
    if ("ok" in exact) return exact;
    undo = { steps: culprits };
    changes = exact.changes;
  } else {
    undo = closure;
    changes = new Map<string, Entry | null>();
    for (const [file, step] of closure.files) {
      const listed = git.text(["--literal-pathspecs", "ls-tree", "-r", "-z", "--full-tree", `${step}^1`, "--", file]);
      if (listed === undefined) return { ok: false, reason: `A file of the undone work could not be read: ${redactText(file)}.` };
      const entry = parseEntries(listed).find(({ name }) => name === file);
      changes.set(file, entry ?? null);
    }
  }
  const tree = putBack(git, before, changes);
  if (!tree) return { ok: false, reason: "The undone tree could not be written." };
  // Every file put back is as it was before the first undone step that changed it, nothing lost on the way.
  const written = entriesAt(git, tree, [...changes.keys()]);
  if (!written) return { ok: false, reason: "The undone tree could not be read." };
  for (const [file, entry] of changes) if (!sameEntry(written.get(file), entry)) return { ok: false, reason: `The undo would not have put ${redactText(file)} back.` };
  // The undone steps left nothing behind, as when a later one took the change back.
  if (tree === before) return { ok: true };
  const sessions = sessionsOf(projectId, undo.steps);
  const message = [
    "Undo work the owner rejected before it went live",
    "",
    `The project's owner said it should not go live: ${request.what.map((what) => redactText(what)).join(" ")}`.slice(0, 2000),
    `Undone: ${undo.steps.map((step) => step.slice(0, 12)).join(", ")}${sessions.length ? ` (${sessions.join(", ")})` : ""}.`,
    "",
    `RF-Undone-For-Decision: ${request.decisionId}`
  ].join("\n");
  const commit = git.text([...IDENTITY, "commit-tree", "--no-gpg-sign", tree, "-p", tip, "-m", message])?.trim();
  if (!commit || !OBJECT_ID.test(commit)) return { ok: false, reason: "The undo commit could not be written." };
  // Checked before the branch moves: an undo the app asked for by itself changes exactly its merge's files, each back.
  if (request.only && !exactlyPutBack(git, tip, commit, changes)) return { ok: false, reason: "The undo commit would have changed more or less than the merge's files." };
  // The effects' files are as on main again.
  const still = request.files.length ? git.text(["--literal-pathspecs", "diff-tree", "-r", "-z", "--no-renames", "--name-only", main, commit, "--", ...request.files]) : "";
  if (still === undefined || still.split("\0").some(Boolean)) return { ok: false, clash: true, tip, reason: "The undo would not have put the files back as they are on main." };
  if (git.text(["update-ref", "--no-deref", `refs/heads/${INTEGRATION_BRANCH}`, commit, tip]) === undefined) return { ok: false, reason: `${INTEGRATION_BRANCH} moved while the undo was made.` };
  writeMetadataValue(`integration_head:${projectId}`, commit);
  recordAutopilotEvent({ projectId, ruleId: REVERTED_RULE, kind: "automatic", summary: `Undid work the owner rejected on ${INTEGRATION_BRANCH}`, outcome: `Reverted ${undo.steps.length} merge${undo.steps.length === 1 ? "" : "s"}${sessions.length ? ` (${sessions.join(", ")})` : ""} in ${commit.slice(0, 12)}.`, refs: { commit, decisionId: request.decisionId, undone: undo.steps.join(",") } });
  if (sessions.length) {
    createAttentionItem({
      projectId,
      severity: "info",
      title: `Work taken out of ${INTEGRATION_BRANCH}: ${sessions.join(", ")}`,
      detail: `You said something should not go live, so the app reverted it on ${INTEGRATION_BRANCH} (commit ${commit.slice(0, 12)})${undo.steps.length > direct.length ? ", together with later work that changed the same files" : ""}. The sessions' own branches are unchanged.`,
      recommendation: "File the later work again if it is still wanted."
    });
  }
  logger.info("work the owner rejected was undone", { projectId, decisionId: request.decisionId, undone: undo.steps.length });
  return { ok: true, commit };
}

/** Whether `commit` differs from `tip` in exactly the paths of `changes`, each to its entry there. */
function exactlyPutBack(git: Git, tip: string, commit: string, changes: ReadonlyMap<string, Entry | null>): boolean {
  const listed = git.text(["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", "--ignore-submodules=none", tip, commit]);
  if (listed === undefined) return false;
  const fields = listed.split("\0");
  if (fields.at(-1) === "") fields.pop();
  const seen = new Set<string>();
  for (let index = 0; index < fields.length; index += 2) {
    const meta = /^:[0-7]{6} ([0-7]{6}) [0-9a-f]{40,64} ([0-9a-f]{40,64}) [A-Z]$/.exec(fields[index]!);
    const path = fields[index + 1];
    if (!meta || path === undefined || !changes.has(path) || !sameEntry(entryOf(meta[1]!, meta[2]!, path), changes.get(path))) return false;
    seen.add(path);
  }
  return [...changes.keys()].every((path) => seen.has(path));
}

interface Entry {
  mode: string;
  type: string;
  id: string;
  name: string;
}

function parseEntries(listed: string): Entry[] {
  return listed
    .split("\0")
    .filter(Boolean)
    .flatMap((line) => {
      const match = /^([0-7]{6}) (blob|tree|commit) ([0-9a-f]{40,64})\t(.+)$/s.exec(line);
      return match ? [{ mode: match[1], type: match[2], id: match[3], name: match[4] }] : [];
    });
}

/**
 * `tree` with every path of `changes` taken out first and then the entries put back, so that a file that became a
 * folder, or the other way round, comes back whatever order the paths are in. Undefined when git failed.
 */
function putBack(git: Git, tree: string, changes: ReadonlyMap<string, Entry | null>): string | undefined {
  const cleared = rebuild(git, tree, "", new Map([...changes.keys()].map((path) => [path, null])));
  return cleared === undefined ? undefined : rebuild(git, cleared, "", new Map([...changes].filter(([, entry]) => entry)));
}

/** `tree` with the files in `changes` (paths below `prefix`) set to an entry or removed. Undefined when git failed. */
function rebuild(git: Git, tree: string | undefined, prefix: string, changes: ReadonlyMap<string, Entry | null>): string | undefined {
  const listed = tree ? git.text(["ls-tree", "-z", tree]) : "";
  if (listed === undefined) return undefined;
  const entries = new Map(parseEntries(listed).map((entry) => [entry.name, entry]));
  const below = new Map<string, Map<string, Entry | null>>();
  for (const [path, entry] of changes) {
    if (!path.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length);
    const slash = rest.indexOf("/");
    if (slash < 0) {
      if (entry) entries.set(rest, { ...entry, name: rest });
      else entries.delete(rest);
      continue;
    }
    const name = rest.slice(0, slash);
    const inner = below.get(name) ?? new Map<string, Entry | null>();
    inner.set(path, entry);
    below.set(name, inner);
  }
  for (const [name, inner] of below) {
    const current = entries.get(name);
    const id = rebuild(git, current?.type === "tree" ? current.id : undefined, `${prefix}${name}/`, inner);
    if (id === undefined) return undefined;
    if (id === "") entries.delete(name);
    else entries.set(name, { mode: "040000", type: "tree", id, name });
  }
  if (!entries.size && prefix) return "";
  const input = [...entries.values()].map(({ mode, type, id, name }) => `${mode} ${type} ${id}\t${name}\0`).join("");
  const id = git.text(["mktree", "-z"], input)?.trim();
  return id && OBJECT_ID.test(id) ? id : undefined;
}
