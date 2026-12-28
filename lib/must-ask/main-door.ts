/**
 * The door to `main` (B8, decision 0062). What on the owner's must-ask list a change does is read again for the whole
 * change from `main` to a commit of rf/integration: work combined into rf/integration that does such a thing waits
 * there, and neither it nor anything after it goes to `main` or is deployed until a person said yes to exactly that
 * effect of exactly the merges that brought it in (spent.ts). The owner is asked once a day, in one question that lists each group of merges that brought effects in. "Allow
 * all" lets all of it go; "Undo <n> only" takes out that group's merges with one commit the app builds on rf/integration
 * without any merge, or gives that job to an agent when later work changed the same files, which is never taken out
 * with it (decision 0066), and lets the rest go; "Undo all" does so for every group.
 *
 * Only a person's yes counts (`personAnswered`, answers.ts): not the operator's, a delegate's or an owner's. The owners may
 * settle only what decision 0057 lets them settle, a change to an approval rule that every owner, Security among them,
 * judged as only stricter or deciding the same. Anything that cannot be read or judged means no.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { resolve } from "node:path";

import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { latestQuestion } from "@/lib/autonomy/decision-keys";
import { requestDecision, requestDecisionAgain, withdrawDecision } from "@/lib/autonomy/decisions";
import { NOT_FINISHED_START } from "@/lib/session-status";
import { findMergeOverrides, readRemoteBranchTip, resolveGitMode, runGit } from "@/lib/git-runtime";
import type { GitRuntimeMode, RuntimeFailure, RuntimeResult } from "@/lib/git-runtime";
import { projectCheckoutPaths } from "@/lib/git-worktrees";
import type { HeldAnswer } from "@/lib/integration";
import { handBackBranch } from "@/lib/integration-handback";
import { getProjectIntegrationState, INTEGRATION_BRANCH, isSavedMove } from "@/lib/integration-state";
import { getLogger, serializeError } from "@/lib/logging/logger";
import {
  autopilotActorUserId,
  createAttentionItem,
  createImprovementTaskFromPlaybook,
  getAttentionItem,
  getImprovementTask,
  getGithubAuthorization,
  getParentRepositoryByProjectId,
  getSessionById,
  getUserById,
  getSystemSettings,
  inWriteTransaction,
  integrationKeptIntentsKey,
  listAllProjects,
  listAttentionItems,
  listAppLogEntries,
  listAutopilotAudit,
  listSessionsForProject,
  OPERATOR_USER_ID,
  patchImprovementTask,
  patchSession,
  updateImprovementTaskStatus,
  mainDoorAskNowKey,
  mainDoorDayKey,
  mainDoorRevertsKey,
  mainDoorUnfinishedKey,
  mainMoveKey,
  readMetadataValue,
  writeMetadataValue,
  closeKeyedAlert
} from "@/lib/mock-db";
import { redactText } from "@/lib/playbooks/text";
import { isWrittenByApp, PLAN_FILE, statusBlock } from "@/lib/records/app-written";
import { withStatus } from "@/lib/records/plan-status";
import type { AttentionItem, DecisionAction, MergeOwners, Session } from "@/lib/types";

import { ACROSS_FILES_KEY, mustAskEffects, mustAskEffectsInTurns, TOO_BUSY_WHAT } from "./effects";
import type { MustAskEffect } from "./effects";
import { mustAskRule, ownSecrets } from "./gate";
import { answeredByNoYes, carriesRefused, HOLD_KEY, HOLD_RISKS, holdReasonKind, isHoldReason, isUnchecked, NOT_COMBINED, ownerMissing, refusedCarried, UNCHECKED_ASK_AFTER } from "./hold-reasons";
import { OWNER_WORDS_CHARS, ownerWords, QUOTE_MARKS } from "./owner-words";

export { OWNER_WORDS_CHARS, ownerWords } from "./owner-words";
import { MAIN_DOOR_LATER, takesEffectAtMerge } from "./when";
import { isProtectedEffect, loadProtectedList, protectedEffects, protectedKind } from "./protected";
import { MAX_READ_BYTES, newBlobStore, readChangedFiles, shareBlobStore } from "./read";
import { allowedBy, personAnswered } from "./answers";
import { endedSince, endForYes, readHeldNoes, readRefused, updateRefused, writeHeldNoes } from "./held-noes";
import type { HeldNo, RefusedCommit } from "./held-noes";
import { doorYeses, mergeYeses, publishedYes } from "./spent";
import type { DoorYes } from "./spent";
import type { BlobStore, ReadGit } from "./read";

const logger = getLogger("must-ask.main-door");

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const GIT_TIMEOUT_MS = 60_000;
/**
 * First-parent steps judged in one part between `main` and a commit: a commit further from main may go when the whole way
 * passes, or else when each part of MAX_STEPS from main passes, as if main were at the end of the part before
 * (`mayGoToMain`, `newestForMain`); the day's question asks about the next MAX_STEPS after the newest commit that may go,
 * or about the whole way from there where something in those steps is out again at the newest commit.
 */
export const MAX_STEPS = 200;
/** A task to take out a change a person said no to after it went live comes before ordinary work (as CI fixes do). */
const LIVE_UNDO_PRIORITY = 95;
/** The audit rule of a revert the app made. */
export const REVERTED_RULE = "must_ask_reverted";
/** How many audit entries are read for those records; an older revert is not found, which means no. */
const AUDIT_DEPTH = 5000;
/** The app's identity on the commit it makes, as for the files it holds back (lib/git-protected-paths.ts). */
const IDENTITY = ["-c", "user.name=Recursive Factory Bot", "-c", "user.email=recursive-factory-bot@local"];
/** As for every git command of the integration worker (lib/integration.ts): history is read from the commits themselves. */
const TRUE_HISTORY = ["core.useReplaceRefs=false", "core.commitGraph=false", "core.multiPackIndex=false", "log.showSignature=false", "diff.orderFile=/dev/null", "maintenance.auto=false", "gc.auto=0"].flatMap((setting) => ["-c", setting]);
/**
 * Git reads no graft or shallow list of the checkout, which an agent can write, for the door's commands: /dev/null holds
 * neither, and nobody can write there. Replace refs are off as well (`--no-replace-objects`, `core.useReplaceRefs`).
 */
const NO_GRAFTS = { GIT_GRAFT_FILE: "/dev/null", GIT_SHALLOW_FILE: "/dev/null" };
const MAX_REVERT_TRIES = 3;
/** Groups one daily question shows; the rest waits for the next question. */
export const MAX_GROUPS = 10;
/** "Not now": nothing changes, and the next day asks again. Any account but a person's is refused it (gate.ts). */
export const LATER = MAIN_DOOR_LATER;

export type MainDoorAction = Extract<DecisionAction, { type: "record_only"; topic: "main_door" }>;

/** What the door says about one commit. */
export interface MainDoorVerdict {
  /** Whether `main` may be moved to `commit` and that be deployed, as far as these checks go. */
  allowed: boolean;
  /** Why not, one plain sentence each. Empty when allowed. */
  reasons: string[];
  /** What the change to the commit does on the must-ask list with no yes yet, from the newest commit that may go to main. */
  open: MustAskEffect[];
  commit: string;
  /** The `main` it was compared with, when it could be read. */
  main?: string;
}

interface Git {
  /** Exact output, or undefined when git failed. */
  text(args: string[], input?: string): string | undefined;
  /** Git's exit status where it ran to its own end; undefined where it did not (killed, not started). Absent: not known. */
  status?(args: string[]): number | undefined;
  read: ReadGit;
}

/**
 * One run of the door (`withDoorSeries`): a move of main, a day's question, the operator's command. Within it one reader
 * per checkout, so that what it remembers (`FIXED`, and the trees and scripts in lib/must-ask/read.ts) serves the next
 * judgement of the same run; never across runs, since git does not check a tree or commit against its id and agents can
 * write objects: a forged one must be in place again at every run. Outside a run every call reads anew.
 */
const SERIES = new AsyncLocalStorage<{ gits: Map<string, Git>; open: boolean }>();
/** Blob texts checked against their ids (lib/must-ask/read.ts), per checkout, across runs; at most MAX_BLOB_STORES. */
const BLOB_STORES = new Map<string, BlobStore>();
const MAX_BLOB_STORES = 16;

/**
 * Runs `run` as one run of the door; inside another, as part of that one. Work started inside a run that goes on after it
 * (a background job, a timer) is still in it as far as AsyncLocalStorage goes: the run is closed when it ends, and a
 * closed one remembers nothing and counts as none.
 */
export async function withDoorSeries<T>(run: () => Promise<T>): Promise<T> {
  if (SERIES.getStore()?.open) return run();
  const series = { gits: new Map<string, Git>(), open: true };
  try {
    return await SERIES.run(series, run);
  } finally {
    series.open = false;
    series.gits.clear();
  }
}
/**
 * Answers git gave about full object ids only, per reader: at most MAX_FIXED of them and MAX_FIXED_CHARS in all, the least
 * recently used forgotten first; a longer answer is not kept.
 */
const MAX_FIXED = 50_000;
const MAX_FIXED_CHARS = 32 * 1024 * 1024;
const MAX_FIXED_ANSWER = 1024 * 1024;
/**
 * Git commands whose answer about full object ids never changes: grafts, shallow lists and replace refs are off
 * (`NO_GRAFTS`). Not `cat-file`: a blob is kept only once its text was checked against its id (lib/must-ask/read.ts), so
 * a forged object read once is not given again for the real one.
 */
const FIXED_COMMANDS: ReadonlySet<string> = new Set(["diff-tree", "ls-tree", "show", "rev-parse", "rev-list"]);
const FIXED_REVISION = /^[0-9a-f]{40}(?:[0-9a-f]{24})?(?:\^[12])?(?:\^\{tree\}|\^\{commit\}|:.+)?$/;

/**
 * Whether git's answer to `args` depends on nothing but object ids: a command of FIXED_COMMANDS, and every argument
 * either an option, a path after `--`, or a full commit id with at most a parent, its tree or one path; never a branch
 * or other name, whose commit can change. `rev-list` only for one commit's parents (`--parents --max-count=1`).
 */
export function fixedAnswer(args: readonly string[]): boolean {
  const command = args.find((arg) => !arg.startsWith("-"));
  if (!command || !FIXED_COMMANDS.has(command)) return false;
  if (command === "rev-list" && !(args.includes("--parents") && args.includes("--max-count=1"))) return false;
  const rest = args.slice(args.indexOf(command) + 1);
  const paths = rest.indexOf("--");
  const revisions = (paths < 0 ? rest : rest.slice(0, paths)).filter((arg) => !arg.startsWith("-"));
  return revisions.length > 0 && revisions.every((revision) => FIXED_REVISION.test(revision));
}

function gitFor(projectId: string, mode?: GitRuntimeMode): Git {
  const cwd = projectCheckoutPaths(getSystemSettings().sourceCodeRoot, projectId).sharedRepoPath;
  const id = JSON.stringify([projectId, cwd, mode ?? null]);
  const store = SERIES.getStore();
  const series = store?.open ? store.gits : undefined;
  const known = series?.get(id);
  if (known) return known;
  const made = newGit(projectId, cwd, mode);
  series?.set(id, made);
  let blobs = BLOB_STORES.get(id);
  if (!blobs) {
    blobs = newBlobStore();
    BLOB_STORES.set(id, blobs);
    while (BLOB_STORES.size > MAX_BLOB_STORES) BLOB_STORES.delete(BLOB_STORES.keys().next().value!);
  }
  shareBlobStore(made.read, blobs);
  return made;
}

function newGit(projectId: string, cwd: string, mode?: GitRuntimeMode): Git {
  const run = (args: string[], input?: string) => runGit({ projectId, cwd, args: [...TRUE_HISTORY, "--no-replace-objects", ...args], mode, env: NO_GRAFTS, timeoutMs: GIT_TIMEOUT_MS, maxOutputBytes: MAX_READ_BYTES, ...(input === undefined ? {} : { input }) });
  const fixed = new Map<string, string>();
  let chars = 0;
  const text = (args: string[], input?: string) => {
    const key = input === undefined && fixedAnswer(args) ? JSON.stringify(args) : undefined;
    const remembered = key === undefined ? undefined : fixed.get(key);
    if (remembered !== undefined) {
      fixed.delete(key!);
      fixed.set(key!, remembered);
      return remembered;
    }
    const result = run(args, input);
    if (!result.ok) return undefined;
    // Only an answer git gave in full: a failed read is tried again next time.
    if (key !== undefined && result.value.stdout.length <= MAX_FIXED_ANSWER) {
      fixed.set(key, result.value.stdout);
      chars += result.value.stdout.length;
      while (fixed.size > MAX_FIXED || chars > MAX_FIXED_CHARS) {
        const [oldest, value] = fixed.entries().next().value!;
        fixed.delete(oldest);
        chars -= value.length;
      }
    }
    return result.value.stdout;
  };
  return {
    text,
    status: (args) => {
      const result = run(args);
      return result.ok ? 0 : result.completed?.status;
    },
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
  if (main !== read.value) return { reason: `GitHub's main (${read.value.slice(0, 12)}) could not be found in the app's checkout.` };
  return { main };
}

/** A file in a commit's own tree as [mode, object id], null where there is none, undefined where it could not be read. */
function treeEntry(git: Git, commit: string, path: string): [string, string] | null | undefined {
  const listed = git.text(["--literal-pathspecs", "ls-tree", "-r", "-z", "--full-tree", commit, "--", path]);
  if (listed === undefined) return undefined;
  const found = parseEntries(listed).find(({ name }) => name === path);
  return found ? [found.mode, found.id] : null;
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

/**
 * The whole first-parent line from `commit` back to `main`, oldest first, however long; undefined when `main` is not on
 * it or it cannot be read. Main catches up along it in parts of MAX_STEPS (`newestForMain`).
 */
function wholeLine(git: Git, main: string, commit: string): string[] | undefined {
  const listed = git.text(["rev-list", "--first-parent", `${main}..${commit}`]);
  if (listed === undefined) return undefined;
  const steps = listed.split("\n").filter(Boolean);
  if (!steps.every((step) => OBJECT_ID.test(step))) return undefined;
  const oldest = steps.at(-1);
  return !oldest || objectId(git, `${oldest}^1`) === main ? steps.reverse() : undefined;
}

/** A step's merge: the commit it combined (its second parent) and its tree; undefined when either cannot be read. */
function mergeOf(git: Git, step: string): { commit: string; tree: string } | undefined {
  const commit = objectId(git, `${step}^2`);
  const tree = git.text(["rev-parse", "--verify", "--quiet", `${step}^{tree}`])?.trim();
  return commit && tree && OBJECT_ID.test(tree) ? { commit, tree } : undefined;
}

/**
 * Whether a yes covers an effect brought in by `culprits`, the steps since the commit judged from that changed its file
 * (all of them for an effect without a file): every one of them is a merge the yes was given for.
 */
function covers(yes: DoorYes, culprits: readonly string[], merges: (step: string) => { commit: string; tree: string } | undefined, carried: (yes: DoorYes, step: string) => boolean): boolean {
  if (!culprits.length) return false;
  if (yes.steps) return culprits.every((step) => yes.steps!.includes(step));
  return Boolean(yes.merge) && culprits.every((step) => merges(step)?.commit === yes.merge!.commit && (merges(step)?.tree === yes.merge!.tree || carried(yes, step)));
}

/**
 * The steps a held merge's yes carries into at the door (decision 0066, "A yes for one commit"), each worked out here and
 * never taken from what the integration worker stored: a merge the app made itself of the very commit the yes was for,
 * the only one of that commit on the line judged, made within the yes's CARRY_DAYS, and whose effects at the merge (from
 * its first parent to it) are those the person was shown: the same ones, each with the same fingerprint, or, for a rule
 * document, joined only by other merges allowed in the same answer (`joinedByAllowed`). Keyed `step:yes index`.
 */
async function carriedSteps(projectId: string, git: Git, steps: readonly string[], yeses: readonly DoorYes[], merges: (step: string) => { commit: string; tree: string } | undefined): Promise<Set<string>> {
  const found = new Set<string>();
  const candidates = yeses.flatMap((yes, index) => (yes.carry && yes.merge ? steps.filter((step) => merges(step)?.commit === yes.merge!.commit && merges(step)?.tree !== yes.merge!.tree).map((step) => ({ yes, index, step })) : []));
  if (!candidates.length) return found;
  const made = recordedAppMerges(projectId);
  const atMerge = new Map<string, MustAskEffect[] | undefined>();
  for (const { yes, index, step } of candidates) {
    if (!made.has(step) || steps.filter((one) => merges(one)?.commit === yes.merge!.commit).length !== 1) continue;
    const time = Number(git.text(["show", "-s", "--format=%ct", step])?.trim()) * 1000;
    if (!Number.isFinite(time) || time > yes.carry!.until) continue;
    if (!atMerge.has(step)) {
      const parent = objectId(git, `${step}^1`);
      const files = parent ? await readChangedFiles(git.read, parent, step) : undefined;
      atMerge.set(step, files ? [...mustAskEffects(files, ownSecrets()), ...protectedEffects(files, await loadProtectedList())].filter((effect) => takesEffectAtMerge(effect)) : undefined);
    }
    const effects = atMerge.get(step);
    if (!effects) continue;
    const shown = yes.carry!.shown;
    const sameKeys = (one: readonly { key: string }[], other: readonly { key: string }[]) => one.every(({ key }) => other.some((entry) => entry.key === key));
    if (!sameKeys(effects, shown) || !sameKeys(shown, effects)) continue;
    const same = effects.every((effect) => shown.some(({ fingerprint }) => fingerprint === effect.fingerprint) || (effect.path !== undefined && joinedByAllowed(projectId, git, { item: yes.carry!.item, merged: step, commit: yes.merge!.commit, path: effect.path })));
    if (same) found.add(`${step}:${index}`);
  }
  return found;
}

/**
 * The rule documents whose whole-file fingerprint may differ from the one a person was shown, where other merges allowed
 * in the same answer changed them too ("Allow all", decision 0066): Markdown under docs/ and the agents' instruction files
 * at the top. Everything else stays exact: package and lock files, `.npmrc`, git's own files anywhere (`.gitattributes`),
 * Dockerfiles, test setup, scripts, settings under `.claude/`, the mockups.
 */
export function mayJoinAllowed(path: string): boolean {
  const name = path.split("/").pop() ?? "";
  return !name.startsWith(".") && name.endsWith(".md") && !path.split("/").some((part) => part.startsWith(".")) && (path.startsWith("docs/") || path === "AGENTS.md" || path === "CLAUDE.md");
}

/** A regular file's blob in a commit, "" where there is none, undefined where it could not be read or is a link. */
function blobAt(git: Git, commit: string, path: string): string | undefined {
  const entry = treeEntry(git, commit, path);
  if (entry === undefined) return undefined;
  if (entry === null) return "";
  return entry[0] === "100644" || entry[0] === "100755" ? entry[1] : undefined;
}

/**
 * Whether `merged`, a merge of two parents, holds `path` exactly as git combines it from both sides without a conflict.
 * Worked out with `git merge-file`, which reads no attributes, drivers or merge settings, so nothing an agent can write
 * in the checkout changes the answer; the diff algorithm is the one the app merges with (`PINNED_MERGE_CONFIG`).
 */
function cleanlyCombined(git: Git, merged: string, path: string): boolean {
  const ours = objectId(git, `${merged}^1`);
  const theirs = objectId(git, `${merged}^2`);
  if (!ours || !theirs || objectId(git, `${merged}^3`)) return false;
  const bases = git.text(["merge-base", "--all", ours, theirs])?.split("\n").filter(Boolean);
  if (!bases || bases.length !== 1) return false;
  const [base, one, other, now] = [bases[0], ours, theirs, merged].map((commit) => blobAt(git, commit, path));
  if (!base || !one || !other || !now) return false;
  const combined = git.text(["merge-file", "-p", "--diff-algorithm=histogram", "--object-id", one, base, other]);
  return combined !== undefined && git.text(["cat-file", "blob", now]) === combined;
}

/**
 * Whether a rule document of `merged`, the app's merge of a held `commit` that a person allowed in `item` (a day's
 * question), may differ from what the person was shown for that merge ("Allow all", decision 0066): every change to it on
 * rf/integration's first-parent line since the commit the hold was combined with (`held.base`) is a merge the app made of
 * another commit allowed in the same answer, whose part of the question showed a change to this very file, and each of
 * those and `merged` itself holds the file as git combines both sides without a conflict (`cleanlyCombined`). So the
 * person saw each change, git put them together, and the owners review the result. Anything that cannot be read means no.
 */
export function joinedByAllowed(projectId: string, git: Git, at: { item: AttentionItem; merged: string; commit: string; path: string }): boolean {
  if (!mayJoinAllowed(at.path)) return false;
  const decision = at.item.decision;
  const action = decision?.action;
  if (!decision?.answer || action?.type !== "record_only" || action.topic !== "main_door" || !action.groups) return false;
  const allowed = new Set(allowedBy(decision, decision.answer.optionId).map(({ fingerprint }) => fingerprint));
  const base = action.groups.find(({ held }) => held?.commit === at.commit)?.held?.base;
  if (!base || !OBJECT_ID.test(base)) return false;
  const together = new Set(
    action.groups.flatMap(({ held, fingerprints }) => {
      if (!held?.commit || held.commit === at.commit || !fingerprints.length || !fingerprints.every((one) => allowed.has(one))) return [];
      return (decision.mustAsk ?? []).some((effect) => fingerprints.includes(effect.fingerprint) && effect.path === at.path) ? [held.commit] : [];
    })
  );
  if (mergeOf(git, at.merged)?.commit !== at.commit) return false;
  const parent = objectId(git, `${at.merged}^1`);
  if (!parent) return false;
  const listed = git.text(["rev-list", "--first-parent", `--max-count=${MAX_STEPS + 1}`, `${base}..${parent}`]);
  if (listed === undefined) return false;
  const steps = listed.split("\n").filter(Boolean);
  if (steps.length > MAX_STEPS || (steps.length ? objectId(git, `${steps[steps.length - 1]}^1`) : parent) !== base) return false;
  const made = recordedAppMerges(projectId);
  for (const step of steps) {
    const was = blobAt(git, `${step}^1`, at.path);
    const now = blobAt(git, step, at.path);
    if (was === undefined || now === undefined) return false;
    if (was === now) continue;
    if (!made.has(step) || !together.has(mergeOf(git, step)?.commit ?? "") || !cleanlyCombined(git, step, at.path)) return false;
  }
  return cleanlyCombined(git, at.merged, at.path);
}

/** `joinedByAllowed` in the project's shared checkout, for the integration worker. */
export function joinedByAllowedIn(projectId: string, mode: GitRuntimeMode | undefined, at: { item: AttentionItem; merged: string; commit: string; path: string }): boolean {
  try {
    return joinedByAllowed(projectId, gitFor(projectId, mode), at);
  } catch (error) {
    logger.error("could not tell whether a rule document was joined only by allowed work", { projectId, error: serializeError(error) });
    return false;
  }
}

/**
 * The effects of the change between two commits of rf/integration's first-parent line that no yes covers (`covers`): a
 * person's yes in the day's question, or what the owners settled, each for exactly the merges it was given for. Undefined
 * when the change could not be read.
 */
async function openEffects(projectId: string, git: Git, from: string, to: string): Promise<MustAskEffect[] | undefined> {
  try {
    const files = await readChangedFiles(git.read, from, to);
    if (!files) return undefined;
    // Other work of the app runs between files: the door reads long changes.
    const effects = [...(await mustAskEffectsInTurns(files, ownSecrets())), ...protectedEffects(files, await loadProtectedList())];
    const yeses = doorYeses(projectId);
    const matching = (effect: MustAskEffect) => yeses.filter(({ fingerprint }) => fingerprint === effect.fingerprint);
    // A held merge's yes also answers its effect's key where the step it covers is the merge it was given for, exactly
    // or carried (below), so that several merges allowed together, each covered by its own yes, may change one file.
    const byKey = (effect: MustAskEffect) => yeses.filter((yes) => yes.carry?.shown.some(({ key }) => key === effect.key));
    if (!effects.some((effect) => matching(effect).length || byKey(effect).length)) return effects;
    // Every step, however many: a yes counts for exactly the merges it was given for, also over a long way.
    const steps = wholeLine(git, from, to);
    const changed = steps && filesOfSteps(git, steps);
    if (!steps || !changed) return effects;
    const seen = new Map<string, ReturnType<typeof mergeOf>>();
    const merges = (step: string) => (seen.has(step) ? seen.get(step) : seen.set(step, mergeOf(git, step)).get(step));
    const carriedInto = await carriedSteps(projectId, git, steps, yeses, merges);
    const carried = (yes: DoorYes, step: string) => carriedInto.has(`${step}:${yeses.indexOf(yes)}`);
    return effects.filter((effect) => {
      const culprits = steps.filter((step) => (effect.path ? changed.get(step)!.includes(effect.path) : true));
      if (matching(effect).some((yes) => covers(yes, culprits, merges, carried))) return false;
      // Each step that changed the file is a held merge with its own yes, exactly or carried: after each, the file is as
      // a person allowed it, or joined only by other merges allowed in the same answer (`carriedSteps`).
      const keyed = byKey(effect);
      return !(culprits.length && culprits.every((step) => keyed.some((yes) => covers(yes, [step], merges, carried))));
    });
  } catch (error) {
    logger.error("could not read the change at the door to main", { projectId, error: serializeError(error) });
    return undefined;
  }
}

/**
 * What the checkout holds that the app never writes and that could change what git reports, undefined when nothing:
 * - a graft or shallow list (`notice`): the door's reads ignore both (`NO_GRAFTS`), so neither stops main nor ends a yes;
 *   the person is told once, in plain words;
 * - an alternate object store, or what cannot be checked (`stops`): it could lend objects the app never wrote, so main
 *   waits and the person is told once; every yes stays.
 * In the mock mode git is not run at all.
 */
function historyRewrites(projectId: string, deps: { mode?: GitRuntimeMode; git?: Git }): { stops: string } | { notice: string } | undefined {
  if (resolveGitMode(deps.mode) === "mock") return undefined;
  const cwd = projectCheckoutPaths(getSystemSettings().sourceCodeRoot, projectId).sharedRepoPath;
  const found = findMergeOverrides({ projectId, cwd, mode: deps.mode });
  if (!found.ok) return { stops: `The project's checkout could not be checked for rewritten history: ${found.reason}.` };
  const alternates = runGit({ projectId, cwd, args: ["rev-parse", "--git-path", "objects/info/alternates"], mode: deps.mode, timeoutMs: GIT_TIMEOUT_MS });
  if (!alternates.ok) return { stops: "The project's checkout could not be checked for borrowed objects." };
  try {
    const file = lstatSync(resolve(cwd, alternates.value.stdout.replace(/\n$/, "")));
    if (!file.isFile() || file.size > 0) return { stops: "The project's checkout borrows objects from another store, which the app did not write." };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { stops: "The project's checkout could not be checked for borrowed objects." };
  }
  if (found.found.some((path) => /(?:^|\/)(?:info\/grafts|shallow)$/.test(path))) return { notice: "The project's checkout has a graft or shallow list. The door's reads ignore it." };
  return undefined;
}

/** Tells the person once, while it lasts, what `historyRewrites` found; nothing for them to do. */
function noteRewrites(projectId: string, found: { stops: string } | { notice: string }): void {
  const stops = "stops" in found;
  const title = stops ? "Nothing goes live until the project's copy of the code is checked" : "The project's copy of the code holds a file the app ignores";
  logger.warn("the checkout holds what the app never writes", { projectId, stops, reason: stops ? found.stops : found.notice });
  if (listAttentionItems({ projectIds: [projectId], status: "open" }).some((item) => item.title === title)) return;
  createAttentionItem({
    projectId,
    severity: "warning",
    title,
    detail: stops
      ? "The app found something in the project's copy of the code that it did not put there and that could make it read stored work wrongly, or it could not check for that. Until it is gone, nothing goes live. Your answers stay as they are. There is nothing for you to do."
      : "The app found a file in the project's copy of the code that could make older work look different. The app ignores such files, so nothing changes and nothing waits because of it. There is nothing for you to do.",
    recommendation: stops ? "The operator removes what the app did not write from the project's checkout." : "The operator may remove the file from the project's checkout."
  });
}

/** What a yes to a change from `main` to `tip` that could not be read is for: exactly that range. */
/** What the day's question says when the app could not read what waits before main. */
const UNREAD_MAIN_KEY = "unread:main";
/** What the day's question recommends where the app could not read something: never to undo it for that. */
export const UNREAD_RECOMMENDED = "Not now. The app could not read all of it, so it cannot tell what it does, and it tries again by itself. If this stays so, an owner or the administrator can look at the work.";
/**
 * The same where every part that could not be read is a file too busy to read in its allowance (`TOO_BUSY_WHAT`): the
 * app reads it the same way each time, so trying again does not help.
 */
export const TOO_BUSY_RECOMMENDED = "Not now, unless what an owner describes here is enough for you to know what the change does: then allow it. The app could not finish reading one of the files, and it reads that file the same way each time, so trying again does not get it further. An owner or the administrator can look at the work.";
/** The same where what could not be finished includes comparing the changed files with each other (`ACROSS_FILES_KEY`). */
export const TOO_BUSY_ACROSS_RECOMMENDED = "Not now, unless what an owner describes here is enough for you to know what the change does: then allow it. The app could not finish comparing the changed files with each other, and it does that the same way each time, so trying again does not get it further. An owner or the administrator can look at the work.";
/**
 * What could not be read as a whole, so that it is not known which work brought it in: never undone for that, and never
 * said to have come in with the work that changed the same thing.
 */
const UNREAD_WHOLE = new Set([UNREAD_MAIN_KEY, ACROSS_FILES_KEY]);
export const UNREAD_MAIN_WHAT = "The app could not read all of the combined work that waits before going live, so it cannot tell whether it does something that needs you.";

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
  /** A person's "Let the change in after all" given after that no (`markKeptLetIn`): the no no longer counts. */
  letIn?: { at: string };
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
  // A person's "Let in" lifts only a no given before it, and never the no of a stopped session (L2 of the review of fddc1633).
  if (move.no && !(move.no.why !== STOPPED && move.letIn && Date.parse(move.letIn.at) > (Date.parse(move.no.at) || 0))) return move.no;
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
 * A person's "Let the change in after all" about a refused commit of this session (`answerRefusedUndo`): its kept moves
 * whose merge holds that commit no longer count the no written before (`keptNo`), so the door lets them pass and no undo
 * of them is asked for. Read and written in one transaction, as `markKeptNo`.
 */
function markKeptLetIn(projectId: string, sessionId: string, commit: string, at: string, mode?: GitRuntimeMode): void {
  const key = integrationKeptIntentsKey(projectId);
  const git = gitFor(projectId, mode);
  inWriteTransaction(() => {
    let list: unknown;
    try {
      list = JSON.parse(readMetadataValue(key) || "[]");
    } catch {
      return;
    }
    if (!Array.isArray(list)) return;
    const marked = (list as Array<KeptMove | null>).filter((entry) => typeof entry === "object" && entry !== null && entry.sessionId === sessionId && entry.no && entry.no.why !== STOPPED && typeof entry.mergeCommit === "string" && containsSurely(git, entry.mergeCommit, commit));
    for (const entry of marked) entry!.letIn = { at };
    if (marked.length) writeMetadataValue(key, JSON.stringify(list));
  });
}

/**
 * Asks the app's undo (`applyRequestedReverts`, with all its checks) to take exactly one merge out of rf/integration and
 * nothing else (`only`), unless such a request is waiting already or one gave up after its tries on this same `tip` of
 * rf/integration (its `blocked` entry in the last `AUDIT_DEPTH` audit entries). On a tip that moved since one gave up it
 * asks for one more try, with no new notice. `id` names the request where an undo of an owner's no names the decision.
 * True when it asked.
 */
export function askUndo(projectId: string, id: string, merge: string, what: string, tip: string): boolean {
  const requests = readReverts(projectId);
  if (requests.some((request) => request.decisionId === id)) return false;
  const gaveUp = listAutopilotAudit(projectId, AUDIT_DEPTH).filter((entry) => entry.ruleId === REVERTED_RULE && entry.kind === "blocked" && entry.refs?.decisionId === id && typeof entry.refs.tip === "string");
  if (gaveUp.some((entry) => entry.refs!.tip === tip)) return false;
  const again = gaveUp.length ? { tries: MAX_REVERT_TRIES - 1, clashNoticed: true as const } : { tries: 0 };
  writeMetadataValue(revertsKey(projectId), JSON.stringify([...requests, { decisionId: id, files: [], culprits: [merge], fingerprints: [], what: [what], ...again, only: true }]));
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
/**
 * Only the merges recorded as ones the app made itself (`mergeMadeByApp`): what a person's yes carries into, and what may
 * have joined a rule document ("Allow all"). Never an undo, a kept move or an earlier merge of a session queued again.
 */
function recordedAppMerges(projectId: string): Set<string> {
  return new Set(listSessionsForProject(projectId).flatMap(({ integrationState: state }) => (state?.status === "merged" && state.mergeMadeByApp === true && state.mergedCommit ? [state.mergedCommit] : [])));
}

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
 * id that exists, on rf/integration, with `main` on its first-parent line (so the move is a fast-forward and never
 * forced; a line longer than MAX_STEPS is judged whole, or else in parts, below); the checkout borrows no objects from another store (its reads ignore grafts and shallow lists,
 * `NO_GRAFTS`); every step on that line is a merge the app made, a revert it made or a commit it wrote for its own
 * records (`recordCommits`); and every effect on the must-ask list of the change from `main` to it has a yes
 * for exactly the merges that brought it in (`judgeInParts`). Anything that cannot be read or judged means no. It does
 * not look at the checks or GitHub's CI: the caller does. It changes no yes.
 */
export async function mayGoToMain(input: { projectId: string; commit: string; main: string }, deps: { mode?: GitRuntimeMode; git?: Git } = {}): Promise<MainDoorVerdict> {
  return judgeMove(input, deps, true);
}

/** `mayGoToMain`; `wholeFirst` false: a line longer than MAX_STEPS is judged in parts only (the rest after a first part). */
async function judgeMove(input: { projectId: string; commit: string; main: string }, deps: { mode?: GitRuntimeMode; git?: Git }, wholeFirst: boolean): Promise<MainDoorVerdict> {
  const { projectId, commit } = input;
  const no = (reason: string, main?: string): MainDoorVerdict => ({ allowed: false, reasons: [reason], open: [], commit, ...(main ? { main } : {}) });
  try {
    if (!OBJECT_ID.test(commit)) return no("It is not a full commit id.");
    if (typeof input.main !== "string" || !OBJECT_ID.test(input.main)) return no("The commit main is at on GitHub was not given as a full commit id.");
    const git = deps.git ?? gitFor(projectId, deps.mode);
    const main = objectId(git, input.main);
    if (main !== input.main) return no("The commit main is at could not be read in the project's checkout.");
    // First: borrowed objects stop the door, a graft or shallow list only tells; neither ends a yes.
    const rewritten = historyRewrites(projectId, deps);
    if (rewritten) noteRewrites(projectId, rewritten);
    if (rewritten && "stops" in rewritten) return no(rewritten.stops, main);
    if (objectId(git, commit) !== commit) return no("The commit is not in the project's checkout.", main);
    if (commit === main) return { allowed: true, reasons: [], open: [], commit, main };
    const tip = objectId(git, `refs/heads/${INTEGRATION_BRANCH}`);
    if (!tip || (tip !== commit && git.text(["merge-base", "--is-ancestor", commit, tip]) === undefined)) return no(`The commit is not on ${INTEGRATION_BRANCH}.`, main);
    // Work that still waits for a person goes nowhere meanwhile, also inside other work that contains it (decision 0066,
    // "Held work carried in by other work"): held without a yes, kept out, sent back. It stops only what contains it;
    // where git cannot be read, it counts as contained (`holdsWork`).
    const waiting = waitingWork(projectId);
    // Not where an undo of the app took that work out again, which `commit` holds too (`holdsWork`). Nor a refused commit
    // that main has already: holding main back cannot take it out, and an agent has the task to (`undoRefusedOnLine`).
    const holding = waiting.filter((work) => !(work.refused && work.commit && containsSurely(git, main, work.commit)) && holdsWork(projectId, git, commit, work));
    if (holding.length) return no(holding.some((work) => !work.no) ? HOLDS_WAITING : HOLDS_REFUSED, main);
    const line = wholeLine(git, main, commit);
    if (!line) return no("Main is not on the first-parent line of the commit, so moving it would not be a plain fast-forward of combined work.", main);
    if (line.length <= MAX_STEPS) return await judgeLine(projectId, git, main, commit, line);
    // Longer: the whole way at once, the one judgement over every step; or else in parts of MAX_STEPS from main, each as
    // if main were at the end of the part before, as main catches up part by part, all of which must go. So a change at an
    // early step that later work took out again stops nothing (the whole way), and a yes for an early part still lets main
    // catch up (the parts). Neither lets in what main could not reach by the whole judgement or by moves part by part.
    const whole = wholeFirst ? await judgeLine(projectId, git, main, commit, line) : undefined;
    if (whole?.allowed) return whole;
    const end = line[MAX_STEPS - 1]!;
    const first = await judgeMove({ projectId, commit: end, main }, { ...deps, git }, false);
    const parts = first.allowed ? await judgeMove({ projectId, commit, main: end }, { ...deps, git }, false) : first;
    if (parts.allowed) return { ...parts, commit, main };
    // Why not: the first part that may not go, unless what holds it there is out again at `commit` (`outAgain`): then
    // what still holds the whole way.
    return whole && outAgain(parts, whole) ? whole : { ...parts, commit, main };
  } catch (error) {
    logger.error("the door to main could not judge a commit", { projectId, error: serializeError(error) });
    return no(COULD_NOT_JUDGE);
  }
}

/**
 * The one judgement of every step from `main` to `commit` (`steps`, the first-parent line, oldest first): each a merge,
 * revert or records commit the app made, and every effect of the change with a yes (`judgeInParts`).
 */
async function judgeLine(projectId: string, git: Git, main: string, commit: string, steps: readonly string[]): Promise<MainDoorVerdict> {
  const made = madeByApp(projectId, git, steps);
  const records = recordCommits(projectId, git, main, steps, made);
  const strange = steps.filter((step) => !made.has(step) && !records.has(step));
  const reasons = strange.length ? [`${strange.length === 1 ? "A step" : `${strange.length} steps`} since main ${strange.length === 1 ? "is" : "are"} not a merge, revert or records commit the app recorded: ${strange.slice(0, 5).map((step) => step.slice(0, 12)).join(", ")}${strange.length > 5 ? ", …" : ""}.`] : [];
  const judged = await judgeInParts(projectId, git, main, commit, steps);
  if (judged.allowed) return { allowed: reasons.length === 0, reasons, open: [], commit, main };
  if (!judged.open) return { allowed: false, reasons: [...reasons, UNREAD_CHANGE], open: [], commit, main };
  reasons.push(...[...new Set(judged.open.map(({ what }) => redactText(what)))].map((what) => `${WAITS_FOR_YES}${what}`));
  return { allowed: false, reasons, open: judged.open, commit, main };
}

/**
 * Whether what holds a commit in parts (`parts`) is out again in the whole change to it (`whole`): only work held or
 * effects without a yes, none of them left in the whole change. Work held in a part is out where the commit holds none
 * (checked before the line is judged); an effect is out where the whole change has none with its key and file.
 */
function outAgain(parts: MainDoorVerdict, whole: MainDoorVerdict): boolean {
  const held = (reason: string) => reason === HOLDS_REFUSED || reason === HOLDS_WAITING;
  if (!parts.reasons.length || !parts.reasons.every((reason) => held(reason) || reason.startsWith(WAITS_FOR_YES))) return false;
  if (parts.reasons.some((reason) => reason.startsWith(WAITS_FOR_YES)) && !parts.open.length) return false;
  return parts.open.every((effect) => !whole.open.some((other) => other.key === effect.key && other.path === effect.path));
}

/**
 * Whether every effect of the change from `main` to `commit` has a yes, judged in parts: from `main`, or from a commit a
 * day's question judged from, which itself may go there. So a yes still lets main move to the last commit it covers when
 * later work changed the same file, and that later work is asked about alone (decision 0066). `open`: what has no yes,
 * from the newest commit that may go to main; undefined when that could not be read. A part that could not be read passes
 * only with a person's yes to exactly that range.
 */
async function judgeInParts(projectId: string, git: Git, main: string, commit: string, steps: readonly string[]): Promise<{ allowed: boolean; open?: MustAskEffect[] }> {
  const yeses = doorYeses(projectId);
  const unreadAllowed = new Set(yeses.map(({ fingerprint }) => fingerprint));
  // Also the end of a range a person allowed although it could not be read: such a yes counts for exactly that range, so
  // the door reaches its end by it and judges what came after from there.
  const ends = yeses.flatMap(({ fingerprint, from, to }) => (from && to && unreadFingerprint(from, to) === fingerprint ? [to] : []));
  const froms = [...new Set([...yeses.flatMap(({ from }) => (from ? [from] : [])), ...ends])].filter((at) => at !== commit && steps.includes(at)).sort((one, other) => steps.indexOf(one) - steps.indexOf(other));
  const reached = [main];
  let open: MustAskEffect[] | undefined;
  for (const target of [...froms, commit]) {
    for (const [index, at] of [...reached].reverse().entries()) {
      const found = await openEffects(projectId, git, at, target);
      if (target === commit && index === 0) open = found;
      if (found ? !found.length : unreadAllowed.has(unreadFingerprint(at, target))) {
        reached.push(target);
        break;
      }
    }
  }
  return reached.at(-1) === commit ? { allowed: true } : { allowed: false, open };
}

/**
 * `mayGoToMain` with `main` read from GitHub as the daily question reads it, for the operator's command
 * (scripts/main-door.mjs). `commit` absent: rf/integration's tip. A reason, and never "allowed", when GitHub or the
 * branch cannot be read.
 */
export function mayGoToMainNow(projectId: string, commit?: string, deps: { mode?: GitRuntimeMode } = {}): Promise<MainDoorVerdict> {
  return withDoorSeries(() => mayGoToMainNowIn(projectId, commit, deps));
}

async function mayGoToMainNowIn(projectId: string, commit: string | undefined, deps: { mode?: GitRuntimeMode }): Promise<MainDoorVerdict> {
  const git = gitFor(projectId, deps.mode);
  const at = commit ?? objectId(git, `refs/heads/${INTEGRATION_BRANCH}`) ?? "";
  const read = mainOf(projectId, git, deps.mode);
  if ("reason" in read) return { allowed: false, reasons: [`Main on GitHub could not be read: ${read.reason}`], open: [], commit: at };
  return mayGoToMain({ projectId, commit: at, main: read.main }, { ...deps, git });
}

/**
 * Judgements `newestForMain` makes after the tip's: jumps back to before what holds a newer commit, then halves between the
 * newest that may go and the oldest found that may not (enough to find where that changes on a line of 2^MAX_PROBES steps).
 */
const MAX_JUMPS = 4;
const MAX_PROBES = 10;
/** The ends of persons' yeses (`DoorYes.to`) on the line that `newestForMain` judges, newest first. */
const MAX_ENDS = 8;

/**
 * The newest commit on rf/integration's first-parent line that may go to `main` (as read from GitHub, see `mayGoToMain`),
 * as far as at most 1 + MAX_ENDS + MAX_JUMPS + MAX_PROBES judgements find it; undefined when they find none beyond it.
 * Every commit it returns is one `mayGoToMain` allowed; which ones it asks about only decides how far main gets now. First
 * the tip; where that may not go, the ends of persons' yeses on the line, newest first, up to the first that may go (a
 * question covers a range up to its tip, and after a yes to all of it that end may go although later work and the steps
 * before it may not: without this, main stood still with every question answered); then, from the tip, straight to just
 * before the oldest step that brought in what holds it (`goesBefore`), judged once, again for what holds that one; then,
 * between the newest that may go (main, at first) and the oldest found that may not, halves. Each judgement after the
 * first reads little: the door remembers what it read within the run (`withDoorSeries`, lib/must-ask/read.ts,
 * lib/must-ask/effects.ts).
 */
export function newestForMain(projectId: string, main: string, deps: { mode?: GitRuntimeMode; git?: Git } = {}): Promise<MainDoorVerdict | undefined> {
  return withDoorSeries(() => newestIn(projectId, main, deps));
}

async function newestIn(projectId: string, main: string, deps: { mode?: GitRuntimeMode; git?: Git }): Promise<MainDoorVerdict | undefined> {
  const git = deps.git ?? gitFor(projectId, deps.mode);
  const tip = objectId(git, `refs/heads/${INTEGRATION_BRANCH}`);
  const line = main && tip ? wholeLine(git, main, tip) : undefined;
  if (!line?.length) return undefined;
  const judge = async (index: number): Promise<MainDoorVerdict> => ({ ...(await mayGoToMain({ projectId, commit: line[index]!, main }, { ...deps, git })), main });
  let refused = line.length - 1;
  let verdict = await judge(refused);
  if (verdict.allowed) return verdict;
  // -1 is main itself.
  let newest: { index: number; verdict?: MainDoorVerdict } = { index: -1 };
  const ends = [...new Set(doorYeses(projectId).flatMap(({ to }) => (to ? [line.indexOf(to)] : [])))].filter((index) => index >= 0 && index < refused).sort((one, other) => other - one);
  for (const index of ends.slice(0, MAX_ENDS)) {
    const found = await judge(index);
    if (found.allowed) {
      newest = { index, verdict: found };
      break;
    }
  }
  const before = goesBefore(projectId, git, main, line);
  for (let jump = 0; jump < MAX_JUMPS; jump += 1) {
    const index = before(refused, verdict);
    if (index <= newest.index) break;
    verdict = await judge(index);
    if (verdict.allowed) {
      newest = { index, verdict };
      break;
    }
    refused = index;
  }
  for (let probe = 0; probe < MAX_PROBES; probe += 1) {
    const index = Math.floor((newest.index + refused) / 2);
    if (index <= newest.index) break;
    const found = await judge(index);
    if (found.allowed) newest = { index, verdict: found };
    else refused = index;
  }
  return newest.verdict;
}

/**
 * For `newestForMain`: the index on `line` (from `main`, oldest first) just before the oldest step that brought in what
 * holds the commit at `refused`, by `verdict`: a step that is not a merge, revert or records commit the app recorded;
 * the first step that holds work waiting for a person; the first step that changed a file of an effect without a yes.
 * Where none of these says (an effect without a file, a change that could not be read, any other reason), halfway back.
 */
function goesBefore(projectId: string, git: Git, main: string, line: readonly string[]): (refused: number, verdict: MainDoorVerdict) => number {
  const made = madeByApp(projectId, git, line);
  const records = recordCommits(projectId, git, main, line, made);
  const strange = line.findIndex((step) => !made.has(step) && !records.has(step));
  const changed = filesOfSteps(git, line);
  const waiting = waitingWork(projectId).filter((work) => !(work.refused && work.commit && containsSurely(git, main, work.commit)));
  const holds = (index: number) => waiting.some((work) => holdsWork(projectId, git, line[index]!, work));
  return (refused, verdict) => {
    let bound = refused;
    let told = false;
    if (strange >= 0 && strange <= refused) {
      bound = Math.min(bound, strange);
      told = true;
    }
    if (verdict.reasons.some((reason) => reason === HOLDS_WAITING || reason === HOLDS_REFUSED)) {
      told = true;
      // The first step that holds it, as if what holds it stayed in once it came: confirmed by the judgement after.
      if (bound > 0 && holds(bound - 1)) {
        let [low, high] = [0, bound - 1];
        while (low < high) {
          const middle = Math.floor((low + high) / 2);
          if (holds(middle)) high = middle;
          else low = middle + 1;
        }
        bound = low;
      }
    }
    const paths = new Set(verdict.open.flatMap(({ path }) => (path ? [path] : [])));
    if (changed && paths.size && verdict.open.every(({ path }) => path)) {
      const first = line.findIndex((step, index) => index < bound && changed.get(step)!.some((path) => paths.has(path)));
      if (first >= 0) bound = first;
      told = true;
    }
    return told ? bound - 1 : Math.min(bound, Math.ceil(refused / 2)) - 1;
  };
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

/** How long a held merge no owner could look at waits for them before the person is asked anyway (decision 0066). */
export const OWNERS_WAIT_DAYS = 2;

/**
 * Merges held for the owner's yes because their effect would take hold at once (holdForOwner, lib/integration.ts), with
 * the commit they would combine and their result. `waiting`: an owner could not look at it yet (`ownerMissing`), for less
 * than OWNERS_WAIT_DAYS; that owner tries again first.
 */
function heldMerges(projectId: string, now: Date): Array<{ sessionId: string; tree: string; effects: MustAskEffect[]; commit?: string; base?: string; waiting: boolean; unchecked?: true }> {
  return listSessionsForProject(projectId).flatMap((session) => {
    const state = session.integrationState;
    const held = state?.mustAskHeld;
    if (session.status !== "completed" || state?.status !== "awaiting_review" || !state.heldTree || held?.tree !== state.heldTree || !held.effects.length) return [];
    // What the app could not check is no question for a person at first: it checks it again by itself
    // (retryUncheckedHolds). After UNCHECKED_ASK_AFTER failures in a row it is asked, with no yes: only "Send it back" or
    // "Not now" (decision 0066). Work that contains work a person said no to is asked about so at once.
    const refused = held.effects.some(carriesRefused);
    const unchecked = refused || held.effects.some(isUnchecked);
    if (!refused && unchecked && (state.unchecked?.failures ?? 0) < UNCHECKED_ASK_AFTER) return [];
    if (unchecked) return [{ sessionId: session.id, tree: held.tree, effects: held.effects, ...(held.commit ? { commit: held.commit } : {}), ...(held.base ? { base: held.base } : {}), waiting: false, unchecked: true as const }];
    // From the first hold of this commit, whatever the merge result did since: a moving rf/integration does not restart it.
    const first = state.heldSince;
    const since = ownerMissing(held) && first && first.commit === held.commit ? Date.parse(first.since) : Number.NaN;
    return [{ sessionId: session.id, tree: held.tree, effects: held.effects, ...(held.commit ? { commit: held.commit } : {}), ...(held.base ? { base: held.base } : {}), waiting: now.getTime() - since < OWNERS_WAIT_DAYS * 86_400_000 }];
  });
}

/**
 * Whether this account may ask for one more question today (urgent work, decision 0066): a person, once a day, after the
 * day's question was answered. Never the operator's account or a delegate.
 */
export function mayAskMainDoorNow(projectId: string, userId: string, now: Date = new Date()): boolean {
  const day = now.toISOString().slice(0, 10);
  return getUserById(userId)?.kind === "person" && userId !== OPERATOR_USER_ID && answeredOn(projectId, day) && readMetadataValue(mainDoorAskNowKey(projectId)) !== day && !openMainDoorQuestions(projectId).length;
}

/** Everything `askMainDoorNow` may say; the page shows only one of these. */
export const ASK_NOW_SAID = {
  notPerson: "Only a person can ask for this.",
  notNow: "Not now: today's question is still open, has not been asked yet, or you asked once more today already.",
  failed: "The app could not ask now. It asks again tomorrow.",
  asked: "Asked: the question is in your list of decisions.",
  nothing: "Nothing waits for your yes right now."
} as const;

/** A person's "ask me now": the day's question once more, with what waits now. Says what happened, in plain words. */
export async function askMainDoorNow(projectId: string, userId: string, now: Date = new Date(), deps: { mode?: GitRuntimeMode } = {}): Promise<string> {
  if (getUserById(userId)?.kind !== "person" || userId === OPERATOR_USER_ID) return ASK_NOW_SAID.notPerson;
  if (!mayAskMainDoorNow(projectId, userId, now)) return ASK_NOW_SAID.notNow;
  const day = now.toISOString().slice(0, 10);
  writeMetadataValue(mainDoorAskNowKey(projectId), day);
  recordAutopilotEvent({ projectId, ruleId: "must_ask:rules", kind: "automatic", summary: "A person asked for the question about work that waits now", outcome: `Asked by ${userId} on ${day}.`, refs: { userId } });
  try {
    await raiseFor(projectId, now, deps, true);
  } catch (error) {
    logger.error("could not ask about work that waits, on a person's request", { projectId, error: serializeError(error) });
    return ASK_NOW_SAID.failed;
  }
  return openMainDoorQuestions(projectId).length ? ASK_NOW_SAID.asked : ASK_NOW_SAID.nothing;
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

/** One day's question of a project, as one run of the door (`withDoorSeries`). */
function raiseFor(projectId: string, now: Date, deps: { mode?: GitRuntimeMode }, askedNow = false): Promise<void> {
  return withDoorSeries(() => raiseForIn(projectId, now, deps, askedNow));
}

async function raiseForIn(projectId: string, now: Date, deps: { mode?: GitRuntimeMode }, askedNow: boolean): Promise<void> {
  const day = now.toISOString().slice(0, 10);
  if (!getParentRepositoryByProjectId(projectId)) return;
  // No GitHub to read: as before, nothing runs in mock mode.
  if (resolveGitMode(deps.mode) === "mock") return;
  // A held merge whose answer the app is still carrying out is not asked about again meanwhile; after MAX_ANSWER_TRIES it is.
  const unfinished = readUnfinished(projectId).filter((entry) => !entry.gaveUp && stillStands(projectId, entry));
  const all = heldMerges(projectId, now).filter(({ sessionId, tree }) => !unfinished.some((entry) => entry.sessionId === sessionId && entry.tree === tree));
  const held = all.filter(({ waiting }) => !waiting);
  const forOwners = all.length - held.length;
  // A person's "ask me now" (`askMainDoorNow`) is the one more question of the day.
  if (!askedNow && readMetadataValue(dayKey(projectId)) === day) {
    // One question a day: a merge held later joins the day's question while it is open, and waits for the next day's
    // once it was answered. Nothing else is asked again the same day.
    if (answeredOn(projectId, day)) return;
    const asked = new Set(openMainDoorQuestions(projectId).flatMap(({ decision }) => ((decision!.action as MainDoorAction).groups ?? []).flatMap(({ held: one }) => (one ? [`${one.sessionId}:${one.tree}`] : []))));
    if (held.every(({ sessionId, tree }) => asked.has(`${sessionId}:${tree}`))) return;
  }
  const git = gitFor(projectId, deps.mode);
  const combined = objectId(git, `refs/heads/${INTEGRATION_BRANCH}`);
  if (!combined && !all.length) return;
  const read = mainOf(projectId, git, deps.mode);
  // The day is not marked: the next run asks again.
  if ("reason" in read) return noteUnreadMain(projectId, "Today's question about work that waits before main", read.reason);
  const { main } = read;
  // No rf/integration yet: only held merges wait.
  const whole = combined ?? main;
  writeMetadataValue(dayKey(projectId), day);
  // Only what the door does not let go to main yet is asked about (decision 0066): from the newest commit that may go there.
  let from = whole === main ? main : ((await newestForMain(projectId, main, { ...deps, git }))?.commit ?? main);
  // Up to MAX_STEPS steps from there; later ones are asked about once main caught up (`newestForMain`). But never about
  // what is out again at the newest commit: main gets past that only by the whole way (`mayGoToMain`), so then the whole
  // way from there is asked about, and a yes to it counts for exactly the merges it names, however far apart.
  const ahead = whole === from ? [] : wholeLine(git, from, whole);
  let tip = ahead && ahead.length > MAX_STEPS ? ahead[MAX_STEPS - 1]! : whole;
  let open = tip === from ? [] : await openEffects(projectId, git, from, tip);
  if (tip !== whole && open?.length) {
    const atNewest = await openEffects(projectId, git, from, whole);
    if (atNewest && open.some((effect) => !atNewest.some((other) => other.key === effect.key && other.path === effect.path))) {
      tip = whole;
      open = atNewest;
    }
  }
  // Nothing to ask from there, while the door still holds the newest work: a yes covers the work before it, and later
  // work changed the same files, which decision 0066's one rule asks about again and only the whole way from main shows.
  // Once main cannot get there by itself, the whole way from main is asked about, and said so (the last look at 68f567bb).
  let again = false;
  if (from !== main && tip === whole && open && !open.length && cannotReachAlone(projectId, from, now)) {
    const held = await mayGoToMain({ projectId, commit: whole, main }, { ...deps, git });
    const line = wholeLine(git, main, whole);
    if (!held.allowed && held.open.length && held.reasons.every((reason) => reason.startsWith(WAITS_FOR_YES)) && line && line.length <= MAX_STEPS) {
      from = main;
      open = await openEffects(projectId, git, main, whole);
      again = Boolean(open?.length);
    }
  }
  const steps = tip === from ? [] : wholeLine(git, from, tip);
  const files = steps && filesOfSteps(git, steps);
  const unread = !steps || !files || !open;
  const groups = new Map<string, { effects: MustAskEffect[]; culprits: string[]; held?: { sessionId: string; tree: string; commit?: string }; unchecked?: true }>();
  if (unread) {
    // What an open question asks about stays asked: whether it is still there cannot be told now. What could not be read
    // is added, never in its place.
    for (const item of openMainDoorQuestions(projectId)) {
      for (const group of (item.decision!.action as MainDoorAction).groups ?? []) {
        if (group.held || group.unchecked) continue;
        const effects = (item.decision!.mustAsk ?? []).filter(({ key, fingerprint }) => key !== UNREAD_MAIN_KEY && group.fingerprints.includes(fingerprint));
        if (effects.length) groups.set(group.culprits.join(","), { effects, culprits: group.culprits });
      }
    }
    // Which merge brought it in is not known, so nothing is undone for it (`plainPart`).
    groups.set("unread", { culprits: steps ?? [], effects: [{ item: "rules", key: UNREAD_MAIN_KEY, what: UNREAD_MAIN_WHAT, detail: `${INTEGRATION_BRANCH} from ${from.slice(0, 12)} up to ${tip.slice(0, 12)}`, fingerprint: unreadFingerprint(from, tip) }] });
  } else {
    for (const effect of open ?? []) {
      const culprits = steps.filter((step) => (effect.path ? files.get(step)!.includes(effect.path) : true));
      const key = culprits.join(",");
      const group = groups.get(key) ?? { effects: [], culprits };
      group.effects.push(effect);
      groups.set(key, group);
    }
  }
  // Not combined yet: each held merge is a group of its own, after the combined work.
  for (const { sessionId, tree, effects, commit, base, unchecked } of held) groups.set(`held:${sessionId}`, { effects, culprits: [], held: { sessionId, tree, ...(commit ? { commit } : {}), ...(base ? { base } : {}) }, ...(unchecked ? { unchecked } : {}) });
  // An undo the owner asked for comes first: what it is for is not asked about again meanwhile.
  const pending = new Set(readReverts(projectId).flatMap(undoneFingerprints));
  // In the order they were combined, the oldest first.
  const order = (culprits: readonly string[]) => Math.min(...culprits.map((step) => steps?.indexOf(step) ?? -1).filter((at) => at >= 0), Number.MAX_SAFE_INTEGER);
  const asked = [...groups.values()].filter(({ effects }) => !effects.some(({ fingerprint }) => pending.has(fingerprint))).sort((one, other) => order(one.culprits) - order(other.culprits));
  // The most serious first (decision 0066), and among equals in the order they were combined. At most MAX_GROUPS: the
  // rest waits for the next question, so a yes never covers a group the person was not shown.
  const ranked = [...asked].sort((one, other) => groupRank(one.effects) - groupRank(other.effects) || order(one.culprits) - order(other.culprits));
  const shownGroups = ranked.slice(0, MAX_GROUPS);
  const leftOver = ranked.length - shownGroups.length;
  const keys = new Set<string>();
  if (shownGroups.length) {
    // All of it in one question: the merges are part of it, so the same effect brought in again, after an undo, is asked
    // about again, and the same groups after their question was withdrawn or answered make a new question, never none.
    const base = `must-ask:main:${createHash("sha256").update(JSON.stringify(shownGroups.map(({ effects, culprits, held: one }) => [effects.map(({ fingerprint }) => fingerprint).sort(), culprits, ...(one ? [one.sessionId, one.tree, one.commit ?? ""] : [])]))).digest("hex").slice(0, 32)}`;
    const { latest, nextKey } = latestQuestion(projectId, base);
    const key = latest?.status === "open" ? latest.decision!.dedupeKey : nextKey;
    keys.add(key);
    const parts = shownGroups.map(({ effects, culprits, held: one, unchecked }) => {
      if (one) return { effects, culprits, held: one, undo: undefined, later: [], ...(unchecked ? { unchecked } : {}) };
      // What could not be read as a whole is never undone for that: it is not known which work brought in what.
      const found = files && !effects.some(({ key }) => UNREAD_WHOLE.has(key)) ? revertSet(steps!, files, { files: effects.flatMap(({ path }) => (path ? [path] : [])), culprits: effects.some(({ path }) => !path) ? culprits : [] }) : undefined;
      const undo = found?.steps.length ? found : undefined;
      return { effects, culprits, held: undefined, undo, later: undo ? sessionsOf(projectId, undo.steps.filter((step) => !culprits.includes(step))) : [] };
    });
    const several = parts.length > 1;
    // A held merge is undone by sending it back: an agent works on it again.
    const undoable = parts.flatMap((part, index) => (part.undo || part.held ? [index] : []));
    const all = parts.flatMap(({ effects }) => effects);
    const waiting = parts.filter(({ held: one }) => one).length;
    // What the app could not check, and work that contains work the person said no to, is offered no yes (decision 0066):
    // only "Send it back" and "Not now".
    const blocked = parts.flatMap((part, index) => ("unchecked" in part && part.unchecked ? [index] : []));
    const allowable = parts.length - blocked.length;
    const named = blocked.map((index) => index + 1).join(", ");
    const refusedIn = (index: number) => parts[index].effects.some(carriesRefused);
    // Why each part without "Allow" cannot be added, in the person's words: "you said no" only where a person did.
    const why = [...new Set(blocked.map((index) => (refusedIn(index) ? `it contains ${refusedWork(projectId, parts[index])}` : "the app could not check it")))].join(", or ");
    const things = several ? `${parts.length} changes` : "A change";
    // What each answer offered does, and nothing about one that is not offered (f of "One rule for every no").
    const name = (indexes: readonly number[]) => (several ? indexes.map((index) => index + 1).join(", ") : "it");
    const them = (indexes: readonly number[]) => (indexes.length > 1 ? { it: "them", is: "they are" } : { it: "it", is: "it is" });
    const sentHeld = parts.flatMap((part, index) => (part.held && !blocked.includes(index) ? [index] : []));
    const sentRefused = blocked.filter(refusedIn);
    const sentUnchecked = blocked.filter((index) => !refusedIn(index));
    const undone = undoable.filter((index) => !parts[index].held);
    const answersSaid = [
      allowable ? `If you allow ${blocked.length ? "the others" : several ? "all" : "it"}, ${blocked.length || several ? "they" : "it"} ${waiting === parts.length ? `${blocked.length || several ? "are" : "is"} added` : "may go ahead"}; a later change of the same thing asks you again.` : "",
      sentHeld.length ? `If you send ${name(sentHeld)} back, an agent works on ${them(sentHeld).it} again, and ${them(sentHeld).is} asked about again once the owners have looked at ${them(sentHeld).it}.` : "",
      ...sentRefused.map((index) => `If you send ${name([index])} back, ${several ? "" : "it "}${several ? `${index + 1} ` : ""}${SEND_REFUSED[sendRefusedDoes(parts[index])]}.`),
      sentUnchecked.length ? `If you send ${name(sentUnchecked)} back, an agent works on ${them(sentUnchecked).it} again.` : "",
      undone.length ? `If you undo ${name(undone)}, the app takes ${them(undone).it} out by itself. When it cannot do that without also taking out later work, it gives the job to an agent.` : "",
      "Either way there is nothing more for you to do."
    ].filter(Boolean).join(" ");
    const cannot = `${several ? `${named} cannot` : "This cannot"} be added as ${blocked.length > 1 ? "they are" : "it is"}: ${why}.`;
    requestDecision({
      projectId,
      dedupeKey: key,
      title: `Your yes is needed: ${several ? `${parts.length} changes wait` : "a change waits"} before going live`,
      // A question without "Allow" opens with what cannot be added and why; one with it asks about what may be allowed.
      question: !allowable
        ? `${cannot} ${several ? "Nothing of them is" : "Nothing of it is"} added until you answer.`
        : `${things} ${several ? "do" : "does"} something only you may allow.${blocked.length ? ` ${cannot}` : ""} ${waiting === parts.length ? `${several ? "They are" : "It is"} not added to the rest of the work until you answer. Should ${blocked.length ? "the others" : several ? "they" : "it"} be?` : `Nothing of ${several ? "them" : "it"} goes live, and nothing done after ${several ? "them" : "it"} goes live either, until you answer. Should ${blocked.length ? "the others" : several ? "they" : "it"} go ahead?`}`,
      context: [
        again ? ASKED_AGAIN : "",
        ...parts.map((part, index) => plainPart(projectId, git, part, several ? index + 1 : undefined)),
        answersSaid,
        "\"Not now\" changes nothing: everything here keeps waiting, and you are asked again tomorrow.",
        `You are asked once a day, with everything that waits then. What comes after you answered waits for the next day's question${leftOver ? "" : "."}${leftOver ? `. ${leftOver} more ${leftOver === 1 ? "change also waits" : "changes also wait"}, less serious than these; ${leftOver === 1 ? "it is" : "they are"} asked in the next question.` : ""}`,
        forOwners ? waitsForOwners(forOwners) : ""
      ].filter(Boolean).join("\n\n"),
      details: parts.map((part, index) => detailsOfPart(projectId, git, part, index + 1)).join("\n\n"),
      options: [
        ...(!allowable
          ? []
          : blocked.length
            ? [{ id: "allow", label: "Allow the others", description: `All of it but ${named} may go ahead and go live. ${named} keeps waiting, because ${why}. A later change of the same thing asks you again.` }]
            : [{ id: "allow", label: several ? "Allow all" : "Allow it", description: `${several ? "All of it" : "It"} may go ahead and go live. A later change of the same thing asks you again.` }]),
        ...(several
          ? undoable.map((index) => {
              const rest = allowable - (blocked.includes(index) ? 0 : 1);
              const keeps = blocked.filter((other) => other !== index).length ? ` What cannot be allowed yet (${blocked.filter((other) => other !== index).map((other) => other + 1).join(", ")}) keeps waiting.` : "";
              const goes = refusedIn(index) ? `${index + 1} ${SEND_REFUSED[sendRefusedDoes(parts[index])]}` : `${index + 1} goes back to an agent, who works on it again`;
              return parts[index].held
                ? rest
                  ? { id: `undo-${index}`, label: `Send ${index + 1} back, allow the rest`, description: `${goes}; the rest may go ahead.${keeps}` }
                  : { id: `undo-${index}`, label: `Send ${index + 1} back only`, description: `${goes}; the rest keeps waiting.` }
                : { id: `undo-${index}`, label: `Undo ${index + 1} only, allow the rest`, description: `The app takes ${index + 1} out, or gives that job to an agent; the rest may go ahead.${keeps}` };
            })
          : []),
        ...(undoable.length
          ? [
              waiting === parts.length
                ? { id: "revert", label: several ? "Send all back" : "Send it back", description: !sentRefused.length ? `${several ? "They go" : "It goes"} back to an agent, who works on ${several ? "them" : "it"} again. Nothing of ${several ? "them" : "it"} is added.` : several ? `Nothing of them is added. ${parts.map((part, index) => `${index + 1} ${refusedIn(index) ? SEND_REFUSED[sendRefusedDoes(part)] : "goes back to an agent, who works on it again"}.`).join(" ")}` : `It ${SEND_REFUSED[sendRefusedDoes(parts[0]!)]}. Nothing of it is added.` }
                : { id: "revert", label: several ? (undoable.length === parts.length ? "Undo all" : "Undo all that can be undone") : "Undo it", description: `The app takes ${several ? "them" : "it"} out, or gives that job to an agent${waiting ? "; what is not added yet goes back to an agent" : ""}. Nothing of ${several ? "them" : "it"} goes live.` }
            ]
          : []),
        { id: LATER, label: "Not now", description: "Nothing changes. Everything here keeps waiting, and you are asked again tomorrow." }
      ],
      ruleId: mustAskRule(all),
      link: `/projects/${projectId}/autonomy`,
      action: {
        type: "record_only",
        topic: "main_door",
        main,
        from,
        tip,
        day,
        files: [...new Set(all.flatMap(({ path }) => (path ? [path] : [])))],
        culprits: [...new Set(parts.flatMap(({ culprits }) => culprits))],
        groups: parts.map((part) => ({ files: part.held ? [] : [...new Set(part.effects.flatMap(({ path }) => (path ? [path] : [])))], culprits: part.culprits, fingerprints: part.effects.map(({ fingerprint }) => fingerprint), ...(part.held ? { held: part.held } : {}), ...("unchecked" in part && part.unchecked ? { unchecked: true as const } : {}), ...(part.held ? {} : { undoable: Boolean(part.undo) }) }))
      },
      mustAsk: all
    });
  }
  // A question of the separate kind of older code about a merge the day's question now shows: withdrawn only now that the
  // new one is there (decision 0066).
  const shownHeld = new Set(shownGroups.flatMap(({ held: one }) => (one ? [one.sessionId] : [])));
  for (const item of listAttentionItems({ projectIds: [projectId], status: "open" })) {
    const action = item.decision?.action;
    if (action?.type === "integration_review" && !action.noYes && shownHeld.has(action.sessionId)) withdrawDecision(projectId, item.decision!.dedupeKey);
  }
  // Nothing else to ask: the person is told once that a change waits for the owners first.
  if (!shownGroups.length && forOwners && !listAttentionItems({ projectIds: [projectId], status: "open" }).some(({ title }) => title === WAITS_FOR_OWNERS)) {
    createAttentionItem({ projectId, severity: "info", title: WAITS_FOR_OWNERS, detail: waitsForOwners(forOwners) });
  }
  for (const item of openMainDoorQuestions(projectId)) if (!keys.has(item.decision!.dedupeKey)) withdrawDecision(projectId, item.decision!.dedupeKey);
  logger.info("asked about work that waits before main", { projectId, groups: shownGroups.length, leftOver, unread, forOwners });
}

const WAITS_FOR_OWNERS = "A change waits for the owners before you are asked";

/** What the day's question says where it asks the whole way from main again (`cannotReachAlone`). */
export const ASKED_AGAIN = "You allowed this change before, and your answer still counts for it. Later work changed the same file, so the app asks once more about all of it together.";

/**
 * Whether main cannot get to `allowed`, the newest commit the door lets go there, by itself (the last look at 68f567bb):
 * its tests on GitHub were found failed or never run (`ciNever` of main's move, lib/auto-update/main-move.ts), or main's
 * move has not run for a day, or has waited for the same reason for a day. Otherwise main goes there, and the next
 * question starts from there.
 */
function cannotReachAlone(projectId: string, allowed: string, now: Date): boolean {
  let record: { lastAttemptAt?: string; phase?: string; waitingSince?: string; ciNever?: string[] } = {};
  try {
    const parsed = JSON.parse(readMetadataValue(mainMoveKey(projectId)) ?? "{}") as unknown;
    if (parsed && typeof parsed === "object") record = parsed as typeof record;
  } catch {
    // An unreadable record: as if main's move had not run.
  }
  if (Array.isArray(record.ciNever) && record.ciNever.includes(allowed)) return true;
  const ago = (at: string | undefined) => now.getTime() - Date.parse(at ?? "");
  const tried = ago(record.lastAttemptAt);
  if (!(tried < DAY_MS)) return true;
  return record.phase === "waiting" && ago(record.waitingSince) >= DAY_MS;
}
const DAY_MS = 86_400_000;

/** What the person is told about held changes no owner could look at yet. */
const waitsForOwners = (count: number) =>
  `${count === 1 ? "One more change waits" : `${count} more changes wait`} for the owners to look at ${count === 1 ? "it" : "them"} first: not all of them could today. The app asks them again tomorrow, and asks you after that. If they still cannot after ${OWNERS_WAIT_DAYS} days, you are asked anyway, and told which owners could not look.`;

type Part = { effects: MustAskEffect[]; culprits: string[]; later: string[]; held?: { sessionId: string; tree: string; commit?: string }; unchecked?: true; undo?: { steps: readonly string[] } };

/**
 * Whether a person said no to the work a held part contains (`carries_refused`): a refused commit, an open no, or a no
 * carried out by older code for that commit. Otherwise it was kept out for another reason (an agent could not get it, a
 * record of older code), and the person reads "work that was kept out before", never that they said no.
 */
function personRefused(projectId: string, part: Pick<Part, "effects">): boolean {
  return part.effects.some((effect) => {
    const refused = refusedCarried(effect);
    if (!refused) return false;
    const same = (entry: { sessionId: string; commit: string }) => entry.sessionId === refused.sessionId && entry.commit === refused.commit;
    // Only a no whose answerer was a person (`refusedByPerson`): the operator's "Keep it out" is not "you said no".
    return [...readRefused(projectId), ...readHeldNoes(projectId)].some((entry) => same(entry) && refusedByPerson(entry));
  });
}

/**
 * What "Send it back" does to a held part that contains refused work, as `carryOutClaimedNo` (lib/integration.ts) will
 * do it (C6 of the review of f615b42a): done again without that part only for finished work held at the same commit with
 * a task of its own (`redoWithout`); kept out with nothing done again where it has no task; otherwise back to its agent.
 */
function sendRefusedDoes(part: Pick<Part, "held">): keyof typeof SEND_REFUSED {
  const session = part.held ? getSessionById(part.held.sessionId) : undefined;
  if (!session || session.status !== "completed" || !part.held?.commit || session.integrationState?.mustAskHeld?.commit !== part.held.commit) return "agent";
  return (session.dispatchedTaskIds ?? []).some((id) => getImprovementTask(id)) ? "redo" : "kept";
}

const SEND_REFUSED = {
  redo: "is done again without that part",
  kept: "is kept out; it had no task of its own, so nothing is done again by itself",
  agent: "goes back to its agent, and is held again while it still contains that part"
};

/** The words for the refused work a part contains (f of "One rule for every no"). */
const refusedWork = (projectId: string, part: Pick<Part, "effects">) => (personRefused(projectId, part) ? "work you said no to" : "work that was kept out before");

/** What could go wrong, per topic of the list, for a person who does not program. */
const RISKS: Record<MustAskEffect["item"], string> = {
  money: "If this is wrong, the app could spend more money than you want.",
  credentials: "If this is wrong, a password, key or login could be seen or used by someone who should not have it.",
  access: "If this is wrong, people or programs that should not reach the app could reach it.",
  history: "If this is wrong, work stored on GitHub could be overwritten and lost.",
  deletion: "If this is wrong, stored data could be deleted for good.",
  rules: "If this is wrong, the app could do things without asking you that you wanted to decide yourself.",
  audit: "If this is wrong, the app's record of what it did could be incomplete or changed."
};

const UNREAD_RISK = "The app cannot tell what it does, so it could be anything on the list of what you decide yourself.";

function riskOf(effect: MustAskEffect): string {
  if (effect.key.startsWith("unread:")) return UNREAD_RISK;
  const reason = holdReasonKind(effect);
  if (reason) return HOLD_RISKS[reason];
  if (isProtectedEffect(effect) && effect.path) return protectedKind(effect.path).risk;
  return RISKS[effect.item];
}

/** The list of protected files, the must-ask check itself and what cannot be read come first. */
const RULES_OF_RULES = /#(?:GATE_CODE_FILES|diffHardStopPaths|isMockupPath)$/;

function effectRank(effect: MustAskEffect): number {
  if (effect.key.startsWith("unread:")) return 0;
  if (isProtectedEffect(effect) && effect.path) return protectedKind(effect.path).rank;
  if (RULES_OF_RULES.test(effect.key) || effect.path?.startsWith("lib/must-ask/")) return 1;
  if (isHoldReason(effect)) return 2;
  return effect.item === "rules" ? 4 : 3;
}

const groupRank = (effects: readonly MustAskEffect[]) => Math.min(...effects.map(effectRank), 9);

/**
 * One group of the daily question in plain words (decision 0066): what changes, what could go wrong, what the owners
 * think, and what is recommended. Files, commits and sessions are in its details (`detailsOfPart`).
 */
function plainPart(projectId: string, git: Git, part: Part, number: number | undefined): string {
  const refused = part.effects.some(carriesRefused);
  // "Work you said no to" only where the no is a person's (`refusedWork`).
  const said = (text: string) => (refused ? text.replaceAll("work you said no to", refusedWork(projectId, part)) : text);
  // The most serious first here too.
  const effects = [...part.effects].sort((one, other) => effectRank(one) - effectRank(other)).map((effect) => (carriesRefused(effect) ? { ...effect, what: said(effect.what) } : effect));
  const owners = ownersSay(projectId, git, part);
  const unread = effects.some(({ key }) => key.startsWith("unread:"));
  // From what the app knows only: an owner's words never decide it.
  // Never an undo because something was long or could not be read: someone looks, or the app tries again.
  // A comparison across files that used up its allowance is busy in the same way (`ACROSS_FILES_KEY`).
  const busy = effects.filter(({ key }) => key.startsWith("unread:")).every(({ key, what }) => what === TOO_BUSY_WHAT || key === ACROSS_FILES_KEY);
  const busyWords = effects.some(({ key }) => key === ACROSS_FILES_KEY) ? TOO_BUSY_ACROSS_RECOMMENDED : TOO_BUSY_RECOMMENDED;
  const undo = unread ? (busy ? busyWords : UNREAD_RECOMMENDED) : owners.recommended;
  // Held work is not added yet: its undo is "Send it back", as its answer says. A part without "Allow" is never
  // recommended to be allowed: refused work inside is sent back, what could not be checked waits while the app tries again.
  const recommended = part.unchecked ? (refused ? `Send it back. It ${SEND_REFUSED[sendRefusedDoes(part)]}.` : "Not now. The app keeps trying to check it.") : part.held ? undo.replace(/^Undo it\./, "Send it back.") : undo;
  return [
    // The app's own sentence first, so that an owner's words cannot hide what kind of change it is.
    `${number === undefined ? "" : `${number}. `}What changes: ${[...new Set(effects.map(({ what }) => redactText(what)))].join(" ")}${!part.held ? "" : effects.every(isHoldReason) ? " It is not added to the rest of the work yet: it waits for your answer." : " It is not added to the rest of the work yet: it would take effect as soon as it is, so it waits for your answer."}`,
    // A part without "Allow": its own opening, then why, then what each answer does.
    !part.unchecked ? "" : refused ? `This cannot be added as it is. It contains ${refusedWork(projectId, part)}. If you send it back, it ${SEND_REFUSED[sendRefusedDoes(part)]}. "Not now" lets it wait.` : `This cannot be added as it is. The app could not check it, after ${UNCHECKED_ASK_AFTER} tries or more. If you send it back, an agent works on it again. "Not now" lets it wait while the app keeps trying.`,
    waitedSince(projectId, part),
    allowedBefore(projectId, part),
    publishedBefore(projectId, git, part),
    `What it does, as an owner describes it: ${owners.described}`,
    // Every piece of work that changed the same thing since the live version is part of it, and an undo takes it out too.
    part.culprits.length > 1 && part.undo ? `It came in with ${part.culprits.length} pieces of work that changed the same thing; undoing it takes all ${part.culprits.length} out.` : "",
    `What could go wrong: ${[...new Set(effects.map((effect) => said(riskOf(effect))))].join(" ")}`,
    `What the owners think: ${owners.think}`,
    ...heldWords(effects),
    refusedBefore(projectId, effects),
    `Recommended: ${recommended}`
  ].filter(Boolean).join("\n");
}

/** What each reason of a held merge carries in an owner's words, quoted as other owner words are; the rest is in the details. */
function heldWords(effects: readonly MustAskEffect[]): string[] {
  const label = (effect: MustAskEffect): string | undefined => {
    const kind = holdReasonKind(effect);
    if (kind === "unanswered") return "What the owners asked you, not answered yet:";
    if (kind === "kept_out" || kind === "needs_person") return "What the last review asked for:";
    if (kind === "escalated") return `What ${ownerWords(effect.key.slice(`${HOLD_KEY}escalated:`.length), 80) || "an owner"} recommends:`;
    return undefined;
  };
  return effects.flatMap((effect) => {
    const said = label(effect);
    return said && effect.detail ? [`${said}${quoted(ownerWords(effect.detail, OWNER_WORDS_CHARS * 2))}`] : [];
  });
}

/** Since when a held merge has waited for the person, and since when its present version, where that is later. */
function waitedSince(projectId: string, part: Part): string {
  const days = heldDays(projectId, part);
  if (!days) return "";
  return `It has waited for you since ${days.first}${days.since !== days.first ? `; this version of it since ${days.since}` : ""}.`;
}

/**
 * For a held merge a person allowed in an earlier version, whose yes did not carry into this one (`carriedYes`,
 * lib/must-ask/spent.ts): when, and what is different now, in the app's own words.
 */
function allowedBefore(projectId: string, part: Part): string {
  if (!part.held) return "";
  const held = listSessionsForProject(projectId).find(({ id }) => id === part.held!.sessionId)?.integrationState?.mustAskHeld;
  const earlier = held?.tree === part.held.tree && held.commit === part.held.commit ? held.earlier : undefined;
  if (!earlier?.different.length) return "";
  return `You allowed an earlier version of this work on ${earlier.day}. What is different now: ${earlier.different.map((line) => redactText(line)).join(" ")}`;
}

/** The first sentence of an owner's words. */
const firstSentence = (text: string) => /^.*?[.!?](?=\s|$)/.exec(text)?.[0] ?? text;

/** An owner's words on a line of their own, after a fixed mark, so that nothing after them is on their line. */
const quoted = (text: string) => `\n> ${text}`;

/**
 * What the owners said about exactly each piece of work of a group, as stored when its merge was held or made: about the
 * commit combined and the merge's result, and nothing else (decision 0066). Undefined where nothing is stored for exactly that.
 */
function ownersOfPart(projectId: string, git: Git, part: Part): Array<{ sessionId?: string; step?: string; owners?: MergeOwners }> {
  const sessions = listSessionsForProject(projectId);
  if (part.held) {
    const owners = sessions.find(({ id }) => id === part.held!.sessionId)?.integrationState?.mustAskHeld?.owners;
    return [{ sessionId: part.held.sessionId, owners: part.held.commit && owners?.commit === part.held.commit && owners.tree === part.held.tree ? owners : undefined }];
  }
  return part.culprits.map((step) => {
    const session = sessions.find(({ integrationState }) => integrationState?.mergedCommit === step);
    const owners = session?.integrationState?.mergeOwners;
    const merge = owners && mergeOf(git, step);
    return { sessionId: session?.id, step, owners: merge && merge.commit === owners!.commit && merge.tree === owners!.tree ? owners : undefined };
  });
}

/**
 * What the owners said about exactly the work of a group, in plain words, for a person who does not program (decision
 * 0066): one owner's description of the change (Security's, else that of an owner who looked at its file), quoted; who
 * did not agree and why, in one sentence, or that all agreed, or that none looked at this version; and the
 * recommendation that follows from exactly that. The owners' words are quoted only: what they say changes neither the
 * recommendation nor anything else of the question; their verdicts do.
 */
function ownersSay(projectId: string, git: Git, part: Part): { described: string; think: string; recommended: string; allApproved: boolean } {
  const paths = new Set(part.effects.flatMap(({ path }) => (path ? [path] : [])));
  const pieces = ownersOfPart(projectId, git, part);
  const views = pieces.flatMap(({ owners }) => owners?.views ?? []);
  const looked = views.filter(({ otherCommit, decision, summary }) => !otherCommit && decision !== "unavailable" && summary);
  const describer = looked.find(({ security }) => security) ?? looked.find(({ files }) => files?.some((file) => paths.has(file)));
  const described = describer ? `in the words of ${ownerWords(describer.ownerName, 60)}, not checked by the app:${quoted(ownerWords(describer.summary))}` : "No owner has described this change yet.";
  const no = (think: string, why: string) => ({ described, think, recommended: `Undo it. ${why}, and an agent can do it again in a way the owners agree to.`, allApproved: false });
  if (!pieces.length || pieces.some(({ owners }) => !owners || owners.verdict === "not_run" || !owners.views.length)) {
    return { described, think: "No owner has looked at this version.", recommended: "Undo it. No owner has looked at this version; an agent can do it again so that they do.", allApproved: false };
  }
  // A warning that a protection gets weaker comes first, and never leads to "allow" (decision 0066).
  const warned = views.find(({ otherCommit, weakens }) => !otherCommit && weakens);
  if (warned) {
    const name = ownerWords(warned.ownerName, 60);
    return no(`${name} warned that this makes a protection weaker.${warned.decision === "approve" ? "" : ` Its reason, in its own words:${quoted(firstSentence(ownerWords(warned.reason ?? warned.summary)))}`}`, `${name} warned that it makes a protection weaker`);
  }
  const refused = views.find(({ otherCommit, decision }) => !otherCommit && (decision === "request_changes" || decision === "escalate"));
  if (refused) {
    const name = ownerWords(refused.ownerName, 60);
    return no(`${name} did not agree. Its reason, in its own words:${quoted(firstSentence(ownerWords(refused.reason ?? refused.summary)))}`, `${name} did not agree`);
  }
  const missing = views.find(({ otherCommit, decision }) => otherCommit || decision === "unavailable");
  if (missing) return no(`${ownerWords(missing.ownerName, 60)} has not looked at this version.`, "Not every owner has looked at it");
  const partly = views.find(({ notAllShown }) => notAllShown);
  if (partly) return no(`${ownerWords(partly.ownerName, 60)} approved, but was not shown all of it.`, "Not every owner saw all of it");
  if (pieces.some(({ owners }) => owners!.verdict !== "approved")) return no("Not every owner approved this version.", "Not every owner approved it");
  return { described, think: "All owners agreed.", recommended: `Allow it, if the change described above is what you want.${part.held ? " If the work or its result changes before it is added, the owners look again and you are asked again." : ""}`, allApproved: true };
}

/**
 * One sentence when a person already allowed publishing the finished work at exactly the commit a merge of the group
 * combined: that yes was for publishing it, and what is new is that it would go live.
 */
function publishedBefore(projectId: string, git: Git, part: Part): string {
  if (part.held) return "";
  const sessions = listSessionsForProject(projectId);
  const yeses = part.culprits.flatMap((step) => {
    const session = sessions.find(({ integrationState }) => integrationState?.mergedCommit === step);
    const merge = session && mergeOf(git, step);
    const yes = merge && publishedYes(projectId, session!.id, merge.commit);
    return yes ? [yes] : [];
  });
  if (!yeses.length) return "";
  const more = part.effects.some(({ fingerprint }) => !yeses.some(({ fingerprints }) => fingerprints.has(fingerprint)));
  return `You already allowed publishing this work on ${yeses.map(({ day }) => day).sort().at(-1)}; what is new now is that it would go live${more ? ", and it does more than you allowed then" : ""}.`;
}

/**
 * For a held merge: the day the work was first held for the person, whatever its commit, and the day its present commit
 * was, from which the owners' days count (decision 0066). An agent that keeps adding commits is seen by the first.
 */
function heldDays(projectId: string, part: Part): { first: string; since: string } | undefined {
  if (!part.held) return undefined;
  const held = listSessionsForProject(projectId).find(({ id }) => id === part.held!.sessionId)?.integrationState?.heldSince;
  if (!held) return undefined;
  return { first: held.first.slice(0, 10), since: (held.commit === part.held.commit ? held.since : held.first).slice(0, 10) };
}

/** The same group for whoever reads code: files, merges, sessions, and what an undo would touch. */
function detailsOfPart(projectId: string, git: Git, part: Part, number: number): string {
  const files = [...new Set(part.effects.flatMap(({ path }) => (path ? [redactText(path)] : [])))];
  const brought = part.culprits.map((step) => {
    const id = sessionsOf(projectId, [step])[0];
    return id ? `${id} (merge ${step.slice(0, 12)})` : `commit ${step.slice(0, 12)}`;
  });
  const pieces = ownersOfPart(projectId, git, part);
  return [
    `${number}. ${part.effects.map(({ key }) => redactText(key)).join(", ")}`,
    files.length ? `Files: ${files.join(", ")}.` : "",
    ...[...new Set(part.effects.flatMap((effect) => (effect.detail && !isHoldReason(effect) ? [redactText(effect.detail)] : [])))].map((detail) => `Exactly: ${detail}.`),
    // A held merge's reasons carry owners' words: each line quoted on its own, as other owner words here are.
    ...part.effects.flatMap((effect) => (effect.detail && isHoldReason(effect) ? [`${redactText(effect.what)}${effect.detail.split("\n").map((line) => quoted(oneLine(line))).join("")}`] : [])),
    part.held ? `Not combined yet: ${part.held.sessionId}, commit ${part.held.commit?.slice(0, 12) ?? "not recorded"}${part.held.tree.startsWith(NOT_COMBINED) ? ", no merge result: it was not combined" : `, result ${part.held.tree.slice(0, 12)}`}.` : brought.length ? `Brought into ${INTEGRATION_BRANCH} by ${brought.join(", ")}.` : "",
    ownersOn(projectId, part, pieces),
    ...pieces.flatMap(({ sessionId, owners }) => (owners?.views ?? []).map(({ ownerName, decision, summary, reason, files: looked }) => `${oneLine(ownerName)} on ${sessionId ?? "an unrecorded merge"} (${decision}${looked?.length ? `, looked at ${looked.map(oneLine).join(", ")}` : ""}):${quoted(oneLine(summary))}${reason ? `\nWhy:${quoted(oneLine(reason))}` : ""}`)),
    part.later.length ? `Later work changed the same files: ${part.later.join(", ")}. An undo keeps that work: an agent gets the job of taking out only this change.` : ""
  ].filter(Boolean).join("\n");
}

/** An owner's words in the details: whole up to where they were cut when kept, but on one line and redacted. */
function oneLine(text: string): string {
  return redactText(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").replace(QUOTE_MARKS, "").trim();
}

/**
 * What the owners' reviews were of, for whoever reads code: one case per piece of work. The plain words and the
 * recommendation are `ownersSay`'s.
 */
function ownersOn(projectId: string, part: Part, pieces: ReturnType<typeof ownersOfPart>): string {
  const since = (one: Part) => heldDays(projectId, one)?.since;
  if (!pieces.length) return "Owners: no merge the app recorded brought this in.";
  return pieces
    .map(({ sessionId, step, owners }) => {
      const what = part.held ? sessionId : sessionId ? `${sessionId} (merge ${step!.slice(0, 12)})` : `the merge ${step!.slice(0, 12)}, of which the app has no record`;
      if (!owners) return `Owners: no review of exactly the commit and result of ${what} is recorded.`;
      if (owners.verdict === "not_run") return `Owners: none could review ${what}${since(part) ? ` since ${since(part)}` : ""}.`;
      return `Owners: ${owners.verdict === "approved" ? "all approved" : "not all approved"} ${what} at commit ${owners.commit.slice(0, 12)}, result ${owners.tree.slice(0, 12)}: ${owners.views.map(({ ownerName, decision }) => `${oneLine(ownerName)} ${decision}`).join(", ") || "none was asked"}.`;
    })
    .join("\n");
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
  return earlier.length ? `Before: you said no to the same change on ${earlier.at(-1)!.decision!.answer!.answeredAt.slice(0, 10)}. It is still there, or it came back since.` : "";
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
  /** The commit its question judged from: what came before was allowed and is kept. Absent in requests of older code (then main). */
  from?: string;
  tries: number;
  /** The tip of rf/integration its last clash was on (`tries` counts its clashes in total, on whatever tips). */
  clashTip?: string;
  /** Whether the person was told of its clash (`noteClash`); told once, also for a request asked again after it gave up. */
  clashNoticed?: true;
  /** Asked for by the app itself (`askUndo`): exactly the culprits are taken out, never later work with them. */
  only?: true;
  /** Tasks the app gave an agent to take it out, when it could not do so itself without taking out later work. */
  agentTasks?: string[];
  /** When the last of them was given (ISO time). */
  agentSince?: string;
  /** Whether the person was told that main has waited a day for an agent's undo (`noteLongWait`); told once. */
  waitNoticed?: boolean;
  /** Filed for a person's no (`undoForNo`): until it is done, the door refuses what holds its merges (`waitingWork`). */
  noOf?: { sessionId: string; commit: string };
  /** For a no: the person's question about it (`askRefusedUndo`), the steps it named (none where no undo is possible) and the tip then. */
  asked?: { decisionId: string; steps: string[]; tip: string };
  /** For a no: whether the project's checks passed on the undo of these steps on this tip, per set tried (`undoRefusal`). */
  checked?: Array<{ tip: string; steps: string[]; ok: boolean }>;
  /** For the no of a kept merge whose own undo could not be made (`keptNoUndo`): why; the person is asked to let it in. */
  noUndo?: string;
  /**
   * Checks of its undo that failed or could not be run, one after another, and when the last one was (G1 of the review of
   * fddc1633): the next check waits CHECK_RETRY_MS, doubling, at most CHECK_RETRY_MAX_MS (`checkWaits`). A failed result
   * counts only until that wait is over.
   */
  checkTries?: { count: number; at: string };
}

/** The waits after an undo's checks failed or could not be run: an hour, doubling, at most 20 hours, as for work the app could not check. */
const CHECK_RETRY_MS = 3_600_000;
const CHECK_RETRY_MAX_MS = 20 * 3_600_000;

/** When the next check of a request's undo may run (`checkTries`), in milliseconds; NaN for an unreadable time, undefined with no tries. */
function checkRetryAt(request: RevertRequest): number | undefined {
  const tries = request.checkTries;
  return tries ? Date.parse(tries.at) + Math.min(CHECK_RETRY_MS * 2 ** Math.max(0, tries.count - 1), CHECK_RETRY_MAX_MS) : undefined;
}

/** Whether the next check of a request's undo still waits (`checkTries`); an unreadable time waits for nothing. */
function checkWaits(request: RevertRequest, now: number): boolean {
  const at = checkRetryAt(request);
  return at !== undefined && now < at;
}

/**
 * A check of the undo that failed (`couldNotRun` false) or could not be run (a timeout, a failed install, a killed
 * process): counted, and the next waits (`checkWaits`). Where it could not be run UNCHECKED_ASK_AFTER times or more, the
 * usual waiting notice says so; the person is not asked because of it.
 */
function checkTried(projectId: string, request: RevertRequest, now: number, couldNotRun: boolean): RevertRequest {
  const count = (request.checkTries?.count ?? 0) + 1;
  if (couldNotRun && count >= UNCHECKED_ASK_AFTER) noteUndoWaits(projectId, `The project's checks could not be run on the undo (${count} tries so far); the app tries again in a while.`);
  return { ...request, checkTries: { count, at: new Date(now).toISOString() } };
}

/** How often an agent gets the job of one undo before the person is asked again. */
const MAX_AGENT_TASKS = 2;
const OPEN_TASK: ReadonlySet<string> = new Set(["queued", "testing", "approved"]);
/** How long an agent's task holds back another try, at most. */
export const AGENT_DAYS = 3;

/**
 * Whether the agent given the undo is still at it: its task is open, or its work was accepted and is not combined yet.
 * Never longer than AGENT_DAYS, so that an undo whose work is kept out or forgotten is tried again and, failing that,
 * asked about again.
 */
function agentAtWork(request: RevertRequest, now: number): boolean {
  if (!request.agentTasks?.length || !request.agentSince || !(now - Date.parse(request.agentSince) < AGENT_DAYS * 86_400_000)) return false;
  return request.agentTasks.some((id) => {
    const task = getImprovementTask(id);
    if (!task) return false;
    if (OPEN_TASK.has(task.status)) return true;
    return task.status === "deployed" && Boolean(task.dispatchSessionId) && getSessionById(task.dispatchSessionId!)?.integrationState?.status !== "merged";
  });
}

/**
 * Whether what an undo was for is no longer in what waits before main, as when an agent's work took it out: no effect it
 * was for is found from where its question judged from (main, or a commit the door let go there) to the tip, nor any
 * other of the same check and place (the same thing done another way), and every protected file it was for is exactly as
 * there, which is what the rejected change replaced: another version,
 * even one a person allowed once, is not the undo. Not for a change the app could not read, which names no effect that
 * could go away; undefined when that cannot be told.
 */
async function undoneAlready(projectId: string, git: Git, request: RevertRequest, main: string): Promise<boolean | undefined> {
  const fingerprints = undoneFingerprints(request);
  const effects = getAttentionItem(request.decisionId)?.decision?.mustAsk;
  if (!fingerprints.length || !effects || effects.some(({ key, fingerprint }) => key.startsWith("unread:") && fingerprints.includes(fingerprint))) return undefined;
  const tip = objectId(git, `refs/heads/${INTEGRATION_BRANCH}`);
  if (!tip) return undefined;
  // From where its question judged: what came before was allowed.
  const onLine = (from: string) => (from === main || git.text(["merge-base", "--is-ancestor", main, from]) !== undefined) && git.text(["merge-base", "--is-ancestor", from, tip]) !== undefined;
  const base = request.from && onLine(request.from) ? request.from : main;
  const open = tip === base ? [] : await openEffects(projectId, git, base, tip);
  if (!open) return undefined;
  const mine = effects.filter(({ fingerprint }) => fingerprints.includes(fingerprint));
  const keys = new Set(mine.map(({ key }) => key));
  if (open.some(({ fingerprint, key }) => fingerprints.includes(fingerprint) || keys.has(key))) return false;
  const files = [...new Set(mine.flatMap((effect) => (isProtectedEffect(effect) && effect.path ? [effect.path] : [])))];
  if (!files.length) return true;
  const differs = git.text(["--literal-pathspecs", "diff-tree", "-r", "-z", "--no-renames", "--name-only", base, tip, "--", ...files]);
  return differs === undefined ? undefined : !differs.split("\0").some(Boolean);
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

/**
 * The effects that an undo a person asked for is under way for (`readReverts`), by fingerprint: the app's own or an
 * agent's. An undo that gives up leaves the list (`handToAgent`, `noteGaveUp`, `noteRestsBoth`), so what it was for is
 * no longer among these.
 */
export function effectsBeingUndone(projectId: string): Set<string> {
  return new Set(readReverts(projectId).flatMap(undoneFingerprints));
}

/**
 * A held merge's part of an answer to the day's question that could not be carried out yet: let it be combined
 * (`allow`), or send it back to an agent. Tried again by the integration worker from the stored answer, for exactly that
 * merge; a send-back not carried out yet stops that work at the merge and at the door to main meanwhile. `gaveUp`: tried
 * MAX_ANSWER_TRIES times; the person was told, and the merge is in the next day's question again.
 */
interface UnfinishedAnswer {
  decisionId: string;
  group: number;
  sessionId: string;
  tree: string;
  commit?: string;
  choice: "allow" | "send_back";
  tries: number;
  gaveUp?: true;
}

/** How often a part of an answer is tried, the first time included, before the person is told and asked again. */
export const MAX_ANSWER_TRIES = 3;

const sameWork = (one: Pick<UnfinishedAnswer, "decisionId" | "group">, other: Pick<UnfinishedAnswer, "decisionId" | "group">) => one.decisionId === other.decisionId && one.group === other.group;

function readUnfinished(projectId: string): UnfinishedAnswer[] {
  try {
    const value = JSON.parse(readMetadataValue(mainDoorUnfinishedKey(projectId)) ?? "[]") as unknown;
    return Array.isArray(value) ? (value as UnfinishedAnswer[]) : [];
  } catch {
    return [];
  }
}

function writeUnfinished(projectId: string, entries: readonly UnfinishedAnswer[]): void {
  writeMetadataValue(mainDoorUnfinishedKey(projectId), JSON.stringify(entries));
}

/** The groups an option of the day's question sends back or undoes; undefined for an option that is not one of them. */
function chosenGroups(optionId: string, count: number): number[] | undefined {
  const one = /^undo-(0|[1-9]\d{0,3})$/.exec(optionId);
  return optionId === "allow" ? [] : one ? [Number(one[1])] : optionId === "revert" ? [...Array(count).keys()] : undefined;
}

/**
 * Whether an unfinished part still stands: its question's stored answer says exactly this for exactly this merge, no later
 * answered question shows that work, no later yes of a person ended a no of it at that commit, and the work is still that
 * commit, held or queued, not combined.
 */
function stillStands(projectId: string, entry: UnfinishedAnswer): boolean {
  const item = getAttentionItem(entry.decisionId);
  const action = item?.decision?.action;
  const answer = item?.decision?.answer;
  if (item?.status !== "answered" || !answer || action?.type !== "record_only" || action.topic !== "main_door" || !action.groups) return false;
  const held = action.groups[entry.group]?.held;
  const chosen = chosenGroups(answer.optionId, action.groups.length);
  if (!held || !chosen || held.sessionId !== entry.sessionId || held.tree !== entry.tree || held.commit !== entry.commit) return false;
  if ((chosen.includes(entry.group) ? "send_back" : "allow") !== entry.choice) return false;
  const later = listAttentionItems({ projectIds: [projectId], status: "answered" }).some(({ id, decision }) => {
    const other = decision?.action;
    return id !== item.id && other?.type === "record_only" && other.topic === "main_door" && (decision!.answer?.answeredAt ?? "") > answer.answeredAt && chosenGroups(decision!.answer!.optionId, other.groups?.length ?? 0) !== undefined && (other.groups ?? []).some(({ held: one }) => one?.sessionId === entry.sessionId);
  });
  if (later) return false;
  // A person's yes to that work given after this answer, by Allow of its own question or by accepting it (`endForYes`),
  // ends a send-back too (L-a of the review of dca3858e); a part of older code without its commit is not matched.
  if (entry.commit && endedSince(projectId, entry.sessionId, entry.commit, answer.answeredAt)) return false;
  const session = getSessionById(entry.sessionId);
  const state = session?.integrationState;
  if (session?.status !== "completed" || !state || (entry.commit && state.mustAskHeld?.commit !== entry.commit)) return false;
  return state.status === "queued" || state.status === "merging" || (state.status === "awaiting_review" && state.heldTree === entry.tree);
}

/** What became of a no whose commit may be in already (`undoForNo`). `step`: the step of rf/integration that brought it in. */
export type NoUndo = { filed: true; said: string; step?: string; carrier?: string } | { filed: false; why: "not_in" | "unknown" };

/** What a person reads when a no is carried out by an undo, or by a task where the work is live already. */
export const NO_UNDO_SAID = {
  undo: "It had been added meanwhile, so the app takes it out again, as with Undo; where later work changed the same files, you are asked first whether that work may come out with it. Nothing of it goes live meanwhile.",
  live: "This is live already. The app has asked an agent to take it out again.",
  restsLive: "This is live already, and taking it out would bring back another refused change, so the app does not take it out by itself, and finished work keeps going live. You are asked once whether to let it in after all. To keep it out, ask for a new change that takes it out without bringing the other one back; the operator is told.",
  byHand: "Kept out. It had been added by a change the app did not make, and that change does not go live. You are asked whether to let it in after all."
};

/**
 * A no whose commit is in already (decision 0066, "One rule for every no"): in rf/integration, the step on its
 * first-parent line that brought it in, also inside a newer commit of the same or another session, is found. Where that
 * step is live on main already, an agent gets the task to take exactly this change out (`handToAgent`), and the person
 * reads so. Where it is the app's own merge, an undo of exactly that merge is filed as with "Undo", and the door refuses
 * what holds it until the undo is done (`noOf`, `waitingWork`). Where it is no merge of the app, the door refuses that
 * step anyway as one the app did not make. Not in: nothing is filed. Where git or main on GitHub cannot be read, nothing
 * is filed and the no stays open.
 */
export function undoForNo(projectId: string, no: HeldNo, mode?: GitRuntimeMode): NoUndo {
  const done = fileUndoForNo(projectId, no, mode);
  // Filed once for that step, by the job or by `undoRefusedOnLine`: not filed again for it once given up. Another
  // session's merge it takes out whole is told only once the undo stands (`undoRefusedOnLine`, `takeOutCarrier`).
  if (done.filed && done.step) updateRefused(projectId, no, { undoFiled: { step: done.step, at: new Date().toISOString(), ...(done.carrier ? { carrier: done.carrier } : {}) } });
  return done;
}

function fileUndoForNo(projectId: string, no: HeldNo, mode?: GitRuntimeMode): NoUndo {
  const git = gitFor(projectId, mode);
  const tip = objectId(git, `refs/heads/${INTEGRATION_BRANCH}`);
  if (!tip || !OBJECT_ID.test(no.commit)) return { filed: false, why: "unknown" };
  if (!containsSurely(git, tip, no.commit)) return { filed: false, why: git.text(["merge-base", tip, no.commit]) === undefined && !goneFromWholeHistory(git, tip, no.commit) ? "unknown" : "not_in" };
  const found = stepThatBrought(git, tip, no.commit);
  if (!found) return { filed: false, why: "unknown" };
  const step = found.line[found.index]!;
  // Every path of that step: only the undo of the whole step is exact, and the door counts only such an undo (`undoneOnLine`).
  const listed = git.text(["diff", "--name-only", "--no-renames", `${step}^1`, step]);
  if (listed === undefined) return { filed: false, why: "unknown" };
  const files = listed.split("\n").filter(Boolean);
  // Brought in by another session's merge (rule 2): the undo takes out that whole merge, the only exact undo.
  const carrier = sessionsOf(projectId, [step]).find((sessionId) => sessionId !== no.sessionId);
  const requests = readReverts(projectId);
  // An undo of that whole step is asked for already: by an answer, or by the app for a merge it kept after a stop, which
  // a person's no ends (`markKeptNo`, `askUndo`) and the door counts until that undo stands (`keptMoves`). A narrower one
  // (a group's files only) does not count: it does not stop the whole one from being filed.
  const whole = (entry: RevertRequest) => entry.culprits.includes(step) && files.every((file) => entry.files.includes(file));
  // One asked for by an answer becomes the no's own, so that only the app's exact undo or the person's answer ends it,
  // never an agent's (`undoRefusal`).
  if (requests.some((entry) => whole(entry) && !entry.noOf)) writeMetadataValue(revertsKey(projectId), JSON.stringify(requests.map((entry) => (whole(entry) && !entry.noOf ? { ...entry, noOf: { sessionId: no.sessionId, commit: no.commit } } : entry))));
  if (requests.some(whole) || readKeptMoves(projectId).some((move) => move.mergeCommit === step && keptNo(move))) return { filed: true, said: carrier ? `${NO_UNDO_SAID.undo} ${CARRIER_BEING_TAKEN_OUT}` : NO_UNDO_SAID.undo, step, ...(carrier ? { carrier } : {}) };
  const main = mainOnGitHub(projectId, mode);
  if (!main) return { filed: false, why: "unknown" };
  const id = `person-no:${no.sessionId}:${no.commit}`;
  const group = no.undo?.group ?? 0;
  // A narrower request of the same question and group keeps its own id; this one gets the no's own.
  const decisionId = no.decisionId && !requests.some((entry) => entry.decisionId === no.decisionId && (entry.group ?? 0) === group) ? no.decisionId : id;
  const request: RevertRequest = { decisionId, group, files: files.length ? files : (no.undo?.files ?? []), culprits: [step], fingerprints: no.undo?.fingerprints ?? [], what: no.undo?.what.length ? no.undo.what : ["A change you said no to."], tries: 0, ...(no.undo?.from ? { from: no.undo.from } : {}) };
  // Live already: an agent takes exactly this change out the usual way (a task, as for an undo the app cannot make);
  // never where its merge would bring back a change a "Yes, the change stays out" keeps out (U1 of the review of
  // dbd3165b): the person is asked instead, and the operator told.
  if (containsSurely(git, main, no.commit)) {
    const touched = touchedRests(projectId, git, tip, [step], new Map([[step, files]]));
    if (touched === undefined) return { filed: false, why: "unknown" };
    if (touched.length) {
      const refusal = readRefused(projectId).find((entry) => entry.sessionId === no.sessionId && entry.commit === no.commit);
      if (!refusal) return { filed: false, why: "unknown" };
      askNoUndo(projectId, refusal, { ...request, decisionId: id }, NO_UNDO_WHY.restsBoth, tip, undefined, true);
      return { filed: true, said: NO_UNDO_SAID.restsLive, step };
    }
    const handed = handToAgent(projectId, { ...request, decisionId: id }, "It is live on main already.", true);
    return handed?.agentTasks?.length ? { filed: true, said: NO_UNDO_SAID.live, step } : { filed: false, why: "unknown" };
  }
  if (!madeByApp(projectId, git, [step]).has(step)) {
    logger.warn("a change a person said no to came in with a step the app did not make; the door refuses that step", { projectId, sessionId: no.sessionId, step });
    // Filed all the same, so that the person is asked whether to let it in (`undoRefusal` finds no undo there).
    if (!requests.some((entry) => entry.noOf?.sessionId === no.sessionId && entry.noOf.commit === no.commit)) writeMetadataValue(revertsKey(projectId), JSON.stringify([...requests, { ...request, noOf: { sessionId: no.sessionId, commit: no.commit } }]));
    return { filed: true, said: NO_UNDO_SAID.byHand, step };
  }
  // Never silently (rule 2): the person reads that other work is being taken out with it; that work's record, its task
  // and the notice change only once the undo stands (`takeOutCarrier`, from `undoRefusedOnLine`).
  if (!requests.some((entry) => entry.decisionId === request.decisionId && (entry.group ?? 0) === request.group)) {
    writeMetadataValue(revertsKey(projectId), JSON.stringify([...requests, { ...request, ...(carrier ? { what: [...request.what, CARRIER_COMES_OUT] } : {}), noOf: { sessionId: no.sessionId, commit: no.commit } }]));
  }
  if (carrier) return { filed: true, said: `${NO_UNDO_SAID.undo} ${CARRIER_BEING_TAKEN_OUT}`, step, carrier };
  return { filed: true, said: NO_UNDO_SAID.undo, step };
}

/** What an undo of another session's whole merge says it also takes out (rule 2 of "One rule for every no"). */
const CARRIER_COMES_OUT = "Other finished work that brought it in comes out with it, and is done again without it.";
/** What the person reads of that other work while the undo is filed and does not stand yet. */
export const CARRIER_BEING_TAKEN_OUT = "It had come in with other finished work, which is being taken out with it.";

/** What a person reads of a yes after the app's undo took a part out (rule 3): git does not add a commit it holds again. */
export const PART_STAYS_OUT = "The part the app took out again stays out until it is done again.";

/** What a person reads where work that contains work they said no to is kept out and done again without that part. */
export const REDO_SAID = {
  filed: "It is done again without the part you said no to.",
  none: "It is kept out. It had no task of its own, so nothing is done again by itself."
};

/**
 * Files a new task for a session's work that brought in work a person said no to (decision 0066, rule 2 and "Send it
 * back" for such work): the title and text of the session's own tasks, done again from the current shared version, the
 * earlier work's branch named so that its own commits may be taken over, and the refused session's commits not to come
 * along. Its old tasks end as replaced by it (`closedAsFixedByTaskId`). Undefined where the session has no task, or the
 * task could not be made. Asks for no change of any branch's history.
 */
export function redoWithout(projectId: string, sessionId: string, refused: { sessionId: string; commit: string }, fromGoal = false): string | undefined {
  const session = getSessionById(sessionId);
  const tasks = (session?.dispatchedTaskIds ?? []).flatMap((id) => {
    const task = getImprovementTask(id);
    return task ? [task] : [];
  });
  // Work that only changed the same files as the refused change, with no task of its own: filed anew from its goal.
  const goal = fromGoal && !tasks.length ? redactText(session?.initialPrompt.trim() ?? "") : "";
  if (!session || (!tasks.length && !goal)) return undefined;
  const task = createImprovementTaskFromPlaybook({
    projectId,
    title: `Do again without work that was said no to: ${(tasks.length ? redactText(tasks[0]!.description) : workTitle(sessionId)).slice(0, 160)}`,
    detail: [
      `This task is to be done again, from the current shared version of the project (${INTEGRATION_BRANCH}).`,
      `The earlier work on it is on branch ${handBackBranch(session)} (session ${sessionId}); its own commits may be taken over from there.`,
      `The commits of session ${refused.sessionId} (up to ${refused.commit.slice(0, 12)}) must not come along, nor any of their changes: a person said no to them.`,
      "",
      tasks.length ? "The task as it was:" : "The goal of that work as it was:",
      ...(tasks.length ? tasks.flatMap((one) => [`- ${redactText(one.description)}`, redactText(one.reflectionText)]) : [goal])
    ].join("\n"),
    recommendation: tasks.length ? tasks.map((one) => redactText(one.proposedChange)).join("\n\n") : goal,
    reviewKey: `redo-without:${sessionId}:${refused.commit}`,
    labels: ["redo"],
    triageKept: true,
    sourceSessionId: "app"
  });
  if (!task) return undefined;
  for (const old of tasks) {
    if (old.id === task.id) continue;
    updateImprovementTaskStatus(old.id, "rejected");
    patchImprovementTask(old.id, { closedAsFixedByTaskId: task.id });
  }
  logger.info("work that brought in work a person said no to is done again without it", { projectId, sessionId, refusedSessionId: refused.sessionId, taskId: task.id });
  return task.id;
}

/** Whether a session's work can be filed anew by itself (`redoWithout`): it has a task, or a goal of its own. */
function canRedo(sessionId: string): boolean {
  const session = getSessionById(sessionId);
  return Boolean(session && ((session.dispatchedTaskIds ?? []).some((id) => getImprovementTask(id)) || session.initialPrompt.trim()));
}

/**
 * Rule 2: another session's merge brought in a commit a person said no to, and the undo takes out that whole merge. Its
 * record says so, its work is filed anew without the refused part (`redoWithout`), and the person is told once which
 * other work comes out with it. What the person reads, in plain words. `sameFiles`: work that did not bring it in but
 * changed the same files, taken out with it on the person's answer (`undoRefusal`), filed anew also from its goal.
 */
function takeOutCarrier(projectId: string, carrierId: string, no: Pick<RefusedCommit, "sessionId" | "commit" | "by" | "at">, sameFiles: boolean | "checks" | "unseen" = false): void {
  const carrier = getSessionById(carrierId);
  const state = carrier?.integrationState;
  if (!carrier || !state || state.takenOut?.refused.commit === no.commit) return;
  const person = refusedByPerson(no);
  const taskId = redoWithout(projectId, carrierId, no, Boolean(sameFiles));
  const title = (carrier.dispatchedTaskIds ?? []).map((id) => getImprovementTask(id)?.description).find(Boolean) ?? (sameFiles ? workTitle(carrierId) : undefined);
  const refusedPart = person ? "work you said no to" : "work that was kept out";
  if (sameFiles) {
    // Why it came out, true for each piece of work (the review of fddc1633): the same files, or a narrower take-out that failed.
    const because = sameFiles === "checks" ? "taking out less did not pass the project's checks" : sameFiles === "unseen" ? "taking out less could not be done" : "it changed the same files";
    patchSession(carrierId, { integrationState: { ...state, message: `Taken out of ${INTEGRATION_BRANCH} again, together with a change that was refused, because ${because}.${taskId ? " It is done again without that change." : " It could not be filed anew by itself."}`, takenOut: { at: new Date().toISOString(), refused: { sessionId: no.sessionId, commit: no.commit }, ...(taskId ? { taskId } : {}) } } });
    noteOnce(projectId, `taken-out/${carrierId}/${no.commit}`, {
      title: `Other work came out with ${refusedPart}`,
      detail: `Finished work${title ? ` ("${redactText(title).slice(0, 160)}")` : ""} ${sameFiles === true ? `changed the same files as ${refusedPart}, and was taken out together with it` : `was taken out together with ${refusedPart}, because ${because}`}, as you answered. Nothing of either goes live. ${taskId ? "The other work is done again without that change." : "The other work could not be filed anew by itself."} There is nothing for you to do.\n\nDetails: session ${carrierId}, taken out with commit ${no.commit.slice(0, 12)} of session ${no.sessionId}.`
    });
    return;
  }
  patchSession(carrierId, { integrationState: { ...state, message: `Taken out of ${INTEGRATION_BRANCH} again: it brought in work ${person ? "a person said no to" : "that was kept out"}.${taskId ? " It is done again without that part." : ""}`, takenOut: { at: new Date().toISOString(), refused: { sessionId: no.sessionId, commit: no.commit }, ...(taskId ? { taskId } : {}) } } });
  noteOnce(projectId, `taken-out/${carrierId}/${no.commit}`, {
    title: `Other work came out with ${refusedPart}`,
    detail: `${person ? "Work you said no to" : "Work that was kept out"} had been added inside other finished work${title ? ` ("${redactText(title).slice(0, 160)}")` : ""}. The app has taken that whole piece of work out again, as with Undo, because only so does exactly that part come out. Nothing of either goes live. ${taskId ? "The other work is done again without that part." : "The other work had no task of its own, so nothing is done again by itself."} There is nothing for you to do.\n\nDetails: session ${carrierId} brought in commit ${no.commit.slice(0, 12)} of session ${no.sessionId}.`
  });
}

/**
 * Rule 1 and b) of "One rule for every no" (decision 0066): a refused commit found on rf/integration's line, however it
 * came in (by a merge, by the door, after a no carried out as "Keep it out"), gets an undo of the step that brought it in
 * filed once (`undoForNo`), unless its job is still open (that carries it out) or the app's undo stands already
 * (`undoneOnLine`). Where that step is not the app's own merge, the door refuses it and its usual notice goes out; where
 * it is live, an agent gets the task. Runs inside the integration worker, after the open jobs.
 */
export function undoRefusedOnLine(projectId: string, mode?: GitRuntimeMode): void {
  const refused = readRefused(projectId);
  if (!refused.length) return;
  const git = gitFor(projectId, mode);
  const tip = objectId(git, `refs/heads/${INTEGRATION_BRANCH}`);
  if (!tip) return;
  const jobs = readHeldNoes(projectId);
  for (const found of refused) {
    if (jobs.some((job) => job.sessionId === found.sessionId && job.commit === found.commit)) continue;
    const refusal = { ...found };
    // The refused content is back where a "Yes, the change stays out" rests (U1 to U3 of the review of dbd3165b): the
    // refusal lives again and goes the usual way of a refused change.
    if (refusal.undoneBy && refusal.restsOn && restBack(git, tip, refusal.restsOn) === true) {
      updateRefused(projectId, refusal, { undoneBy: undefined, restsOn: undefined });
      delete refusal.undoneBy;
      delete refusal.restsOn;
      recordAutopilotEvent({ projectId, ruleId: REVERTED_RULE, kind: "automatic", summary: "A refused change came back after a person said it stays out; it is refused again", outcome: `Session ${refusal.sessionId}, commit ${refusal.commit.slice(0, 12)}, back at ${tip.slice(0, 12)}.`, refs: { commit: tip } });
      logger.warn("refused content came back where a person said it stays out; the refusal lives again", { projectId, sessionId: refusal.sessionId });
    }
    // The app's undo stands: kept on the refusal (C1), and only now is another session's merge it took out whole told.
    if (!refusal.undoneBy && refusal.undoFiled && containsSurely(git, tip, refusal.commit)) {
      const undo = undoOnLine(projectId, git, tip, refusal.commit);
      if (undo) {
        refusal.undoneBy = undo;
        updateRefused(projectId, refusal, { undoneBy: undo });
      }
    }
    if (refusal.undoneBy) {
      if (refusal.undoFiled?.carrier) takeOutCarrier(projectId, refusal.undoFiled.carrier, refusal);
      for (const other of refusal.undoFiled?.carriers ?? []) if (other !== refusal.undoFiled?.carrier) takeOutCarrier(projectId, other, refusal, refusal.undoFiled?.widened?.sessions.includes(other) ? refusal.undoFiled.widened.why : true);
      continue;
    }
    if (!containsSurely(git, tip, refusal.commit) || undoneOnLine(projectId, git, tip, refusal.commit)) continue;
    try {
      const filed = undoForNo(projectId, { sessionId: refusal.sessionId, commit: refusal.commit, decisionId: refusal.decisionId, at: refusal.at }, mode);
      if (filed.filed && filed.step) {
        logger.info("work a person said no to was found on the integration branch; its undo is filed", { projectId, sessionId: refusal.sessionId, step: filed.step });
      }
    } catch (error) {
      logger.error("could not file the undo of work a person said no to", { projectId, sessionId: refusal.sessionId, error: serializeError(error) });
    }
  }
}

/**
 * Whether the undo of a refused change is left after the undos of a run (E2 of the review of f6e5482f): then the run
 * combines no work and writes no records commit, so that the tip, the set, the person's question and the checks stay the
 * same until the person answers. It ends by itself once the undo lands, the change is let in, or the refusal ends.
 */
export function refusedUndoWaits(projectId: string): boolean {
  return readReverts(projectId).some((request) => request.noOf);
}

const requestOf = (projectId: string, refusal: Pick<RefusedCommit, "sessionId" | "commit">) => readReverts(projectId).find((entry) => entry.noOf?.sessionId === refusal.sessionId && entry.noOf.commit === refusal.commit);

const sameSteps = (one: readonly string[] | undefined, other: readonly string[]) => Boolean(one) && one!.length === other.length && one!.every((step, index) => step === other[index]);

/** Why the app cannot take refused work out by itself (`refusalSet`), in plain words. */
const NO_UNDO_WHY = {
  notMade: "a change on the shared version of the project was not made by the app, so the app cannot tell what taking it out would take with it",
  live: "taking it out exactly would bring back work that was taken out before and is live already",
  unseen: "taking it out would put a file that takes effect at once at a version that was never there",
  checks: "taking it out, alone or with all the work since it, would leave a version of the project that does not pass the project's checks",
  nothing: "its files are already as they were before it, for instance because later work put them back or brought the same content in, so there is nothing left for the app to take out",
  restsBoth: "taking it out would bring back another refused change, and the app could not take out both together"
} as const;

/**
 * The steps an exact undo of a refused step takes out (decision 0066, "One rule for every no", the lead operator session's
 * rule after the review of dca3858e): from `seeds`, every later step of `steps` (the line since main, oldest first) that
 * changed a file one of them changed, until nothing more is added (`revertSet`); every file goes back to what it was
 * before the first of them that touched it. An undo of the app in the set brings the step it undid in too (and what
 * touched those files since), so that no undone content comes back and the door's count stays true; `alreadyOut`: those
 * undone steps. `why` where there is no undo: a step the app did not make, nor its records commit, or an undone step that
 * is not on the line since main (live already).
 */
function refusalSet(projectId: string, git: Git, main: string, steps: readonly string[], files: ReadonlyMap<string, readonly string[]>, seeds: readonly string[]): { steps: string[]; files: Map<string, string>; alreadyOut: string[] } | { why: string } {
  const undid = new Map<string, string[]>();
  for (const [merge, undos] of undosOf(projectId)) for (const undo of undos) undid.set(undo, [...(undid.get(undo) ?? []), merge]);
  const made = madeByApp(projectId, git, steps);
  const records = recordCommits(projectId, git, main, steps, made);
  const from = new Set(seeds);
  for (;;) {
    const set = revertSet(steps, files, { files: [], culprits: [...from] });
    if (set.steps.some((step) => !made.has(step) && !records.has(step))) return { why: NO_UNDO_WHY.notMade };
    // An undo in the set brings the step it undid in too, so that the files go back to before that step and its
    // content stays out (the app never makes an undo of an undo); one undone on main already has no undo here.
    const undone = [...new Set(set.steps.flatMap((step) => undid.get(step) ?? []))];
    const outside = undone.filter((merge) => !set.steps.includes(merge));
    if (!outside.length) return { ...set, alreadyOut: undone };
    if (outside.some((merge) => !steps.includes(merge))) return { why: NO_UNDO_WHY.live };
    for (const merge of outside) from.add(merge);
  }
}

/** The title of a session's work, as the person knows it (its task), redacted and cut short. */
function workTitle(sessionId: string): string {
  const session = getSessionById(sessionId);
  const title = (session?.dispatchedTaskIds ?? []).map((id) => getImprovementTask(id)?.description).find(Boolean) ?? session?.initialPrompt.split("\n").find((line) => line.trim());
  return title ? redactText(title.trim()).slice(0, 160) : "Finished work without a title of its own";
}

/** The session whose merge a step of rf/integration is: its recorded merge, an earlier merge of it, or a kept move. */
function sessionOfStep(projectId: string, step: string): string | undefined {
  const session = listSessionsForProject(projectId).find((one) => one.integrationState?.mergedCommit === step || (one.integrationState?.earlierMerges ?? []).includes(step));
  return session?.id ?? readKeptMoves(projectId).find((move) => move.mergeCommit === step)?.sessionId;
}

/**
 * The undo of a person's no whose own undo clashes with later work, or of any no (rule 3 of the lead operator session's
 * rule after the review of dca3858e): never an agent's. The exact set (`refusalSet`) is built from object ids; a set of
 * more than the refused step passes the project's checks first (`check`), and where they fail it grows to every step
 * since the refused one, the version before it, which passed its checks once. Where it takes out other finished work,
 * a person decides (`askRefusedUndo`): it lands only on their "Take that work out too" for exactly this set (stale
 * answers are asked again). Where there is no undo, the person is asked whether to let the change in, and the operator
 * is told beside it. `left`: the request as it stays; `commit`: the undo, where it landed.
 */
async function undoRefusal(projectId: string, git: Git, request: RevertRequest, main: string, guarded: (path: string) => boolean, check?: (commit: string) => Promise<boolean | undefined>): Promise<{ left?: RevertRequest; commit?: string }> {
  const refusal = readRefused(projectId).find((entry) => entry.sessionId === request.noOf!.sessionId && entry.commit === request.noOf!.commit);
  const tip = objectId(git, `refs/heads/${INTEGRATION_BRANCH}`);
  // The whole line since main, also past MAX_STEPS, as `revertOne` reads it: the refused change can be anywhere on it.
  const line = tip ? (tip === main ? [] : wholeLine(git, main, tip)) : undefined;
  const files = line && filesOfSteps(git, line);
  if (!tip || !line || !files) {
    noteUndoWaits(projectId, `The steps of ${INTEGRATION_BRANCH} since main could not be read.`);
    return { left: request };
  }
  const step = request.culprits.find((one) => line.includes(one));
  // The refusal ended (a person's later yes), or its step is no longer on the line: nothing is left to undo here, and the
  // operator's notice that it must be taken out goes too.
  if (!refusal || !step) {
    if (request.asked) withdrawOpen(projectId, request.asked.decisionId);
    if (!refusal) closeNoUndoNotices(projectId, request.noOf!);
    return {};
  }
  // Done already: the app's undo, or the person's "Yes, the change stays out" where its files were back, stands on the
  // line (also for a refusal whose step was in another one's set, L1 of the review of fddc1633).
  if (refusal.undoneBy && containsSurely(git, tip, refusal.undoneBy)) {
    // Not where the refused content is back where a "Yes, the change stays out" rests; where git cannot tell, it waits.
    const back = refusal.restsOn ? restBack(git, tip, refusal.restsOn) : false;
    if (back === undefined) {
      noteUndoWaits(projectId, "Whether a refused change came back could not be read.");
      return { left: request };
    }
    if (!back) {
      if (request.asked) withdrawOpen(projectId, request.asked.decisionId);
      return {};
    }
  }
  const now = Date.now();
  // A kept merge's own undo that could not be made (`keptNoUndo`): asked as where there is no undo, never built here
  // (where it failed its checks, `applyRequestedReverts` tries it again by its own route once the wait is over).
  if (request.noUndo) return { left: askNoUndo(projectId, refusal, request, request.noUndo, tip) };
  const before = git.text(["rev-parse", "--verify", `${tip}^{tree}`])?.trim();
  if (!before) {
    noteUndoWaits(projectId, `${INTEGRATION_BRANCH} could not be read.`);
    return { left: request };
  }
  // A person's "Yes, the change stays out" is carried out here, in the run, where no other undo can land meanwhile (S1 of
  // the review of aedbc2cc): only where every file of the refused step is back at this tip, which it then rests on
  // (`restsOn`, `brokenRests`); otherwise nothing is recorded, the change is taken out where it can be, and else the
  // person is asked again, told why (`notCarried`).
  let notCarried: NotCarried | undefined;
  const answered = staysOutAnswered(request);
  if (answered === "back") {
    if (undoOnLine(projectId, git, tip, refusal.commit)) return {};
    const back = filesBack(git, tip, step);
    if (back === true) {
      updateRefused(projectId, refusal, { undoneBy: tip, restsOn: { from: step, to: tip }, ...(refusal.undoFiled ? { undoFiled: { step: refusal.undoFiled.step, at: refusal.undoFiled.at } } : {}) });
      closeAgentUndosOnRest(projectId, git, tip, step, refusal);
      closeNoUndoNotices(projectId, refusal);
      recordAutopilotEvent({ projectId, ruleId: REVERTED_RULE, kind: "automatic", summary: "A refused change stays out on a person's answer, its files being back as before it", outcome: `Session ${refusal.sessionId}, commit ${refusal.commit.slice(0, 12)}, files back at ${tip.slice(0, 12)}.`, refs: { decisionId: request.asked!.decisionId, commit: tip } });
      return {};
    }
    notCarried = back === false ? "files" : "unknown";
  }
  const seen = [main, ...line];
  type Built = { kind: "set"; set: { steps: string[]; alreadyOut: string[]; rested: string[] }; commit: string } | { kind: "nothing"; rested: string[] } | { kind: "none"; why: string; final?: true } | { kind: "wait"; reason: string };
  // Where the undo would take away what a "Yes, the change stays out" rests on, it is built again with that refused step
  // too (`rested`), until nothing breaks: each round adds a step, so it ends (the lead operator session's decision about
  // T1 to T3 of the review of the S1 change).
  const build = (seeds: readonly string[], rested: readonly string[] = []): Built => {
    const built = buildOnce([...seeds, ...rested], rested);
    if (built.kind !== "set") return built;
    const broken = brokenRests(projectId, git, tip, built.commit, built.set.steps);
    if (broken === undefined) return { kind: "wait", reason: "Whether the undo would bring back another change a person said no to could not be read." };
    const fresh = broken.filter((one) => !rested.includes(one));
    if (!fresh.length) return built;
    if (fresh.some((one) => !line.includes(one))) return { kind: "none", why: NO_UNDO_WHY.restsBoth, final: true };
    return build(seeds, [...rested, ...fresh]);
  };
  const buildOnce = (seeds: readonly string[], rested: readonly string[]): Built => {
    const found = refusalSet(projectId, git, main, line, files, seeds);
    if ("why" in found) return { kind: "none", why: rested.length ? NO_UNDO_WHY.restsBoth : found.why, final: true };
    const set = { ...found, rested: [...rested] };
    const changes = new Map<string, Entry | null>();
    for (const [file, first] of set.files) {
      const listed = git.text(["--literal-pathspecs", "ls-tree", "-r", "-z", "--full-tree", `${first}^1`, "--", file]);
      if (listed === undefined) return { kind: "wait", reason: `A file of the undone work could not be read: ${redactText(file)}.` };
      changes.set(file, parseEntries(listed).find(({ name }) => name === file) ?? null);
    }
    const written = writeUndo(git, tip, before, changes, seen, guarded, undoMessage(projectId, request, set.steps), false);
    if ("nothing" in written) return { kind: "nothing", rested: [...rested] };
    if ("reason" in written) return written.unseen ? { kind: "none", why: rested.length ? NO_UNDO_WHY.restsBoth : NO_UNDO_WHY.unseen } : written.outside ? { kind: "none", why: rested.length ? NO_UNDO_WHY.restsBoth : written.reason } : { kind: "wait", reason: written.reason };
    return { kind: "set", set, commit: written.commit };
  };
  // Every undo of a no passes the project's checks before it lands, once per set and tip (E1 of the review of f6e5482f):
  // the refused step's own set first; where that fails, every step since the refused one; where that fails too, none.
  const since = line.slice(line.indexOf(step));
  // A failed result counts only while the wait after it lasts; then the undo is checked again (G1 of the review of
  // fddc1633). While a wait after a check that could not be run lasts, nothing is checked, and the request waits.
  const waiting = checkWaits(request, now);
  const checks: NonNullable<RevertRequest["checked"]> = (request.checked ?? []).filter((one) => one.tip === tip && (one.ok || waiting));
  const passes = async (built: Extract<Built, { kind: "set" }>): Promise<boolean | undefined> => {
    const known = checks.find((one) => sameSteps(one.steps, built.set.steps));
    if (known) return known.ok;
    if (waiting) return undefined;
    const ok = await check?.(built.commit);
    if (ok !== undefined) checks.push({ tip, steps: built.set.steps, ok });
    if (ok !== true) request = checkTried(projectId, request, now, ok === undefined);
    return ok;
  };
  let found = build([step]);
  let grown = false;
  let widened: "checks" | "unseen" | undefined;
  const exact = found.kind === "set" ? found.set.steps : [];
  if ((found.kind === "set" || (found.kind === "none" && !found.final)) && since.length > 1) {
    const first = found.kind === "set" ? await passes(found) : false;
    if (first === undefined) return { left: { ...request, checked: checks } };
    if (!first) {
      const wider = build(since);
      if (wider.kind !== "set" || !(found.kind === "set" && sameSteps(wider.set.steps, found.set.steps))) {
        grown = true;
        widened = found.kind === "set" ? "checks" : "unseen";
        found = wider;
      } else found = { kind: "none", why: NO_UNDO_WHY.checks };
    }
  }
  if (found.kind === "set") {
    const ok = await passes(found);
    if (ok === undefined) return { left: { ...request, checked: checks } };
    if (!ok) found = { kind: "none", why: NO_UNDO_WHY.checks };
  }
  request = { ...request, checked: checks };
  // The checks can take many minutes: a person's later yes (`yesEndsNoes`), a newer no or an undo another way given
  // meanwhile is read again after them, and nothing is taken out or asked on the old refusal; the run's end drops a
  // request whose refusal ended, and the next run takes up a newer one (the join's review of 2026-12-27).
  const still = readRefused(projectId).find((entry) => entry.sessionId === refusal.sessionId && entry.commit === refusal.commit);
  if (!still || still.undoneBy || still.at !== refusal.at) return { left: request };
  if (found.kind === "wait") {
    noteUndoWaits(projectId, found.reason);
    return { left: request };
  }
  // Nothing to change: the app's own undo of that step stands already (the next look records it), or the files are as
  // before it by other work (a hand-made undo too), which never ends a refusal by itself: the person is asked whether the
  // rest may go live, the change staying out (G1 of the review of fddc1633, `askBack`).
  if (found.kind === "nothing") {
    if (undoOnLine(projectId, git, tip, refusal.commit)) return {};
    // Nothing left only because the refused steps this change had taken out come out with it: the files are as before
    // both (checked by git here, `writeUndo`). A no ends only by the app's undo or a person's answer, so the person is
    // asked; their "Yes, leave it like this" is carried out here, looked at again, and rests on this change's own step.
    if (found.rested.length) {
      if (answered === "both") {
        updateRefused(projectId, refusal, { undoneBy: tip, restsOn: { from: step, to: tip } });
        closeAgentUndosOnRest(projectId, git, tip, step, refusal);
        closeNoUndoNotices(projectId, refusal);
        recordAutopilotEvent({ projectId, ruleId: REVERTED_RULE, kind: "automatic", summary: "Two refused changes leave nothing to take out, and a person said to leave it like this", outcome: `Session ${refusal.sessionId}, commit ${refusal.commit.slice(0, 12)}, files as before both at ${tip.slice(0, 12)}.`, refs: { decisionId: request.asked!.decisionId, commit: tip } });
        return {};
      }
      // "You said no to two changes" only where a person refused both (U3 of the review of dbd3165b).
      const people = refusedByPerson(refusal) && readRefused(projectId).filter((other) => other.restsOn && found.rested.includes(other.restsOn.from)).every(refusedByPerson);
      return { left: askBack(projectId, refusal, request, tip, { people }) };
    }
    // A "Yes, leave it like this" whose question no longer fits: asked as it stands now, saying so.
    return { left: askBack(projectId, refusal, request, tip, undefined, answered === "both" ? "plain" : undefined) };
  }
  // A "Yes, leave it like this" whose files are no longer as before both: not carried out, said so.
  if (answered === "both") notCarried = "both";
  if (found.kind === "none") return { left: askNoUndo(projectId, refusal, request, found.why, tip, notCarried) };
  const { set, commit } = found;
  // A set that grew only by refused steps whose "Yes, the change stays out" it would otherwise take away is the same set
  // for an earlier "Take that work out too" (those steps are out by the person's own no).
  const asSet = (steps: readonly string[] | undefined) => sameSteps(steps, set.steps) || (set.rested.length > 0 && sameSteps(steps, set.steps.filter((one) => !set.rested.includes(one))));
  // A question asked where there was no undo, or about another set, is withdrawn once this undo can go its way.
  if (request.asked && !asSet(request.asked.steps)) {
    withdrawOpen(projectId, request.asked.decisionId);
    const { asked: _withdrawn, ...rest } = request;
    request = rest;
  }
  // What comes out with it, by the steps of the set (L1): every step but the refused one and those an undo in the set had
  // taken out already, each to its session's work (also an earlier merge of it); the merge that brought it in is told as
  // today (`takeOutCarrier`), and a step of no session is counted as another change.
  const carrier = sessionsOf(projectId, [step]);
  const outWith = set.steps.filter((one) => one !== step && !set.alreadyOut.includes(one) && !set.rested.includes(one));
  const owners = outWith.map((one) => sessionOfStep(projectId, one));
  const others = [...new Set(owners.filter((id): id is string => Boolean(id) && id !== refusal.sessionId && !carrier.includes(id!)))];
  // Work in the set only because a narrower take-out failed its checks or could not be made, not because it changed the same files.
  const wider = widened ? [...new Set(outWith.filter((one) => !exact.includes(one)).map((one) => sessionOfStep(projectId, one)).filter((id): id is string => Boolean(id) && others.includes(id!)))] : [];
  if (others.length) {
    const item = request.asked ? getAttentionItem(request.asked.decisionId) : undefined;
    const answer = item?.decision?.answer;
    const action = item?.decision?.action;
    const approved = answer?.optionId === TAKE_OUT && personAnswered(answer) && action?.type === "record_only" && action.topic === "refused_undo" && asSet(action.steps) && asSet(request.asked?.steps);
    if (!approved) {
      const asked = askRefusedUndo(projectId, refusal, request, { steps: set.steps, others, count: outWith.length, unowned: owners.filter((id) => !id).length, grown, rested: set.rested.length }, notCarried);
      return { left: { ...request, asked: { decisionId: asked, steps: set.steps, tip } } };
    }
  }
  // Every other refusal whose bringing step is in the set comes out with it (L1 of the review of fddc1633): looked up
  // before the write, and kept on each in the same write as the record of the undo.
  const alsoOut = readRefused(projectId).filter((other) => !(other.sessionId === refusal.sessionId && other.commit === refusal.commit) && !other.undoneBy && containsSurely(git, tip, other.commit)).filter((other) => {
    const brought = stepThatBrought(git, tip, other.commit);
    return Boolean(brought && set.steps.includes(brought.line[brought.index]!));
  });
  // Kept on the refusal in the same write as the record of the undo (L2): built from object ids, it needs no search later.
  const landed = landUndo(projectId, git, tip, commit, set.steps, request, () => {
    updateRefused(projectId, refusal, { undoneBy: commit, ...(others.length ? { undoFiled: { ...(refusal.undoFiled ?? { step, at: new Date().toISOString() }), carriers: others, ...(wider.length ? { widened: { sessions: wider, why: widened! } } : {}) } } : {}) });
    for (const other of alsoOut) updateRefused(projectId, other, { undoneBy: commit });
  });
  if (landed === true) {
    for (const out of [refusal, ...alsoOut]) closeNoUndoNotices(projectId, out);
    return { commit };
  }
  // Built with every rest it would take away, so only where git read differently between the build and the landing: no
  // undo by the app, and the person is asked with a true reason; where git cannot tell, it waits.
  if (landed === "rests") return { left: askNoUndo(projectId, refusal, request, NO_UNDO_WHY.restsBoth, tip, notCarried) };
  if (landed === "unknown") {
    noteUndoWaits(projectId, "Whether the undo would bring back another change a person said no to could not be read.");
    return { left: request };
  }
  // The branch moved meanwhile, or could not be written: tried again at the next run, and never silent for long. After
  // MAX_REVERT_TRIES such tries the usual waiting notice says so, at each run while it lasts.
  const tries = request.tries + 1;
  if (tries >= MAX_REVERT_TRIES) noteUndoWaits(projectId, `The undo could not be put on ${INTEGRATION_BRANCH}: the branch moved meanwhile or could not be written, ${tries} tries so far.`);
  return { left: { ...request, tries } };
}

/**
 * The key of the operator's notice that a refused change needs the operator (`askNoUndo`); closed once its undo stands.
 * It carries the time of the no, so that a new no to the same change after a yes ended the first is told anew.
 */
// A notice key holds lower-case letters, digits and dashes in at most 64 characters (`createAttentionItem`), so the time
// is a short hash and the commit its first 12 characters.
const noUndoNoticeKey = (refusal: Pick<RefusedCommit, "sessionId" | "commit" | "at">) => `refused-no-undo/${refusal.sessionId}/${refusal.commit.slice(0, 12)}-${createHash("sha256").update(refusal.at).digest("hex").slice(0, 8)}`;

/**
 * Closes every open notice of `noUndoNoticeKey` for this change, whatever no it was for: once its no ended or its undo
 * stands, an older no's notice, whose key carries another time, says nothing true any more either (the last look at 68f567bb).
 */
function closeNoUndoNotices(projectId: string, refusal: Pick<RefusedCommit, "sessionId" | "commit">): void {
  const prefix = `refused-no-undo/${refusal.sessionId}/${refusal.commit.slice(0, 12)}-`;
  for (const key of new Set(listAttentionItems({ projectIds: [projectId], status: "open" }).flatMap((item) => (item.key?.startsWith(prefix) ? [item.key] : [])))) closeKeyedAlert(projectId, key);
}

/**
 * Where the app cannot take a refused change out: the operator's notice, once, and the person's question with only "Let
 * the change in after all" and "Not now" (`askRefusedUndo`). The request stays where the caller saves it, so that
 * nothing is combined meanwhile. `live`: the change is live on main already and its request is not saved
 * (`fileUndoForNo`), so finished work keeps going live and combining goes on, as both texts say (C12 of the review of
 * 2d8752e2).
 */
function askNoUndo(projectId: string, refusal: RefusedCommit, request: RevertRequest, why: string, tip: string, notCarried?: NotCarried, live?: true): RevertRequest {
  noteOnce(projectId, noUndoNoticeKey(refusal), {
    title: "Work that must not go live needs the operator to take it out",
    detail: `${refusedByPerson(refusal) ? "A change a person said no to" : "A change that was kept out"} is still in the history of the shared version of the project${live ? ", and live already" : ""}, and the app cannot take it out by itself: ${why}. ${live ? "Finished work keeps going live meanwhile, and the change stays in until it is taken out" : "Until it is out, nothing finished since then goes live"}; no work is lost. The person is asked whether to let it in after all.\n\n${request.what.map((said) => `- ${redactText(said)}`).join("\n")}`,
    recommendation: "Ask the operator to take it out."
  });
  const asked = askRefusedUndo(projectId, refusal, request, live ? { why, live } : { why }, notCarried);
  return { ...request, asked: { decisionId: asked, steps: [], tip } };
}

/** Why a person's "Yes, the change stays out" was not carried out: a file was compared and is not back, or git could not tell. */
type NotCarried = "files" | "unknown" | "both" | "plain";

/**
 * Whether every file the refused `step` changed is at `tip` as it was before that step; undefined where git cannot tell
 * (the look a person's "Yes, the change stays out" is carried out on, S1 of the review of aedbc2cc).
 */
function filesBack(git: Git, tip: string, step: string): boolean | undefined {
  const own = git.text(["diff-tree", "-r", "-z", "--no-renames", "--name-only", "--ignore-submodules=none", `${step}^1`, step]);
  if (own === undefined) return undefined;
  const paths = own.split("\0").filter(Boolean);
  if (!paths.length) return true;
  const differ = git.text(["--literal-pathspecs", "diff-tree", "-r", "-z", "--no-renames", "--name-only", "--ignore-submodules=none", `${step}^1`, tip, "--", ...paths]);
  return differ === undefined ? undefined : !differ.split("\0").some(Boolean);
}

/**
 * Whether a file the refused step changed is at `commit` exactly in that step's version again (mode and object id, or
 * missing where the step deleted it), where it was not so at the tip the "Yes, the change stays out" rests on: the
 * refused content is back, whoever brought it (the lead operator session's decision about U1 to U3 of the review of
 * dbd3165b). A "Yes, the change stays out" (`restsOn`) then no longer clears it. Undefined where git cannot tell. Other
 * versions of those files, as after any later change, do not count; nor does a file already in that version at `to`, as
 * for a change whose own content was to take the refused one out ("Yes, leave it like this").
 */
function restBack(git: Git, commit: string, rest: { from: string; to: string }): boolean | undefined {
  const own = git.text(["diff-tree", "-r", "-z", "--no-renames", "--name-only", "--ignore-submodules=none", `${rest.from}^1`, rest.from]);
  if (own === undefined) return undefined;
  const paths = own.split("\0").filter(Boolean);
  const refused = entriesAt(git, rest.from, paths);
  const then = entriesAt(git, rest.to, paths);
  const now = entriesAt(git, commit, paths);
  if (!refused || !then || !now) return undefined;
  return paths.some((path) => sameEntry(refused.get(path), now.get(path)) && !sameEntry(refused.get(path), then.get(path)));
}

/**
 * The undo requests whose agent is still at it (`agentAtWork`) and whose undo takes out a step after `from` up to `tip`
 * that changed one of `from`'s files. Undefined where git cannot tell.
 */
function agentUndosTouching(projectId: string, git: Git, tip: string, from: string): RevertRequest[] | undefined {
  const open = readReverts(projectId).filter((request) => agentAtWork(request, Date.now()));
  if (!open.length) return [];
  const own = git.text(["diff-tree", "-r", "-z", "--no-renames", "--name-only", "--ignore-submodules=none", `${from}^1`, from]);
  if (own === undefined) return undefined;
  const ownFiles = new Set(own.split("\0").filter(Boolean));
  const touching: RevertRequest[] = [];
  for (const request of open) {
    for (const step of request.culprits) {
      const after = step !== from && isAncestor(git, from, step);
      const upTo = after && isAncestor(git, step, tip);
      if (after === undefined || upTo === undefined) return undefined;
      if (!upTo) continue;
      const changed = filesOfSteps(git, [step])?.get(step);
      if (!changed) return undefined;
      if (changed.some((file) => ownFiles.has(file))) {
        touching.push(request);
        break;
      }
    }
  }
  return touching;
}

/** Why an agent's undo task is closed once a person's "stays out" rests on the work it would take out (stored in the audit log). */
const AGENT_UNDO_CLOSED = "A change a person refused stays out because later work put its files back; taking that later work out would bring the refused change back.";

/**
 * Once a person's "stays out" rests on later work (`restsOn`), an agent's undo of that work would bring the refused change
 * back (the lead operator session's decision on the review of 27a1fd21, which replaced the wait for it): the tasks of such
 * undos that no agent has started (queued, no session, no plan being written) are closed, each with the reason in the
 * audit log. A task already at work is left: should its work bring the refused content back, the door refuses every commit
 * that holds it (`restBack` in `holdsRefused`), and the next run makes the refusal live again and asks the person
 * (`undoRefusedOnLine`). Where git cannot tell which undos touch those files, none is closed, said in the log.
 */
function closeAgentUndosOnRest(projectId: string, git: Git, tip: string, from: string, refusal: Pick<RefusedCommit, "sessionId" | "commit">): void {
  const touching = agentUndosTouching(projectId, git, tip, from);
  if (!touching) {
    logger.warn("could not tell which agent undos touch the files a person's answer rests on; none is closed", { projectId, sessionId: refusal.sessionId, commit: refusal.commit });
    return;
  }
  for (const request of touching) {
    for (const id of request.agentTasks ?? []) {
      const task = getImprovementTask(id);
      if (!task || task.status !== "queued" || task.dispatchSessionId || task.dispatchState === "planning") continue;
      updateImprovementTaskStatus(id, "rejected");
      recordAutopilotEvent({ projectId, ruleId: REVERTED_RULE, kind: "automatic", summary: "An agent's undo task was closed: a refused change rests on the work it would take out", outcome: `${AGENT_UNDO_CLOSED} Task ${id}; session ${refusal.sessionId}, commit ${refusal.commit.slice(0, 12)}.`, refs: { decisionId: request.decisionId, taskId: id } });
      logger.info("an agent's undo task was closed because a refused change rests on the work it would take out", { projectId, taskId: id, sessionId: refusal.sessionId });
    }
  }
}

/**
 * Whether the request's question is "May the rest go live?" answered "Yes, the change stays out" by a person ("back"), or
 * its form for two refused changes answered "Yes, leave it like this" ("both").
 */
function staysOutAnswered(request: RevertRequest): "back" | "both" | undefined {
  const item = request.asked ? getAttentionItem(request.asked.decisionId) : undefined;
  const action = item?.decision?.action;
  const answer = item?.decision?.answer;
  if (!answer || answer.optionId !== STAYS_OUT || !personAnswered(answer) || action?.type !== "record_only" || action.topic !== "refused_undo" || !action.back) return undefined;
  return action.both ? "both" : "back";
}

/**
 * Where every file the refused change touched is back as it was before it (later work, or an undo made by hand) and no
 * undo of the app's stands (G1 of the review of fddc1633): the person is asked whether the rest may go live, the change
 * staying out ("Yes, the change stays out" keeps the tip looked at on the refusal as its undo, `undoneBy`, and the refusal
 * stays), whether to let it in after all, or not now. No operator's notice: nothing has to come out.
 */
function askBack(projectId: string, refusal: RefusedCommit, request: RevertRequest, tip: string, both?: { people: boolean }, notCarried?: NotCarried): RevertRequest {
  const asked = askRefusedUndo(projectId, refusal, request, both ? { back: tip, both: true, people: both.people } : { back: tip }, notCarried);
  return { ...request, asked: { decisionId: asked, steps: [], tip } };
}

/**
 * A person's no to the session of a merge the app kept after a stop, whose own undo (`askUndo`, `only`) gave up or would
 * write a file at a version that was never there (the lead operator session's (b) on 6be78073): never an agent's; the
 * request becomes the no's, and the person is asked as where there is no undo. Undefined where no refusal of that
 * session's work is in that merge.
 */
function keptNoUndo(projectId: string, git: Git, request: RevertRequest, why: string): RevertRequest | undefined {
  const merge = request.culprits[0];
  const refusal = keptRefusal(projectId, git, request);
  const tip = refusal && objectId(git, `refs/heads/${INTEGRATION_BRANCH}`);
  if (!refusal || !tip) return undefined;
  logger.warn("the undo of a kept merge a person said no to cannot be made; the person is asked", { projectId, sessionId: refusal.sessionId, merge });
  return askNoUndo(projectId, refusal, { ...request, noOf: { sessionId: refusal.sessionId, commit: refusal.commit }, noUndo: why }, why, tip);
}

/** The refusal of a kept merge's session whose commit that merge holds, for the kept merge's own undo (`only`). */
function keptRefusal(projectId: string, git: Git, request: RevertRequest): RefusedCommit | undefined {
  const merge = request.culprits[0];
  const move = request.only && merge ? readKeptMoves(projectId).find((one) => one.mergeCommit === merge) : undefined;
  return move ? readRefused(projectId).find((one) => one.sessionId === move.sessionId && !one.undoneBy && containsSurely(git, merge!, one.commit)) : undefined;
}

/** The person's options in the question about refused work that cannot be taken out alone. */
const TAKE_OUT = "take_out";
const LET_IN = "allow";
const STAYS_OUT = "stays_out";

function withdrawOpen(projectId: string, decisionId: string): void {
  const item = getAttentionItem(decisionId);
  if (item?.status === "open" && item.decision?.dedupeKey) withdrawDecision(projectId, item.decision.dedupeKey);
}

/**
 * The one question about a refused change that cannot be taken out alone (or not at all, `why`), in plain words: what
 * else would come out, named by its titles (the first ten, then how many more). Asked once a day until a person answers:
 * an open question for the same set is kept, one a person answered today waits for tomorrow, and an answer of the
 * operator or a delegate uses up nothing. Returns the question's id.
 */
function askRefusedUndo(projectId: string, refusal: RefusedCommit, request: RevertRequest, plan: { steps: string[]; others: string[]; count: number; unowned: number; grown: boolean; rested: number } | { why: string; live?: true } | { back: string; both?: true; people?: boolean }, notCarried?: NotCarried): string {
  const steps = "steps" in plan ? plan.steps : [];
  const both = "back" in plan && Boolean(plan.both);
  const live = "why" in plan && Boolean(plan.live);
  // A question about live work has a key of its own, so that it never gets back a question of the other kind, whose
  // texts say that nothing goes live (the unanchored review of the C12 fix).
  const dedupeKey = `refused-undo:${refusal.sessionId}:${refusal.commit}:${createHash("sha256").update(steps.join(",") || (both ? "both" : "back" in plan ? "back" : live ? "live" : "none")).digest("hex").slice(0, 16)}`;
  // A request that is not saved (a no to live work, `fileUndoForNo`, which every run files anew) has no `asked`: its
  // last question about live work is found by key and kept while open, and for good after a person's "Not now", so that
  // it is asked once (C12 of the review of 2d8752e2: it was asked anew at every run). Any other answer does not keep it,
  // nor does a question asked before this refusal was written: a new no after a yes ended an earlier one is asked anew.
  const found = request.asked || !live ? undefined : latestQuestion(projectId, dedupeKey).latest;
  const foundAnswer = found?.decision?.answer;
  const afterNo = found !== undefined && Date.parse(found.createdAt) >= Date.parse(refusal.at);
  const keptFound = found && afterNo && found.decision?.action.type === "record_only" && found.decision.action.topic === "refused_undo" && found.decision.action.live && (found.status === "open" || (foundAnswer && personAnswered(foundAnswer) && foundAnswer.optionId === LATER)) ? found : undefined;
  if (keptFound) return keptFound.id;
  const earlier = request.asked ? getAttentionItem(request.asked.decisionId) : undefined;
  const action = earlier?.decision?.action;
  const same = action?.type === "record_only" && action.topic === "refused_undo" && sameSteps(action.steps, steps) && (action.back !== undefined) === "back" in plan && Boolean(action.both) === both && Boolean(action.live) === live;
  const answer = earlier?.decision?.answer;
  if (earlier && same && (earlier.status === "open" || (answer && personAnswered(answer) && answer.answeredAt.slice(0, 10) >= new Date().toISOString().slice(0, 10)))) return earlier.id;
  if (earlier && !same) withdrawOpen(projectId, earlier.id);
  // An open question about the same change as live work is withdrawn once another kind is asked (its undo was filed
  // after all, and nothing is combined meanwhile): its texts would no longer be true, and one question is enough.
  if (!live) {
    const liveOne = latestQuestion(projectId, `refused-undo:${refusal.sessionId}:${refusal.commit}:${createHash("sha256").update("live").digest("hex").slice(0, 16)}`).latest;
    if (liveOne) withdrawOpen(projectId, liveOne.id);
  }
  const person = refusedByPerson(refusal);
  const change = person ? "The change you said no to" : "The change that was kept out";
  // An earlier "Yes, the change stays out" the run could not carry out, with why (T3 of the review of the S1 change).
  const notDone = notCarried === "plain" ? ['Your answer "Yes, leave it like this" was not carried out: the files have changed since, so you are asked again as things stand now.', ""] : notCarried === "both" ? ['Your answer "Yes, leave it like this" was not carried out: the files are no longer as they were before both changes.', ""] : notCarried ? [`Your answer "Yes, the change stays out" was not carried out: ${notCarried === "files" ? "not every file the change touched is still as it was before it" : "the app could not check whether every file the change touched is still as it was before it"}.`, ""] : [];
  const titles = "others" in plan ? plan.others.map((id) => (canRedo(id) ? workTitle(id) : `${workTitle(id)} (it cannot be done again by itself: it has no task or goal of its own)`)) : [];
  const unowned = "unowned" in plan && plan.unowned ? [`- ${plan.unowned === 1 ? "1 other change" : `${plan.unowned} other changes`} without finished work of their own`] : [];
  const listed = [...titles.slice(0, 10).map((title) => `- ${title}`), ...(titles.length > 10 ? [`- and ${titles.length - 10} more`] : []), ...unowned];
  const count = "count" in plan ? plan.count : 0;
  const context = both
    ? [`${"people" in plan && plan.people ? "You said no to two changes" : "Two changes were refused"}, and later work had already taken the first one out. The files are now as they were before both, so there is nothing left to take out. Until you answer, nothing finished since then goes live, and no other finished work is added.`, "", "Recommended: Yes, leave it like this."]
    : "back" in plan
    ? ["Every file this change touched is back as it was before it. Until you answer, nothing finished since then goes live, and no other finished work is added."]
    : "why" in plan
    ? [live ? `${change} is live already and cannot be taken out by the app: ${plan.why}. The operator has been told. Finished work keeps going live meanwhile, and the change stays in until it is taken out. You are asked about this once.` : `${change} cannot be taken out by the app: ${plan.why}. The operator has been told. Until it is out, nothing finished since then goes live.`]
    : [
        `${change} cannot be taken out alone, because later work changed the same files. ${plan.rested ? `Taking out only that would bring back ${plan.rested === 1 ? "another change you said no to, which comes" : "other changes you said no to, which come"} out with it. ` : ""}${plan.grown ? "Taking out less did not pass the project's checks; this take-out passes them. " : ""}To take it out exactly, ${count === 1 ? "1 later change" : `${count} later changes`} would come out with it:`,
        ...listed,
        "",
        "Finished work taken out is done again without the change. Until you answer, nothing finished since then goes live, and no other finished work is added."
      ];
  const what = request.what.filter((said) => said !== CARRIER_COMES_OUT).map((said) => `- ${redactText(said)}`);
  const { item } = requestDecisionAgain({
    projectId,
    ruleId: "owner_review",
    dedupeKey,
    title: both ? ("people" in plan && plan.people ? "Two changes you said no to leave nothing to take out" : "Two refused changes leave nothing to take out") : "back" in plan ? `${person ? "A change you said no to" : "A change that was kept out"} is no longer in the files` : "why" in plan ? `${person ? "A change you said no to" : "A change that was kept out"} cannot be taken out by the app` : `${person ? "A change you said no to" : "A change that was kept out"} cannot be taken out alone`,
    context: [...notDone, ...context, "", `${change}:`, ...what, "", `Details: session ${refusal.sessionId}, commit ${refusal.commit.slice(0, 12)}${steps.length ? `; the undo takes out ${steps.map((one) => one.slice(0, 12)).join(", ")}` : ""}${"back" in plan ? `; the files are back at ${plan.back.slice(0, 12)}` : ""}.`].join("\n"),
    question: "steps" in plan ? "Take that work out too?" : both ? "May the rest go live like this?" : "back" in plan ? "May the rest go live?" : "Let the change in after all?",
    options: [
      ...("steps" in plan ? [{ id: TAKE_OUT, label: "Take that work out too", description: "The change and that work come out; finished work among it is done again without the change." }] : []),
      ...(both ? [{ id: STAYS_OUT, label: "Yes, leave it like this", description: "Both changes stay refused, and the files stay as they were before both. Finished work since then may go live once nothing else holds it." }] : "back" in plan ? [{ id: STAYS_OUT, label: "Yes, the change stays out", description: "The change stays refused. Finished work since then may go live once nothing else holds it." }] : []),
      ...(both ? [] : [{ id: LET_IN, label: "Let the change in after all", description: live ? "The change is no longer refused. It is live already and stays." : "The change is no longer refused; it goes live with the rest once nothing else holds it." }]),
      { id: LATER, label: "Not now", description: live ? "Nothing changes: the change stays refused, and stays live until it is taken out. You are not asked about it again." : "Nothing finished since then goes live meanwhile. You are asked again tomorrow." }
    ],
    action: { type: "record_only", topic: "refused_undo", sessionId: refusal.sessionId, commit: refusal.commit, steps, ...("back" in plan ? { back: plan.back } : {}), ...(both ? { both: true as const } : {}), ...(live ? { live: true as const } : {}) }
  });
  return item.id;
}

/**
 * A person's answer to `askRefusedUndo`. Only a person's answer counts. "Let the change in after all" is the ordinary
 * later yes of a person (`yesEndsNoes`); "Take that work out too" is read by the next run from the question itself, for
 * exactly the set it named; "Not now" changes nothing.
 */
export function answerRefusedUndo(item: AttentionItem, optionId: string, mode?: GitRuntimeMode): string {
  const action = item.decision?.action;
  if (action?.type !== "record_only" || action.topic !== "refused_undo") return "Nothing was changed.";
  const answer = item.decision!.answer;
  // Said as it is (the review of fddc1633): an answer whose time cannot be read counts for nothing, also a person's.
  if (answer && !Number.isFinite(Date.parse(answer.answeredAt))) return "The time of your answer could not be read, so nothing was changed. You are asked again.";
  if (!answer || !personAnswered(answer)) return "Only a person's answer counts here, so nothing was changed. The person is asked again.";
  if (optionId === LATER) return action.live ? "Nothing changes: the change stays live until it is taken out, and finished work keeps going live. You are not asked about it again; the operator has been told." : "Nothing changes: nothing finished since then goes live meanwhile, and you are asked again tomorrow.";
  const refusal = readRefused(item.projectId).find((entry) => entry.sessionId === action.sessionId && entry.commit === action.commit);
  if (!refusal) return "Nothing waits for this any more.";
  // Taken out meanwhile, another way (the review of fddc1633): the answer changes nothing, and says so.
  if (refusal.undoneBy) return "The change was taken out in the meantime, so nothing was changed.";
  // Carried out by the next run, which looks at the files again first (`staysOutAnswered`, `undoRefusal`).
  if (optionId === STAYS_OUT) return action.both ? "Your answer is saved. At its next run the app looks again: where the files are still as they were before both changes, it stays like this and finished work since then goes live once nothing else holds it; otherwise you are asked again." : "Your answer is saved. At its next run the app looks again: where every file the change touched is still as it was before it, the change stays out and finished work since then goes live once nothing else holds it; otherwise you are asked again.";
  if (optionId === LET_IN) {
    // Only the refusal of exactly this commit ends (the question names no other); earlier refusals of the session stand.
    const ended = endForYes(item.projectId, refusal.sessionId, answer.answeredAt, (commit) => commit === refusal.commit);
    if (!ended.length) return "A newer no about this change stands, so nothing was changed.";
    letInKeptOut(item.projectId, refusal.sessionId, refusal.commit);
    markKeptLetIn(item.projectId, refusal.sessionId, refusal.commit, answer.answeredAt, mode);
    // Nothing must be taken out any more: the operator's notice that it must goes now (the last look at 68f567bb).
    closeNoUndoNotices(item.projectId, refusal);
    recordAutopilotEvent({ projectId: item.projectId, ruleId: REVERTED_RULE, kind: "automatic", summary: "A person let in a change after all that could not be taken out alone", outcome: `Session ${refusal.sessionId}, commit ${refusal.commit.slice(0, 12)}.`, refs: { decisionId: item.id } });
    // Only the refusal ends: the door's own check of a step the app did not make stays, and the answer says so.
    return broughtByHand(item.projectId, refusal.commit, mode)
      ? "That change is no longer refused. It still does not go live: it came in with a change the app did not make, which the operator has to look at first."
      : action.live ? "That change is no longer refused. It is live already and stays." : "That change is no longer refused. It goes live with the rest once nothing else holds it.";
  }
  if (optionId === TAKE_OUT) return "The app takes that work out together with the change, if it is still exactly the work named here (otherwise you are asked again), and that work is done again without the change.";
  return "Nothing was changed.";
}

/** Whether the step of rf/integration that brought `commit` in is one the app did not make (the door refuses it anyway). */
function broughtByHand(projectId: string, commit: string, mode?: GitRuntimeMode): boolean {
  if (resolveGitMode(mode) === "mock") return false;
  const git = gitFor(projectId, mode);
  const tip = objectId(git, `refs/heads/${INTEGRATION_BRANCH}`);
  const brought = tip ? stepThatBrought(git, tip, commit) : undefined;
  const step = brought?.line[brought.index];
  return Boolean(step && !madeByApp(projectId, git, [step]).has(step));
}

/**
 * "Let the change in after all" for a session kept out because of this no (E3 of the review of f6e5482f): the person's
 * answer counts as their acceptance of exactly the refused commit, which is on rf/integration already. That commit leaves
 * the session's kept-out list, and the door no longer holds it for the session only where nothing else keeps it out
 * (another no of it, open or refused, or a held commit of it other than that one). It never lifts `personMustAccept`
 * (G2 of the review of fddc1633): whatever the session hands in later needs a person, whatever its branch points at.
 */
function letInKeptOut(projectId: string, sessionId: string, commit: string): void {
  inWriteTransaction(() => {
    const state = getSessionById(sessionId)?.integrationState;
    if (!state || (!state.reacceptanceRequired && !state.personNo)) return;
    const commits = (state.personNo?.commits ?? []).filter((one) => one !== commit);
    const own = state.mustAskHeld?.commit ?? state.triedCommit ?? state.heldSince?.commit;
    const stillOut = commits.length > 0 || (own !== undefined && own !== commit) || readHeldNoes(projectId).some((no) => no.sessionId === sessionId) || readRefused(projectId).some((refused) => refused.sessionId === sessionId);
    const kept = stillOut ? { personNo: state.personNo ? { ...state.personNo, commits } : undefined } : { reacceptanceRequired: undefined, personNo: undefined };
    patchSession(sessionId, { integrationState: { ...state, ...kept, ...(state.mustAskHeld?.commit === commit ? { mustAskHeld: undefined } : {}) } });
  });
}

/**
 * Whether taking out the refused work that `commit` holds is still under way (`MainMoveDoor.refusalOpen`,
 * lib/auto-update/main-move.ts; L-b of the review of dca3858e): for every refusal it holds (`holdsRefused`), a no not
 * carried out yet, an undo filed for it, which the app makes or asks the person about, or its undo standing on the local
 * rf/integration though not yet in `commit`. Work under way for other
 * refusals does not count. Otherwise, also where it holds none that the app can name, a door shut by refused work waits
 * for the operator, and main's move says so.
 */
export function refusalWorkOpen(projectId: string, commit: string, mode?: GitRuntimeMode): boolean {
  const git = gitFor(projectId, mode);
  const jobs = readHeldNoes(projectId);
  const requests = readReverts(projectId);
  const held = readRefused(projectId).filter((refusal) => holdsRefused(projectId, git, commit, { sessionId: refusal.sessionId, commit: refusal.commit, what: [], no: true, refused: true, ...(refusal.undoneBy ? { undoneBy: refusal.undoneBy } : {}), ...(refusal.restsOn ? { restsOn: refusal.restsOn } : {}) }, refusal.commit));
  // An undo that stands on the local rf/integration but is not in `commit` yet (not pushed yet) is under way too (G3 of the review of fddc1633);
  // not a "Yes, the change stays out" whose refused content is back there, which the next run takes up again.
  const local = held.some((refusal) => refusal.undoneBy) ? objectId(git, `refs/heads/${INTEGRATION_BRANCH}`) : undefined;
  return held.length > 0 && held.every((refusal) => jobs.some((job) => job.sessionId === refusal.sessionId && job.commit === refusal.commit) || requests.some((entry) => entry.noOf?.sessionId === refusal.sessionId && entry.noOf.commit === refusal.commit) || Boolean(refusal.undoneBy && local && containsSurely(git, local, refusal.undoneBy) && (!refusal.restsOn || restBack(git, local, refusal.restsOn) === false)));
}

/**
 * A person's yes to a session's work at `commit` (rule 3): ends the refusals and jobs of that session, at `commit` or one
 * it contains, that are older than the yes by the time the person answered (`endForYes`, lib/must-ask/held-noes.ts).
 */
export function yesEndsNoes(projectId: string, sessionId: string, commit: string, answeredAt: string | undefined, mode?: GitRuntimeMode): RefusedCommit[] {
  const git = gitFor(projectId, mode);
  return endForYes(projectId, sessionId, answeredAt, (refused) => refused === commit || (resolveGitMode(mode) !== "mock" && containsSurely(git, commit, refused)));
}

/**
 * rf/integration's first-parent line from `tip` (at most LINE_DEPTH steps), and the index on it of the step that brought `held`
 * in, also deep inside other work's merge: containing it is one stretch from the tip back, and that step ends it.
 * Undefined where the line cannot be read, or the tip does not contain `held`.
 */
const LINE_DEPTH = 5000;

function stepThatBrought(git: Git, tip: string, held: string): { line: string[]; index: number } | undefined {
  const line = git.text(["rev-list", "--first-parent", `--max-count=${LINE_DEPTH}`, tip])?.trim().split("\n").filter((step) => OBJECT_ID.test(step));
  if (!line?.length || !containsSurely(git, line[0]!, held)) return undefined;
  let lo = 0;
  let hi = line.length - 1;
  // Older than the line as read: not known which step brought it in.
  if (containsSurely(git, line[hi]!, held)) return line.length < LINE_DEPTH ? { line, index: hi } : undefined;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (containsSurely(git, line[mid]!, held)) lo = mid;
    else hi = mid - 1;
  }
  return { line, index: lo };
}

/**
 * An open no or a refused commit (lib/must-ask/held-noes.ts) that `commit` contains, or may, and `before` (rf/integration
 * where the merge started) surely does not: looked at once more right before rf/integration moves (`integrateOne`, lib/integration.ts),
 * so that no merge brings it in. One that is in already is taken out by its undo, and the door refuses it till then.
 */
export function openNoIn(projectId: string, commit: string, before: string, mode?: GitRuntimeMode): Pick<HeldNo, "sessionId" | "commit"> | undefined {
  // Open jobs and every refused commit, also one of the merging session itself.
  const noes: Array<Pick<HeldNo, "sessionId" | "commit">> = [...readHeldNoes(projectId), ...readRefused(projectId)];
  if (!noes.length) return undefined;
  const git = gitFor(projectId, mode);
  return noes.find((no) => containsOrUnknown(git, commit, no.commit) && !containsSurely(git, before, no.commit));
}

/**
 * A person's no to this session's work that the app has not carried out yet (`readHeldNoes`), whatever its commit. Not
 * one whose choice was carried out and that waits only to tell whether its commit is in already (`carried`): a merge
 * of newer work is then refused only where it would bring that commit in (`openNoIn`).
 */
export function heldNoFor(projectId: string, sessionId: string): HeldNo | undefined {
  return readHeldNoes(projectId).find((entry) => entry.sessionId === sessionId && !entry.carried);
}

/** Work of a session that waits for a person and has no yes (`waitingWork`). */
export interface WaitingWork {
  sessionId: string;
  /** The commit that waits; absent for a record of older code that did not store it (`waitingCommits`). */
  commit?: string;
  /** Why, in the app's own plain words. */
  what: string[];
  /** A person said no to it (kept it out, sent it back): nobody is asked about it any more. Otherwise it is asked or reviewed. */
  no: boolean;
  /** One of the project's refused commits (`readRefused`), whatever its session's state. */
  refused?: true;
  /** For a refused commit: the app's undo found standing once (`undoneBy`). */
  undoneBy?: string;
  /** For a refused commit: what a person's "Yes, the change stays out" rests on (`restsOn`, `restBack`). */
  restsOn?: { from: string; to: string };
}

const KEPT_OUT_WHAT = "A person kept this work out, or it could not be given back to an agent.";
const SENT_BACK_WHAT = "A person sent this work back, and the app has not sent it back to an agent yet.";
const OLD_HOLD_WHAT = "It waits for a person's answer.";
const UNDO_WAITS_WHAT = "A person said no to this work, and the app is taking it out again.";
const REFUSED_WHAT = "A person said no to this work.";
const KEPT_OUT_BEFORE_WHAT = "This work was kept out before.";

/** Whether a refusal is a person's (not the operator's, a delegate's or an owner's): only then does a text say "you said no". */
export function refusedByPerson(refusal: Pick<RefusedCommit, "by" | "at">): boolean {
  return Boolean(refusal.by) && personAnswered({ optionId: "", answeredByUserId: refusal.by!, answeredByKind: "person", answeredAt: refusal.at });
}

const refusedWhat = (refusal: Pick<RefusedCommit, "by" | "at">) => (refusedByPerson(refusal) ? REFUSED_WHAT : KEPT_OUT_BEFORE_WHAT);

/**
 * Every session's work that waits for a person, whatever the reason, and has no valid yes (decision 0066, "Held work
 * carried in by other work"): a held merge whose effects and reasons are not all answered for exactly its commit and
 * result (`mergeYeses`), work a person kept out or sent back until it is combined, and a "send it back" the app has not
 * carried out. Merged work never waits. Nor does the work of a session that ended (stopped, rejected, failed) without a
 * person's no: nobody is asked about it any more. A person's no keeps counting after the session ended, so that the work
 * never reaches `main` inside other work. Its commit: the hold's, else that of the session's latest merge try
 * (`triedCommit`), else the one its clock started with (`heldSince`); records of older code without one are left to
 * `waitingCommits`.
 */
export function waitingWork(projectId: string): WaitingWork[] {
  const found = new Map<string, WaitingWork>();
  const noes = readHeldNoes(projectId);
  for (const session of listSessionsForProject(projectId)) {
    const state = session.integrationState;
    if (!state || state.status === "merged") continue;
    const held = state.mustAskHeld;
    const commit = held?.commit ?? state.triedCommit ?? state.heldSince?.commit ?? state.recordedTip?.commit;
    const no = saidNo(session, noes);
    if (session.status === "failed" && !no) continue;
    // A record of older code whose branch was gone when the app first looked at it (`waitingCommits`): it stops nothing.
    if (!commit && state.recordedTip) continue;
    if (state.reacceptanceRequired) {
      found.set(session.id, { sessionId: session.id, ...(commit ? { commit } : {}), what: [KEPT_OUT_WHAT], no });
      // Every commit a person said no to, carried out (lib/must-ask/held-noes.ts), until the work is accepted again.
      for (const refused of state.personNo?.commits ?? []) if (refused !== commit) found.set(`${session.id}:${refused}`, { sessionId: session.id, commit: refused, what: [KEPT_OUT_WHAT], no: true });
      continue;
    }
    if (!held) {
      // A hold of older code, before the hold stored what it was for.
      if (state.status === "awaiting_review" && state.heldTree) found.set(session.id, { sessionId: session.id, ...(commit ? { commit } : {}), what: [OLD_HOLD_WHAT], no });
      continue;
    }
    const answered = held.commit ? mergeYeses(projectId, { sessionId: session.id, commit: held.commit, tree: held.tree, ...(held.base ? { base: held.base } : {}) }) : new Set<string>();
    const open = held.effects.filter((effect) => answeredByNoYes(effect) || !answered.has(effect.fingerprint));
    if (held.effects.length && !open.length) continue;
    found.set(session.id, { sessionId: session.id, ...(held.commit ? { commit: held.commit } : {}), what: [...new Set(open.map(({ what }) => redactText(what)))].slice(0, 6), no });
  }
  for (const no of noes) {
    if (!found.has(no.sessionId) || found.get(no.sessionId)!.commit !== no.commit) found.set(`${no.sessionId}:${no.commit}`, { sessionId: no.sessionId, commit: no.commit, what: [SENT_BACK_WHAT], no: true });
  }
  // Every refused commit of the project (lib/must-ask/held-noes.ts), whatever became of its session, merged included:
  // until the app's undo of the step that brought it in stands (`undoneOnLine`) or a person says yes to it later.
  for (const refusal of readRefused(projectId)) {
    found.set(`refused:${refusal.sessionId}:${refusal.commit}`, { sessionId: refusal.sessionId, commit: refusal.commit, what: [refusedWhat(refusal)], no: true, refused: true, ...(refusal.undoneBy ? { undoneBy: refusal.undoneBy } : {}), ...(refusal.restsOn ? { restsOn: refusal.restsOn } : {}) });
  }
  // An undo filed for a person's no (`undoForNo`): what holds that work waits until the undo stands (`undoneOnLine`).
  for (const request of readReverts(projectId)) {
    if (request.noOf) found.set(`undo:${request.noOf.sessionId}:${request.noOf.commit}`, { sessionId: request.noOf.sessionId, commit: request.noOf.commit, what: [UNDO_WAITS_WHAT], no: true });
  }
  for (const entry of readUnfinished(projectId)) {
    if (entry.choice !== "send_back" || !stillStands(projectId, entry)) continue;
    const commit = entry.commit ?? found.get(entry.sessionId)?.commit;
    found.set(entry.sessionId, { sessionId: entry.sessionId, ...(commit ? { commit } : {}), what: [SENT_BACK_WHAT], no: true });
  }
  return [...found.values()];
}

/**
 * Whether a person said no to the session's work and it still stands: kept out or sent back (`personNo`, while the work
 * must be accepted again), or a no the app keeps (`readHeldNoes`). A hand-back the app gave up on is no person's no.
 * Work that must be accepted again on a record of older code (no `triedCommit`), which does not say which it was,
 * counts as a no once its session ended, so that it never reaches `main` inside other work.
 */
function saidNo(session: Session, noes: readonly HeldNo[]): boolean {
  const state = session.integrationState;
  if (noes.some((entry) => entry.sessionId === session.id)) return true;
  if (!state?.reacceptanceRequired) return false;
  return Boolean(state.personNo) || (session.status === "failed" && !state.triedCommit);
}

/**
 * Whether `commit` contains `held`; also yes when that cannot be told. Git answers "not an ancestor" (exit 1) also for
 * unrelated history; that is taken as no only where `commit`'s whole history can be read (no shallow copy: the door's git
 * reads no shallow list, so a missing parent makes the walk fail). A `held` that is gone from the repository (its branch
 * deleted and cleaned up) is in no commit whose whole history can be read (`goneFromWholeHistory`). Anything else (git
 * killed, unreadable objects) is unknown, which counts as yes.
 */
function containsOrUnknown(git: Git, commit: string, held: string): boolean {
  if (!OBJECT_ID.test(held)) return true;
  const status = git.status?.(["merge-base", "--is-ancestor", held, commit]) ?? (git.text(["merge-base", "--is-ancestor", held, commit]) === undefined ? undefined : 0);
  if (status === 0) return true;
  if (status === 1) return !wholeHistory(git, commit);
  return !goneFromWholeHistory(git, commit, held);
}

/** Per look (one `Git`), whether every ancestor of a commit can be read: walked once per commit, not once per refusal. */
const readable = new WeakMap<Git, Map<string, boolean>>();

function wholeHistory(git: Git, commit: string): boolean {
  const seen = readable.get(git) ?? new Map<string, boolean>();
  readable.set(git, seen);
  if (!seen.has(commit)) seen.set(commit, git.text(["rev-list", "--quiet", commit]) !== undefined);
  return seen.get(commit)!;
}

/**
 * Whether `held` is missing from the repository while every ancestor of `commit` is there. The door's git reads no graft
 * or shallow list (`NO_GRAFTS`), so `rev-list` walks the true parents and fails where one of them is missing, as in a
 * shallow copy: then nothing is known and the answer is no. Borrowed objects stop the door before (`historyRewrites`).
 */
function goneFromWholeHistory(git: Git, commit: string, held: string): boolean {
  if (git.text(["cat-file", "--batch-check"], `${held}\n`)?.trim() !== `${held} missing`) return false;
  return wholeHistory(git, commit);
}

/**
 * Whether waiting work at `held`, which `commit` contains, was taken out again by an undo of the app that `commit` holds
 * too, with the same rule the door uses for a kept move (`clearingUndos`): the step of rf/integration's first-parent line
 * that brought `held` in (the oldest one that contains it, also where `held` came inside other work's merge, within
 * LINE_DEPTH steps of the tip) has an undo after it on that line that put back every path it changed, and `commit` contains both. Git never merges a commit it holds already, so `held` cannot come back by another
 * merge of itself. Anything that cannot be read means no.
 */
function undoneOnLine(projectId: string, git: Git, commit: string, held: string): boolean {
  return undoOnLine(projectId, git, commit, held) !== undefined;
}

/** The undo `undoneOnLine` finds: its commit, or the merge itself where that merge changed nothing; undefined where none. */
function undoOnLine(projectId: string, git: Git, commit: string, held: string): string | undefined {
  const tip = objectId(git, `refs/heads/${INTEGRATION_BRANCH}`);
  if (!tip || !OBJECT_ID.test(held)) return undefined;
  // The step that brought it in, also where it came inside other work's merge (`stepThatBrought`).
  const found = stepThatBrought(git, tip, held);
  const merge = found?.line[found.index];
  if (!found || !merge || objectId(git, `${merge}^2`) === undefined) return undefined;
  const later = found.line.slice(0, found.index);
  const ancestor = (one: string, other: string) => git.text(["merge-base", "--is-ancestor", one, other]) !== undefined;
  // The merge brought it in: its first parent does not hold it, and the commit holds the merge.
  if (ancestor(held, `${merge}^1`) || !ancestor(merge, commit)) return undefined;
  const undos = clearingUndos(projectId, [merge], undefined, git).get(merge) ?? [];
  const undo = undos.find((one) => one === NOTHING_TO_UNDO || (one !== merge && later.includes(one) && ancestor(one, commit)));
  return undo === NOTHING_TO_UNDO ? merge : undo;
}

/**
 * Whether `commit` holds a refused commit `held` (decision 0066, "One rule for every no"): it contains it, or that cannot
 * be told, and it does not hold the app's undo of the step that brought it in. The undo is looked for (`undoOnLine`);
 * found, its commit is kept on the refusal (`undoneBy`), and from then on a commit that holds it passes by git alone, with
 * no audit window; one that does not (rf/integration set back past it) is looked at as before. That holds only while no
 * later step puts the undone content back: a step the app did not make stops the door anyway (`madeByApp`), and no undo
 * of the app ever does (`refusalSet` takes out the step an undo in its set undid, with it).
 */
function holdsRefused(projectId: string, git: Git, commit: string, work: WaitingWork, held: string): boolean {
  if (!containsOrUnknown(git, commit, held)) return false;
  // A "Yes, the change stays out" clears it only while none of the refused step's files is back in its version (U1 to U3
  // of the review of dbd3165b); where git cannot tell, it holds.
  if (work.undoneBy && containsSurely(git, commit, work.undoneBy)) return work.restsOn ? restBack(git, commit, work.restsOn) !== false : false;
  // Not found yet, or rf/integration was set back past it and the app undid that step once more: looked for again.
  const undo = undoOnLine(projectId, git, commit, held);
  if (!undo) return true;
  if (undo !== work.undoneBy) updateRefused(projectId, { sessionId: work.sessionId, commit: held }, { undoneBy: undo });
  return false;
}

/**
 * Whether `commit` holds waiting work at `held`: it contains it, or that cannot be told, and no undo of the app it holds
 * took it out again (`undoneOnLine`).
 */
function holdsWaiting(projectId: string, git: Git, commit: string, held: string): boolean {
  return containsOrUnknown(git, commit, held) && !undoneOnLine(projectId, git, commit, held);
}

/**
 * The commits of waiting work: its own, else, for a record of older code that stored none, the session's work each of
 * the app's kept moves of it merged (the second parent of its merge, from the app's own list), else the tip of the
 * session's branch, taken once, the first time the app looks at that record, and stored on it (`recordedTip`): the branch
 * no longer matters after that. None where the session had no branch then: it is in nothing and stops nothing. Undefined
 * where git, or an entry of that list, cannot be read: such work counts as contained in everything.
 */
function waitingCommits(projectId: string, git: Git, work: WaitingWork): string[] | undefined {
  if (work.commit) return [work.commit];
  // An entry that cannot be read may be one of this session's: then none is known.
  let stored: unknown;
  try {
    stored = JSON.parse(readMetadataValue(integrationKeptIntentsKey(projectId)) || "[]");
  } catch {
    return undefined;
  }
  if (!Array.isArray(stored) || !stored.every((entry) => isSavedMove(entry))) return undefined;
  const merges = (stored as KeptMove[]).filter((move) => move.sessionId === work.sessionId).map((move) => move.mergeCommit);
  if (!merges.length) return recordTip(git, work.sessionId);
  if (!merges.every((merge): merge is string => typeof merge === "string" && OBJECT_ID.test(merge))) return undefined;
  const commits = merges.map((merge) => objectId(git, `${merge}^2`));
  return commits.every((commit): commit is string => commit !== undefined) ? commits : undefined;
}

/**
 * The tip of a record of older code without a commit (`waitingCommits`), taken once and stored on the session; none where
 * there was no branch then. Undefined, and nothing stored, where git cannot be read: it is taken on a later look.
 */
function recordTip(git: Git, sessionId: string): string[] | undefined {
  const session = getSessionById(sessionId);
  const state = session?.integrationState;
  if (!session || !state) return [];
  if (state.recordedTip) return state.recordedTip.commit ? [state.recordedTip.commit] : [];
  const tip = branchTip(git, sessionId);
  if (!tip) return undefined;
  patchSession(sessionId, { integrationState: { ...state, recordedTip: { at: new Date().toISOString(), ...(tip[0] ? { commit: tip[0] } : {}) } } });
  logger.info("took the branch tip once for a record of older code without a commit", { projectId: session.projectId, sessionId, found: Boolean(tip[0]) });
  return tip;
}

/** The tip of the session's branch, as one commit; none where the branch is gone; undefined where git cannot be read. */
function branchTip(git: Git, sessionId: string): string[] | undefined {
  const session = getSessionById(sessionId);
  if (!session) return [];
  const listed = git.text(["for-each-ref", "--format=%(objectname)", `refs/heads/${handBackBranch(session)}`]);
  if (listed === undefined) return undefined;
  const tip = listed.split("\n")[0].trim();
  if (!tip) return [];
  return OBJECT_ID.test(tip) ? [tip] : undefined;
}

/** Why the door refuses a commit whose change it could not read as a whole (a file it could not read is an effect). */
export const UNREAD_CHANGE = "The app could not read all of what the change since main does, so it cannot tell whether it needs the owner.";
/** Why the door refuses a commit where judging it failed. */
export const COULD_NOT_JUDGE = "The app could not judge the commit.";
/** How the door's reason for an effect without a yes begins. */
export const WAITS_FOR_YES = "Waits for the owner's yes: ";
/** Why the door refuses a commit that holds work still asked about or reviewed. */
export const HOLDS_WAITING = "It holds work that is still asked about or reviewed.";
/** Why the door refuses a commit that holds work a person said no to. */
export const HOLDS_REFUSED = "It holds work a person said no to; it goes to main only once the app has taken that work out again.";

/** Whether `commit` holds `work` (`holdsWaiting` for each of its commits); yes where git cannot tell which they are. */
function holdsWork(projectId: string, git: Git, commit: string, work: WaitingWork): boolean {
  const commits = waitingCommits(projectId, git, work);
  return !commits || commits.some((held) => (work.refused ? holdsRefused(projectId, git, commit, work, held) : holdsWaiting(projectId, git, commit, held)));
}

/**
 * Another session's waiting work (`waitingWork`) that `commit`, the work of `sessionId`, brings in itself (`holdsWaiting`),
 * with the waiting commit it holds; refused work before other waiting work. The integration worker holds such work before any review is paid for. A waiting commit
 * that rf/integration's tip already contains does not count against it (decision 0066): every branch started there holds
 * it, and the door keeps it from `main` until the app's undo of it stands on the line (`holdsWork`, `undoneOnLine`).
 * Work whose commits cannot be read is left to the door too, which refuses what may hold it.
 */
export function heldWorkIn(projectId: string, sessionId: string, commit: string, mode?: GitRuntimeMode, onlyRefused = false): (WaitingWork & { held: string }) | undefined {
  const git = gitFor(projectId, mode);
  const tip = objectId(git, `refs/heads/${INTEGRATION_BRANCH}`);
  const me = getSessionById(sessionId);
  let waits: (WaitingWork & { held: string }) | undefined;
  for (const work of waitingWork(projectId)) {
    if (work.sessionId === sessionId || (onlyRefused && !work.no) || (waits && !work.no)) continue;
    for (const held of waitingCommits(projectId, git, work) ?? []) {
      if (tip && containsSurely(git, tip, held)) continue;
      // Two sessions with exactly the same commit: the older one is asked, the other waits for it. Not where a person
      // said no to that commit: then it is refused in every session.
      if (!work.no && held === commit && me && olderThan(me, getSessionById(work.sessionId))) continue;
      if (!(work.refused ? holdsRefused(projectId, git, commit, work, held) : holdsWaiting(projectId, git, commit, held))) continue;
      // Refused work first: what contains it is held for the person with no yes, also where its session is asked about too.
      if (work.no) return { ...work, held };
      waits = { ...work, held };
      break;
    }
  }
  return waits;
}

/** Whether session `one` was created before `other` (by id where both were created at once); yes where `other` is gone. */
export function olderThan(one: Pick<Session, "id" | "createdAt">, other: Pick<Session, "id" | "createdAt"> | undefined): boolean {
  if (!other) return true;
  return one.createdAt < other.createdAt || (one.createdAt === other.createdAt && one.id < other.id);
}

/**
 * The open reasons of waiting work that `commit`, the work of `sessionId`, brings in from a session that ended without a
 * person's no (decision 0066): that work no longer waits on its own, so nobody would be asked about it; the work that
 * contains it is judged as itself, with these reasons added to its own. Only where git can tell for sure that it contains
 * that work, and rf/integration's tip does not. Not "could not check" or "could not look": this merge, which holds that
 * content, is checked and looked at itself.
 */
export function endedWorkIn(projectId: string, sessionId: string, commit: string, mode?: GitRuntimeMode): MustAskEffect[] {
  const git = gitFor(projectId, mode);
  const tip = objectId(git, `refs/heads/${INTEGRATION_BRANCH}`);
  const noes = readHeldNoes(projectId);
  return listSessionsForProject(projectId).flatMap((other) => {
    const state = other.integrationState;
    const held = state?.mustAskHeld;
    if (other.id === sessionId || other.status !== "failed" || !state || state.status === "merged" || !held?.effects.length || saidNo(other, noes)) return [];
    const at = held.commit ?? state.triedCommit ?? state.heldSince?.commit;
    if (!at || !containsSurely(git, commit, at) || (tip && containsSurely(git, tip, at))) return [];
    const answered = held.commit ? mergeYeses(projectId, { sessionId: other.id, commit: held.commit, tree: held.tree, ...(held.base ? { base: held.base } : {}) }) : new Set<string>();
    // What the app or an owner could not check about that merge is checked again on this one, which holds its content.
    return held.effects.filter((effect) => isHoldReason(effect) && !answeredByNoYes(effect) && holdReasonKind(effect) !== "not_reviewed" && !answered.has(effect.fingerprint));
  });
}

/** Whether git shows that `commit` contains `held` (one ancestry check, no walk of the whole history). */
export function surelyContains(projectId: string, commit: string, held: string, mode?: GitRuntimeMode): boolean {
  return containsSurely(gitFor(projectId, mode), commit, held);
}

/** Whether `commit` contains `held`, as git can tell for sure. */
function containsSurely(git: Git, commit: string, held: string): boolean {
  return OBJECT_ID.test(held) && git.text(["merge-base", "--is-ancestor", held, commit]) !== undefined;
}

/** Whether parts of answers wait to be tried again: the integration worker then runs. */
export const hasUnfinishedAnswers = (projectId: string) => readUnfinished(projectId).some((entry) => !entry.gaveUp);

/**
 * A person's "send it back" for this session's work at `commit` that the app has not carried out yet: the work is not
 * combined meanwhile (lib/integration.ts) and nothing that holds it goes to main. The tree it was held with, else undefined.
 */
export function sentBackNotDone(projectId: string, sessionId: string, commit: string): string | undefined {
  return readUnfinished(projectId).find((entry) => entry.choice === "send_back" && entry.sessionId === sessionId && (entry.commit ?? commit) === commit && stillStands(projectId, entry))?.tree;
}

/**
 * Tries again each part of an answer that could not be carried out, from the stored answer, for exactly the merge it was
 * given for; drops what no longer stands. After MAX_ANSWER_TRIES the person is told once, the merge is in the next day's
 * question again, and a send-back keeps stopping the work until a later answer or the work itself changes. Runs inside
 * the integration worker, before anything is combined.
 */
export async function carryOutAnswers(projectId: string, decideHeld: DecideHeld, _deps: { mode?: GitRuntimeMode } = {}): Promise<void> {
  const entries = readUnfinished(projectId);
  if (!entries.length) return;
  const left: UnfinishedAnswer[] = [];
  for (const entry of entries) {
    if (!stillStands(projectId, entry)) continue;
    const state = getSessionById(entry.sessionId)!.integrationState!;
    // Queued meanwhile: a yes is carried out by that; a send-back puts it back on hold first (lib/integration.ts).
    if (state.status !== "awaiting_review") {
      if (entry.choice === "send_back") left.push(entry);
      continue;
    }
    if (entry.gaveUp) {
      left.push(entry);
      continue;
    }
    try {
      // A no is kept for its commit by the answer itself, carried out or not (lib/must-ask/held-noes.ts); a yes no
      // longer held at that result has nothing left to do.
      const result = await decideHeld(entry.sessionId, entry.tree, entry.choice, noAbout(projectId, entry.decisionId, entry.group, entry.commit));
      if (!result.done && result.outcome !== "not_waiting" && result.outcome !== "held_no") throw new Error(`not carried out: ${result.outcome}`);
      logger.info("part of an answer about work that waits was carried out on a later try", { projectId, decisionId: entry.decisionId, sessionId: entry.sessionId, group: entry.group, choice: entry.choice, done: result.done });
    } catch (error) {
      const tries = entry.tries + 1;
      logger.error("part of an answer about work that waits could not be carried out", { projectId, decisionId: entry.decisionId, sessionId: entry.sessionId, group: entry.group, choice: entry.choice, tries, error: serializeError(error) });
      left.push(tries >= MAX_ANSWER_TRIES ? gaveUp(projectId, { ...entry, tries }) : { ...entry, tries });
    }
  }
  // What an answer given meanwhile added is kept.
  writeUnfinished(projectId, [...left, ...readUnfinished(projectId).filter((entry) => !entries.some((one) => sameWork(one, entry)))]);
}

/** The one notice after MAX_ANSWER_TRIES: what is true, in plain words, with nothing for the person to do now. */
function gaveUp(projectId: string, entry: UnfinishedAnswer): UnfinishedAnswer {
  createAttentionItem({
    projectId,
    severity: "warning",
    key: `main-door-unfinished/${entry.decisionId}/${entry.group}`,
    title: "The app could not yet do what you answered for one change",
    detail: `Your answer is saved, but the app tried ${entry.tries} times to ${entry.choice === "send_back" ? "send one change back to an agent" : "go ahead with one change you allowed"} and could not. Nothing of that change goes in meanwhile. You are asked about it again in the next day's question. There is nothing for you to do now.`,
    link: `/projects/${projectId}/sessions/${entry.sessionId}`
  });
  return { ...entry, gaveUp: true };
}

/** What a person's answer about a held merge is about: its question, the commit it named, and what an undo would take out. */
export interface HeldAbout {
  decisionId: string;
  commit?: string;
  undo?: NonNullable<HeldNo["undo"]>;
}

/** Carries out a person's answer about one held merge (answerIntegrationReview, lib/integration.ts). */
export type DecideHeld = (sessionId: string, tree: string, optionId: "allow" | "send_back", about?: HeldAbout) => Promise<HeldAnswer> | HeldAnswer;

/** What an undo of one group of the day's question takes out, as "Undo" of that group would. */
function undoOf(item: AttentionItem, group: number, effects: readonly MustAskEffect[]): NonNullable<HeldNo["undo"]> {
  const action = item.decision!.action;
  const from = action.type === "record_only" && action.topic === "main_door" ? action.from : undefined;
  return { group, files: [...new Set(effects.flatMap(({ path }) => (path ? [path] : [])))], fingerprints: effects.map(({ fingerprint }) => fingerprint), what: effects.map(({ what }) => what), ...(from ? { from } : {}) };
}

/** `HeldAbout` for a stored part of an answer (`carryOutAnswers`), from its question where it is still there. */
function noAbout(projectId: string, decisionId: string, group: number, commit: string | undefined): HeldAbout {
  const item = getAttentionItem(decisionId);
  const action = item?.decision?.action;
  const fingerprints = new Set(action?.type === "record_only" && action.topic === "main_door" ? (action.groups?.[group]?.fingerprints ?? []) : []);
  return { decisionId, ...(commit ? { commit } : {}), ...(item && item.projectId === projectId ? { undo: undoOf(item, group, (item.decision?.mustAsk ?? []).filter(({ fingerprint }) => fingerprints.has(fingerprint))) } : {}) };
}

/** The answer to a question about work that waits before main. A yes needs nothing more: it is the stored answer itself. */
export async function answerMainDoor(
  item: AttentionItem,
  optionId: string,
  schedule: (projectId: string) => unknown,
  /** Lets a held merge be combined, or sends it back to an agent (answerIntegrationReview, lib/integration.ts). */
  decideHeld?: DecideHeld,
  deps: { mode?: GitRuntimeMode } = {}
): Promise<string> {
  const action = item.decision?.action;
  if (action?.type !== "record_only" || action.topic !== "main_door") return "Nothing to do.";
  const one = /^undo-(0|[1-9]\d{0,3})$/.exec(optionId);
  // Before anything else: "Not now" lets no held merge be combined and undoes nothing.
  if (optionId === LATER) return "Nothing changed. Everything keeps waiting, and you are asked again tomorrow.";
  if (optionId !== "allow" && optionId !== "revert" && !one) return "Nothing was changed.";
  const effects = item.decision!.mustAsk ?? [];
  // Groups, or the whole question as one when it was asked before questions held groups.
  const groups = action.groups ?? [{ files: action.files, culprits: action.culprits, fingerprints: effects.map(({ fingerprint }) => fingerprint) }];
  const chosen = optionId === "allow" ? [] : one ? [Number(one[1])] : groups.map((_group, index) => index);
  if (chosen.some((index) => !groups[index])) return "Nothing was changed.";
  // Merges that waited for this answer: kept out when undone, and otherwise free to be combined, where the integration
  // worker still finds the person's yes itself before it combines anything. Each on its own: one that fails stops none of
  // the others, and is tried again by itself from the stored answer (`carryOutAnswers`).
  const notes: string[] = [];
  const unfinished: UnfinishedAnswer[] = [];
  // Held merges whose answer was carried out as given; only these are reported as done.
  const carried = new Set<number>();
  const sentBack = new Set<number>();
  for (const [index, { held, fingerprints, unchecked }] of groups.entries()) {
    if (!held) continue;
    const choice = chosen.includes(index) ? "send_back" : "allow";
    // What the app could not check is never let in by an answer: it keeps waiting, and the app keeps trying.
    if (choice === "allow" && unchecked) continue;
    try {
      if (!decideHeld) throw new Error("nothing to carry out the answer with");
      const mine = new Set(fingerprints);
      const result = await decideHeld(held.sessionId, held.tree, choice, { decisionId: item.id, ...(held.commit ? { commit: held.commit } : {}), undo: undoOf(item, index, effects.filter(({ fingerprint }) => mine.has(fingerprint))) });
      if (result.done) {
        carried.add(index);
        if (result.outcome === "sent_back") sentBack.add(index);
        notes.push(result.said);
      } else if (result.outcome === "held_no") {
        // A no kept for its commit, carried out as soon as it can be (lib/must-ask/held-noes.ts).
        notes.push(result.said);
      } else if (result.outcome === "not_waiting" && choice === "allow") {
        // No longer held at that result: a yes lets nothing in that was not shown.
        notes.push("One change had changed since this question. Your yes counts for it only where nothing new came up; otherwise it is asked about again.");
      } else {
        throw new Error(`not carried out: ${result.outcome}`);
      }
    } catch (error) {
      logger.error("part of an answer about work that waits could not be carried out", { projectId: item.projectId, decisionId: item.id, sessionId: held.sessionId, group: index, choice, error: serializeError(error) });
      unfinished.push({ decisionId: item.id, group: index, sessionId: held.sessionId, tree: held.tree, ...(held.commit ? { commit: held.commit } : {}), choice, tries: 1 });
    }
  }
  if (unfinished.length) {
    try {
      writeUnfinished(item.projectId, [...readUnfinished(item.projectId).filter((entry) => !unfinished.some((one) => sameWork(one, entry))), ...unfinished]);
    } catch (error) {
      // Never read as saved what was not (the door fix): nothing more of the answer is carried out, and it is asked again.
      logger.error("an unfinished part of an answer about work that waits could not be saved", { projectId: item.projectId, decisionId: item.id, error: serializeError(error) });
      const said = notes.filter(Boolean).map((note) => ` ${note}`).join("");
      return `${NOT_FINISHED_START} for the work of ${unfinished.map(({ sessionId }) => sessionId).join(", ")}. That work still waits, nothing more of your answer was carried out, and the next day's question asks again about what is left.${said}`;
    }
  }
  const said = notes.filter(Boolean).map((note) => ` ${note}`).join("");
  const working = unfinished.length ? `Your answer is saved. The app is still working on ${groups.length === 1 ? "the change" : `${unfinished.length} of ${groups.length} changes`} and tries again by itself.` : "";
  if (optionId === "allow") return working ? `${working}${said}` : `Allowed; it may go ahead. A later change of the same thing asks again.${said}`;
  const requests = readReverts(item.projectId);
  // Groups of combined work the question offered no undo (`offeredUndo`): nothing is filed for them, and they are asked again.
  const skipped: number[] = [];
  for (const index of chosen) {
    const { files, culprits, fingerprints, held } = groups[index];
    if (held) continue;
    // Only what the question offered to undo, by the same record it showed (the last look at 68f567bb).
    if (!offeredUndo(groups[index], effects)) {
      skipped.push(index);
      continue;
    }
    if (requests.some((request) => request.decisionId === item.id && (request.group ?? 0) === index)) continue;
    const mine = new Set(fingerprints);
    requests.push({ decisionId: item.id, group: index, files, culprits, fingerprints, ...(action.from ? { from: action.from } : {}), what: effects.filter(({ fingerprint }) => mine.has(fingerprint)).map(({ what }) => what), tries: 0 });
  }
  writeMetadataValue(revertsKey(item.projectId), JSON.stringify(requests));
  schedule(item.projectId);
  const several = groups.length > 1;
  const plural = several && skipped.length > 1;
  const it = plural ? "them" : "it";
  const cannot = skipped.length ? ` ${several ? skipped.map((index) => index + 1).join(", ") : "It"} cannot be undone: the app cannot tell which work brought ${it} in. ${plural ? "They keep" : "It keeps"} waiting, and you are asked about ${it} again in the next day's question.` : "";
  if (working) return `${working}${said}${cannot}`;
  if (chosen.every((index) => groups[index].held || skipped.includes(index))) {
    // Said as it is: nothing was undone where nothing could be, and the person is asked again (the last look at 68f567bb).
    if (!chosen.some((index) => groups[index].held)) return `Nothing was undone: the app cannot tell which work brought ${plural ? "these changes" : "it"} in, so it cannot take ${it} out by itself. Nothing of ${it} goes live, and you are asked about ${it} again in the next day's question.${said}`;
    // Said to be sent back only where it was.
    if (!chosen.every((index) => groups[index].held ? carried.has(index) : true)) return `Your answer is saved.${said}${cannot}`;
    if (!chosen.every((index) => groups[index].held ? sentBack.has(index) : true)) return `Your answer is carried out.${said}${cannot}`;
    return `${one ? `Sent ${Number(one[1]) + 1} back to an agent; the rest may go ahead.` : "Sent back to an agent."}${said}${cannot}`;
  }
  const undone = skipped.length ? chosen.filter((index) => !groups[index].held && !skipped.includes(index)).map((index) => index + 1).join(", ") : "";
  return one
    ? `The app undoes ${Number(one[1]) + 1} on ${INTEGRATION_BRANCH} with a commit of its own, at the next run of its integration worker; the rest may go ahead.${said}`
    : `The app undoes ${undone || "it"} on ${INTEGRATION_BRANCH} with a commit of its own, at the next run of its integration worker.${said}${cannot}`;
}

/**
 * Whether the day's question offered to undo a group of combined work: as the question stored it (`undoable`), so that the
 * answer undoes exactly what it offered; for a question of older code, where it names a step or file and no effect of it
 * could not be read as a whole (what such a question offered no undo for).
 */
function offeredUndo(group: { files: readonly string[]; culprits: readonly string[]; fingerprints: readonly string[]; undoable?: boolean }, effects: readonly MustAskEffect[]): boolean {
  if (typeof group.undoable === "boolean") return group.undoable;
  const mine = new Set(group.fingerprints);
  return (group.culprits.length > 0 || group.files.length > 0) && !effects.some(({ key, fingerprint }) => mine.has(fingerprint) && UNREAD_WHOLE.has(key));
}

/**
 * Carries out the undos asked for, in the order they were answered. Each is one commit on rf/integration that puts every
 * file the undone steps changed back to what it was before the first of them, checked to leave the files of the effects
 * as they are on main; the branch moves only from the tip it was built on. Runs inside the integration worker. Returns
 * the new tip, when one was made.
 */
export async function applyRequestedReverts(projectId: string, deps: { mode?: GitRuntimeMode; check?: (commit: string) => Promise<boolean | undefined> } = {}): Promise<string | undefined> {
  const requests = readReverts(projectId);
  if (!requests.length) return undefined;
  const git = gitFor(projectId, deps.mode);
  const read = mainOf(projectId, git, deps.mode);
  // Not a try: the undos wait, and the next run tries again.
  if ("reason" in read) {
    noteUnreadMain(projectId, "Undoing the work you rejected", read.reason);
    return undefined;
  }
  // A checkout whose history is rewritten: no undo is tried, none counts as a try, and the next run tries again. Joined
  // with the stricter reading: a graft or shallow list, which the door's reads ignore and only tell of, also makes it wait.
  const rewritten = historyRewrites(projectId, deps);
  if (rewritten) {
    noteUndoWaits(projectId, "stops" in rewritten ? rewritten.stops : rewritten.notice);
    return undefined;
  }
  let head: string | undefined;
  // What this run leaves of each request it started with (`from`), so that only those are replaced at the end.
  const left: Array<{ from: RevertRequest; to: RevertRequest }> = [];
  // Every file that takes effect at the merge, whatever is on the list for it: the same rule as the merge's hold.
  const guarded = (path: string) => takesEffectAtMerge({ path, key: `undo:${path}` });
  for (const started of requests) {
    let request = started;
    const leave = (to: RevertRequest) => left.push({ from: started, to });
    // A kept merge's own undo that failed the project's checks is tried again by its own route once the wait after that
    // check is over (G1 of the review of fddc1633); its question stays until it lands. So is one that could not be made
    // because it would bring back another refused change, at each run. A clash or a version that was never there stays as
    // it is.
    let retried: RevertRequest | undefined;
    if (request.noOf && request.only && (request.noUndo === NO_UNDO_WHY.checks || request.noUndo === NO_UNDO_WHY.restsBoth) && !checkWaits(request, Date.now())) {
      retried = request;
      const { noOf: _of, noUndo: _why, ...own } = request;
      request = own;
    }
    // The undo of a no is the app's own, never an agent's, and a person decides where it takes other work out with it.
    if (request.noOf) {
      const done = await undoRefusal(projectId, git, request, read.main, guarded, deps.check);
      head = done.commit ?? head;
      if (done.left) leave(done.left);
      continue;
    }
    // An agent is at it: nothing else is tried meanwhile, and what it undoes is not asked about again.
    if (agentAtWork(request, Date.now())) {
      leave(noteLongWait(projectId, request, Date.now()));
      continue;
    }
    // The agent's work took it out: done. Not for the undo of a person's no, which only the app's own undo or a person's yes ends.
    if (request.agentTasks?.length && (await undoneAlready(projectId, git, request, read.main))) {
      recordAutopilotEvent({ projectId, ruleId: REVERTED_RULE, kind: "automatic", summary: "Work the owner rejected was taken out by an agent", outcome: `Agent tasks: ${request.agentTasks.join(", ")}.`, refs: { decisionId: request.decisionId } });
      createAttentionItem({ projectId, severity: "info", title: "A change you said no to was taken out", detail: `You said no to a change, and an agent took it out. Nothing of it goes live. There is nothing for you to do.\n\n${request.what.map((said) => `- ${redactText(said)}`).join("\n")}` });
      continue;
    }
    const kept = keptRefusal(projectId, git, request);
    // The wait after a check of a kept merge's undo that could not be run (G1 of the review of fddc1633): nothing is tried meanwhile.
    if (kept && checkWaits(request, Date.now())) {
      leave(request);
      continue;
    }
    const done = await revertOne(projectId, git, request, read.main, guarded, kept ? (deps.check ?? (async () => undefined)) : undefined);
    if (done.ok) {
      head = done.commit ?? head;
      if (request.asked) withdrawOpen(projectId, request.asked.decisionId);
      const noOf = retried?.noOf;
      const refusedOne = noOf ? readRefused(projectId).find((entry) => entry.sessionId === noOf.sessionId && entry.commit === noOf.commit) : undefined;
      if (refusedOne) closeNoUndoNotices(projectId, refusedOne);
      continue;
    }
    if ("checksNotRun" in done && done.checksNotRun) {
      leave(checkTried(projectId, retried ?? request, Date.now(), true));
      continue;
    }
    // Taking it out, also with the refused step a "Yes, the change stays out" rests on, could not be made: never to an
    // agent, whose merge passes no undo's check, and not counted as a try. A no asks the person with that reason (its
    // earlier question, which gave another reason, goes); anything else ends as a kept merge's undo gives up, told once
    // in plain words, and the door keeps refusing (known gap 115).
    if ("rests" in done && done.rests) {
      const again = retried?.noUndo === NO_UNDO_WHY.restsBoth;
      if (retried?.asked && !again) withdrawOpen(projectId, retried.asked.decisionId);
      const { asked: _old, ...fresh } = request;
      const asked = request.only ? keptNoUndo(projectId, git, again ? request : fresh, NO_UNDO_WHY.restsBoth) : undefined;
      if (asked) {
        leave(asked);
        continue;
      }
      recordAutopilotEvent({ projectId, ruleId: REVERTED_RULE, kind: "blocked", summary: "Could not undo work the owner rejected", outcome: done.reason, refs: { decisionId: request.decisionId, ...(done.tip ? { tip: done.tip } : {}) } });
      noteRestsBoth(projectId, request);
      continue;
    }
    // A retry that failed another way stays the no's, with its question, and waits again (the review of aedbc2cc).
    if (retried && !("failsChecks" in done && done.failsChecks)) {
      leave(checkTried(projectId, retried, Date.now(), false));
      continue;
    }
    // A kept merge a person said no to whose undo fails the project's checks: the person is asked (`keptNoUndo`), and its
    // undo is checked again once the wait after that check is over (`undoRefusal`).
    const failed = "failsChecks" in done && done.failsChecks ? keptNoUndo(projectId, git, checkTried(projectId, request, Date.now(), false), NO_UNDO_WHY.checks) : undefined;
    if (failed) {
      leave(failed);
      continue;
    }
    if (!done.toAgent) {
      // Only a clash counts as a try; anything else in the way waits, said once, and the next run tries again.
      if (!done.clash) {
        noteUndoWaits(projectId, done.reason);
        leave(request);
        continue;
      }
      // Said once, at the first clash. Counted in total, on whatever tips: other merges moving the tip never put it off.
      if (!request.clashNoticed) noteClash(projectId, request);
      const tries = request.tries + 1;
      if (tries < MAX_REVERT_TRIES) {
        leave({ ...request, tries, clashNoticed: true, ...(done.tip ? { clashTip: done.tip } : {}) });
        continue;
      }
      if (request.only) {
        // A person's no to that merge's session: the person is asked instead, and it stays (`keptNoUndo`).
        const asked = keptNoUndo(projectId, git, { ...request, tries }, "taking out the app's merge of that work clashes with later work");
        if (asked) {
          leave(asked);
          continue;
        }
        // Given up: not tried again on this tip; on a later one once more, with no new notice (askUndo). Not given to an
        // agent: the door counts only the app's own undo commit of that merge (`clearingUndos`), see known gap 115.
        recordAutopilotEvent({ projectId, ruleId: REVERTED_RULE, kind: "blocked", summary: "Could not undo work the owner rejected", outcome: done.reason, refs: { decisionId: request.decisionId, ...(done.tip ? { tip: done.tip } : {}) } });
        noteGaveUp(projectId, request);
        continue;
      }
    }
    // A kept merge a person said no to is never given to an agent: the person is asked (`keptNoUndo`).
    const keptAsked = request.only ? keptNoUndo(projectId, git, request, NO_UNDO_WHY.unseen) : undefined;
    if (keptAsked) {
      leave(keptAsked);
      continue;
    }
    // Never a step for the person (decision 0066): the job goes to an agent, and after it failed twice the person is
    // asked again in the next day's question, which says that they said no before.
    const handed = handToAgent(projectId, request, done.reason);
    if (handed) leave(handed);
  }
  // A refusal whose step came out in another one's set this run (L1 of the review of fddc1633): its request and open
  // question go now, not at the next run.
  const out = readRefused(projectId);
  const kept = left.filter(({ to: request }) => {
    if (!request.noOf || out.some((refusal) => refusal.sessionId === request.noOf!.sessionId && refusal.commit === request.noOf!.commit && !refusal.undoneBy)) return true;
    if (request.asked) withdrawOpen(projectId, request.asked.decisionId);
    return false;
  });
  // The checks of an undo can take many minutes, and a person may answer meanwhile (an "Undo it" in the day's question,
  // a no filed anew): the list is read again and only the requests this run started with, still exactly as it read them,
  // are replaced by what it left of them; one added or changed meanwhile stays as it is now, so the newer word wins, and
  // one removed meanwhile stays removed (the join's review of 2026-12-27).
  inWriteTransaction(() => {
    const done = new Set<RevertRequest>();
    const next: RevertRequest[] = [];
    for (const entry of readReverts(projectId)) {
      const text = JSON.stringify(entry);
      const from = requests.find((one) => !done.has(one) && JSON.stringify(one) === text);
      if (!from) {
        next.push(entry);
        continue;
      }
      done.add(from);
      next.push(...kept.filter((one) => one.from === from).map(({ to }) => to));
    }
    writeMetadataValue(revertsKey(projectId), JSON.stringify(next));
  });
  return head;
}

/** How long main may wait for an agent's undo before the person, and the operator, are told. */
export const LONG_WAIT_HOURS = 24;

/**
 * Once main has waited LONG_WAIT_HOURS for an agent to take out a change the person said no to, counted from their answer,
 * says so once, in plain words: what waits, and that the app is still at it. Nothing to do; any account of the project,
 * the operator's included, sees it.
 */
function noteLongWait(projectId: string, request: RevertRequest, now: number): RevertRequest {
  if (request.waitNoticed || !request.agentTasks?.length) return request;
  const answered = Date.parse(getAttentionItem(request.decisionId)?.decision?.answer?.answeredAt ?? request.agentSince ?? "");
  if (!(now - answered > LONG_WAIT_HOURS * 3_600_000)) return request;
  createAttentionItem({
    projectId,
    severity: "warning",
    title: "Finished work has waited a day for a change you said no to be taken out",
    detail: `You said no to a change more than a day ago. An agent is still taking it out, because the app could not do that by itself without also taking out later work. Until it is done, nothing finished since then goes live: it all waits. The app is still working on it, and there is nothing for you to do.\n\n${request.what.map((said) => `- ${redactText(said)}`).join("\n")}`,
    recommendation: "Nothing to do. If the agents cannot take it out, the app asks you about it again."
  });
  recordAutopilotEvent({ projectId, ruleId: REVERTED_RULE, kind: "blocked", summary: "Main has waited a day for an agent's undo of work the owner rejected", outcome: `Agent tasks: ${request.agentTasks.join(", ")}.`, refs: { decisionId: request.decisionId } });
  return { ...request, waitNoticed: true };
}

/**
 * Gives an undo the app could not make to an agent, as a task; undefined when agents had it MAX_AGENT_TASKS times already,
 * and then it is dropped, so that the next day's question asks about it again.
 */
function handToAgent(projectId: string, request: RevertRequest, reason: string, live = false): RevertRequest | undefined {
  const tasks = request.agentTasks ?? [];
  const what = request.what.map((said) => `- ${redactText(said)}`).join("\n");
  if (tasks.length >= MAX_AGENT_TASKS) {
    // The undo of a person's no is never asked about again: the refusal stays and keeps the door shut (rule 1 of "One
    // rule for every no"), and the one honest notice goes out; known gap 115 covers the way out.
    if (request.noOf) {
      recordAutopilotEvent({ projectId, ruleId: REVERTED_RULE, kind: "blocked", summary: "Could not undo work a person said no to; the operator is needed", outcome: redactText(reason), refs: { decisionId: request.decisionId } });
      noteGaveUp(projectId, request);
      return undefined;
    }
    createAttentionItem({
      projectId,
      severity: "info",
      title: "A change you said no to is asked about again",
      detail: `You said no to a change, but neither the app nor an agent could take it out without also taking out later work. Nothing of it goes live meanwhile. You are asked about it again in the next day's question.\n\n${what}`
    });
    recordAutopilotEvent({ projectId, ruleId: REVERTED_RULE, kind: "blocked", summary: "Could not undo work the owner rejected; asked again", outcome: redactText(reason), refs: { decisionId: request.decisionId } });
    return undefined;
  }
  const sessions = sessionsOf(projectId, request.culprits);
  const asked = new Date().toISOString();
  const task = createImprovementTaskFromPlaybook({
    projectId,
    title: `Take out a change the project's owner said no to: ${redactText(request.what[0] ?? "see the details").slice(0, 160)}`,
    detail: [
      live ? "The project's owner said no to this change after it went live, so it must be taken out again:" : "The project's owner said no to this change, so it must not go live:",
      what,
      "",
      `It came into ${INTEGRATION_BRANCH} with ${request.culprits.map((step) => step.slice(0, 12)).join(", ")}${sessions.length ? ` (${sessions.join(", ")})` : ""}, in: ${request.files.map((file) => redactText(file)).join(", ") || "files the app could not name"}.`,
      `The app could not take it out by itself: ${redactText(reason)}`
    ].join("\n"),
    recommendation: `Take out exactly what those merges changed, on top of ${INTEGRATION_BRANCH} as it is now, and keep every later change. Change nothing else.`,
    reviewKey: `main-door-undo:${request.decisionId}:${request.group ?? 0}:${tasks.length + 1}`,
    labels: ["undo"],
    ...(live ? { priority: LIVE_UNDO_PRIORITY } : {}),
    triageKept: true,
    sourceSessionId: "app"
  });
  if (!task) return { ...request, tries: 0 };
  // Only a new task is told: a no to live work files its undo at every run, and the review key finds the same task.
  if (task.createdAt >= asked) recordAutopilotEvent({ projectId, ruleId: REVERTED_RULE, kind: "automatic", summary: "Gave an agent the undo of work the owner rejected", outcome: redactText(reason), refs: { decisionId: request.decisionId, taskId: task.id } });
  if (task.createdAt >= asked) logger.info("an undo the app could not make went to an agent", { projectId, decisionId: request.decisionId, taskId: task.id });
  return { ...request, tries: 0, agentTasks: [...tasks, task.id], agentSince: new Date().toISOString() };
}

/**
 * The files of `tree` that differ from `before` and take effect at the merge (`guarded`: `takesEffectAtMerge`, every
 * file under `docs/`, AGENTS.md, package.json, .npmrc, the test helpers, the mockups, .gitattributes and the rest), each
 * at a version no commit from `main` to the tip had; undefined when that could not be read. An undo may only put such a
 * file back to a version that was there, which passed the merge's own hold (decisions 0062 and 0066): a revert git
 * combines could write a mix nobody saw.
 */
function unseenVersions(git: Git, before: string, tree: string, line: readonly string[], guarded: (path: string) => boolean): string[] | undefined {
  const listed = git.text(["diff-tree", "-r", "-z", "--no-renames", "--name-only", before, tree]);
  if (listed === undefined) return undefined;
  const changed = listed.split("\0").filter(Boolean).filter(guarded);
  const entry = (commit: string, file: string): string | undefined => {
    const found = treeEntry(git, commit, file);
    return found === undefined ? undefined : found ? found.join(" ") : "none";
  };
  const unseen: string[] = [];
  for (const file of changed) {
    const now = entry(tree, file);
    if (now === undefined) return undefined;
    const seen = new Set<string>();
    for (const commit of line) {
      const was = entry(commit, file);
      if (was === undefined) return undefined;
      seen.add(was);
    }
    if (!seen.has(now)) unseen.push(file);
  }
  return unseen;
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

/** The key of an undo's notice of `kind`, one per request: a notice with it is raised once, also after a person closed it. */
const undoNoticeKey = (kind: "clash" | "gave-up" | "rests", request: RevertRequest) => `undo-${kind}/${createHash("sha256").update(`${request.decisionId}\0${request.group ?? 0}`).digest("hex").slice(0, 32)}`;

/** Raises an undo's notice once per request, whatever became of an earlier one (a notice with its key, in any state). */
function noteOnce(projectId: string, key: string, notice: { title: string; detail: string; recommendation?: string }): void {
  if (listAttentionItems({ projectIds: [projectId] }).some((item) => item.key === key)) return;
  createAttentionItem({ projectId, severity: "warning", key, ...notice });
}

/**
 * Says once, at an undo's first clash, in plain words: what must not go live is still in the shared version, until it
 * is out nothing goes live, nothing is lost, and the app goes on trying.
 */
function noteClash(projectId: string, request: RevertRequest): void {
  const what = request.what.map((said) => `- ${redactText(said)}`).join("\n");
  noteOnce(projectId, undoNoticeKey("clash", request), {
    title: "Work that must not go live could not be taken out yet",
    detail: `${request.only ? "Work that must not go live" : "Work you said no to"} is still in the shared version of the project, and the app could not take it out by itself yet, because later work changed the same files. Until it is out, nothing goes live, other finished work included; no work is lost. ${request.only ? "The app tries again by itself, and tells you if it cannot." : "The app goes on trying by itself, and gives the job to an agent if it cannot. There is nothing for you to do."}\n\n${what}`
  });
  logger.warn("an undo clashed with later work; told once, tried again", { projectId, decisionId: request.decisionId });
}

/**
 * Says once, when the app's own undo of a kept merge gave up: it cannot take that work out by itself, and no agent's
 * work would count (known gap 115), so a person asks the operator to.
 */
function noteGaveUp(projectId: string, request: RevertRequest): void {
  const what = request.what.map((said) => `- ${redactText(said)}`).join("\n");
  noteOnce(projectId, undoNoticeKey("gave-up", request), {
    title: "Work that must not go live needs the operator to take it out",
    detail: `Work that must not go live is still in the shared version of the project, and the app could not take it out by itself: later work changed the same files. Until it is out, nothing goes live, other finished work included; no work is lost. The app tries once more by itself when the shared version changes, but that is not likely to help.\n\n${what}`,
    recommendation: "Ask the operator to take it out."
  });
}

/**
 * Says once, where an undo could not be made because taking the work out would bring back another change a person said
 * no to and the app could not take out both together: never given to an agent, so a person asks the operator to.
 */
function noteRestsBoth(projectId: string, request: RevertRequest): void {
  const what = request.what.map((said) => `- ${redactText(said)}`).join("\n");
  noteOnce(projectId, undoNoticeKey("rests", request), {
    title: "Work that must not go live needs the operator to take it out",
    detail: `Work that must not go live is still in the shared version of the project, and the app could not take it out by itself: ${NO_UNDO_WHY.restsBoth}. It is not given to an agent, whose work could bring that change back. Until then, it does not go live without a person's yes; no work is lost.\n\n${what}`,
    recommendation: "Ask the operator to take it out."
  });
  logger.warn("an undo would bring back another refused change and could not take out both; told once", { projectId, decisionId: request.decisionId });
}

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

/**
 * One undo, built from object ids with no merge: a commit on the tip of rf/integration whose tree is the tip's with
 * files put back. One the app asked for by itself (`only`) takes out exactly its merge (`exactUndo`) or nothing. One a
 * person asked for puts back every file the undone steps changed to what it was where its question judged from, and
 * only when those steps are exactly the merges that brought the change in: when later work changed the same files, an
 * agent gets the job (decision 0066). No file that takes effect at the merge is put at a version that was never there
 * (`unseenVersions`). The branch moves only from the tip it was built on.
 */
async function revertOne(projectId: string, git: Git, request: RevertRequest, main: string, guarded: (path: string) => boolean, gate?: (commit: string) => Promise<boolean | undefined>): Promise<{ ok: true; commit?: string } | (RevertFailure & { toAgent?: true; failsChecks?: true; checksNotRun?: true; rests?: true })> {
  const tip = objectId(git, `refs/heads/${INTEGRATION_BRANCH}`);
  if (!tip) return { ok: false, reason: "The integration branch could not be read." };
  // The whole line since main, also past MAX_STEPS: what an undo takes out can be anywhere on it.
  const line = tip === main ? [] : wholeLine(git, main, tip);
  const files = line && filesOfSteps(git, line);
  if (!line || !files) return { ok: false, reason: `The steps of ${INTEGRATION_BRANCH} since main could not be read.` };
  // What came before the commit its question judged from was allowed: it stays, and the files go back to that commit.
  const base = request.from && line.includes(request.from) ? request.from : main;
  const steps = line.slice(line.indexOf(base) + 1);
  const culprits = request.culprits.filter((step) => steps.includes(step));
  const before = git.text(["rev-parse", "--verify", `${tip}^{tree}`])?.trim();
  if (!before) return { ok: false, reason: `${INTEGRATION_BRANCH} could not be read.` };
  const seen = [main, ...line];
  // Where the undo would take away what a "Yes, the change stays out" rests on, it is built again with that refused step
  // too (`rested`, newest step first through `revertSet`), until nothing breaks: each round adds a step, so it ends (the
  // lead operator session's decision about T1 to T3 of the review of the S1 change). Where even that cannot be made, it
  // never goes to an agent (`rests`).
  const rested: string[] = [];
  const both = (reason: string) => ({ ok: false as const, rests: true as const, tip, reason });
  const unread = { ok: false as const, reason: "Whether the undo would bring back another change a person said no to could not be read." };
  for (;;) {
    const taken = [...culprits, ...rested];
    const closure = revertSet(steps, files, { files: request.files, culprits: taken });
    if (!closure.steps.length) {
      logger.info("nothing left to undo", { projectId, decisionId: request.decisionId });
      return { ok: true };
    }
    const direct = steps.filter((step) => taken.includes(step) || (files.get(step) ?? []).some((file) => request.files.includes(file)));
    const later = (list: readonly string[]) => list.some((step) => !taken.includes(step));
    let undo: { steps: string[] };
    let changes: Map<string, Entry | null>;
    if (request.only && !rested.length) {
      if (culprits.length !== 1) return { ok: false, reason: "The undo names no single merge to take out." };
      const exact = exactUndo(git, tip, culprits[0]!);
      if ("ok" in exact) return exact;
      undo = { steps: culprits };
      changes = exact.changes;
    } else {
      // Later work is never taken out with it (decision 0066), and no undo is combined by git: when the steps to undo are
      // more than the merges that brought the change in, an agent takes out only this change instead; never where a
      // refused step had to come out with it.
      if (request.only && culprits.length !== 1) return { ok: false, reason: "The undo names no single merge to take out." };
      if (later(direct) || later(closure.steps)) {
        if (rested.length) return both(NO_UNDO_WHY.restsBoth);
        // Never to an agent where its merge would take away what a "Yes, the change stays out" rests on.
        const touched = touchedRests(projectId, git, tip, [...new Set([...direct, ...closure.steps])], files);
        if (touched === undefined) return unread;
        if (touched.length) {
          if (touched.some((step) => !steps.includes(step))) return both(NO_UNDO_WHY.restsBoth);
          rested.push(...touched);
          continue;
        }
        return { ok: false, toAgent: true, reason: "Later work changed the same files." };
      }
      undo = closure;
      changes = new Map<string, Entry | null>();
      for (const [file, step] of closure.files) {
        const listed = git.text(["--literal-pathspecs", "ls-tree", "-r", "-z", "--full-tree", `${step}^1`, "--", file]);
        if (listed === undefined) return { ok: false, reason: `A file of the undone work could not be read: ${redactText(file)}.` };
        const entry = parseEntries(listed).find(({ name }) => name === file);
        changes.set(file, entry ?? null);
      }
    }
    const written = writeUndo(git, tip, before, changes, seen, guarded, undoMessage(projectId, request, undo.steps), Boolean(request.only) && !rested.length);
    if ("nothing" in written) return { ok: true };
    if ("reason" in written) {
      const toAgent = !request.only && Boolean(written.outside || written.unseen);
      if (rested.length && (written.outside || written.unseen)) return both(NO_UNDO_WHY.restsBoth);
      if (toAgent) {
        const touched = touchedRests(projectId, git, tip, undo.steps, files);
        if (touched === undefined) return unread;
        if (touched.length) return both(NO_UNDO_WHY.restsBoth);
      }
      if (written.outside) return request.only ? { ok: false, clash: true, tip, reason: written.reason } : { ok: false, toAgent: true, reason: written.reason };
      return written.unseen ? { ok: false, toAgent: true, reason: written.reason } : { ok: false, reason: written.reason };
    }
    const commit = written.commit;
    const broken = brokenRests(projectId, git, tip, commit, undo.steps);
    // Git cannot tell: neither a clash nor a rest; the request waits for the next run.
    if (broken === undefined) return unread;
    const fresh = broken.filter((step) => !rested.includes(step));
    if (fresh.length) {
      if (fresh.some((step) => !steps.includes(step))) return both(NO_UNDO_WHY.restsBoth);
      rested.push(...fresh);
      continue;
    }
    // The effects' files are as they were where the question judged from again.
    const still = request.files.length ? git.text(["--literal-pathspecs", "diff-tree", "-r", "-z", "--no-renames", "--name-only", base, commit, "--", ...request.files]) : "";
    if (still === undefined) return { ok: false, reason: "The files the undo puts back could not be read." };
    if (still.split("\0").some(Boolean)) return rested.length ? both(NO_UNDO_WHY.restsBoth) : { ok: false, clash: true, tip, reason: "The undo would not have put the files back as they were before." };
    // The undo of a person's no passes the project's checks before it lands (E1 of the review of f6e5482f).
    if (gate) {
      const passed = await gate(commit);
      if (passed === undefined) return { ok: false, checksNotRun: true, reason: "The project's checks could not be run on the undo." };
      if (!passed) return { ok: false, failsChecks: true, reason: NO_UNDO_WHY.checks };
      // The checks can take many minutes: a kept merge whose no a person lifted meanwhile ("Let the change in after all",
      // `markKeptLetIn`) is not taken out, and its request ends, as it would have before the checks (the join's review).
      const move = request.only ? readKeptMoves(projectId).find((one) => one.mergeCommit === request.culprits[0]) : undefined;
      if (request.only && !(move && keptNo(move))) {
        logger.info("a kept merge's no was lifted while the checks of its undo ran; nothing was taken out", { projectId, decisionId: request.decisionId });
        return { ok: true };
      }
    }
    const landed = landUndo(projectId, git, tip, commit, undo.steps, request);
    if (landed === "rests") return both(NO_UNDO_WHY.restsBoth);
    if (landed === "unknown") return unread;
    if (landed !== true) return { ok: false, reason: `${INTEGRATION_BRANCH} moved while the undo was made.` };
    return { ok: true, commit };
  }
}

/** The undo commit's message: what the owner said no to, the steps undone and whose they were. */
function undoMessage(projectId: string, request: RevertRequest, steps: readonly string[]): string {
  const sessions = sessionsOf(projectId, steps);
  return [
    "Undo work the owner rejected before it went live",
    "",
    `The project's owner said it should not go live: ${request.what.map((what) => redactText(what)).join(" ")}`.slice(0, 2000),
    `Undone: ${steps.map((step) => step.slice(0, 12)).join(", ")}${sessions.length ? ` (${sessions.join(", ")})` : ""}.`,
    "",
    `RF-Undone-For-Decision: ${request.decisionId}`
  ].join("\n");
}

/**
 * An undo commit on `tip` whose tree is `before` (the tip's tree) with every path of `changes` put back to its entry,
 * built from object ids, not moved anywhere: `nothing` where the steps left nothing behind. Refused where a file put
 * back is not exactly its entry, where a file that takes effect at the merge would be at a version that was never there
 * (`unseen`), or where any other path would change (`outside`, later work taken out with it): checked before the branch
 * moves, for every undo, and with `every` each path of `changes` must change.
 */
function writeUndo(git: Git, tip: string, before: string, changes: ReadonlyMap<string, Entry | null>, seen: readonly string[], guarded: (path: string) => boolean, message: string, every: boolean): { commit: string } | { nothing: true } | { reason: string; unseen?: true; outside?: true } {
  const tree = putBack(git, before, changes);
  if (!tree) return { reason: "The undone tree could not be written." };
  // Every file put back is as it was before the first undone step that changed it, nothing lost on the way.
  const written = entriesAt(git, tree, [...changes.keys()]);
  if (!written) return { reason: "The undone tree could not be read." };
  for (const [file, entry] of changes) if (!sameEntry(written.get(file), entry)) return { reason: `The undo would not have put ${redactText(file)} back.` };
  // The undone steps left nothing behind, as when a later one took the change back.
  if (tree === before) return { nothing: true };
  // Every file the undo changes, not only the rejected ones: nothing is written that would put a protected file that
  // takes effect at the merge at a version nobody allowed.
  const unseen = unseenVersions(git, before, tree, seen, guarded);
  if (!unseen) return { reason: "The files the undo would change could not be read." };
  if (unseen.length) return { unseen: true, reason: `The undo would put ${unseen.map((file) => redactText(file)).join(", ")} at a version that was never there.` };
  const commit = git.text([...IDENTITY, "commit-tree", "--no-gpg-sign", tree, "-p", tip, "-m", message])?.trim();
  if (!commit || !OBJECT_ID.test(commit)) return { reason: "The undo commit could not be written." };
  const onlyThose = exactlyPutBack(git, tip, commit, changes, every);
  if (onlyThose === undefined) return { reason: "What the undo commit changes could not be read." };
  if (!onlyThose) return { outside: true, reason: "Later work in the same folders would have been taken out with it." };
  return { commit };
}

/** Whether `ancestor` is in the history of `commit` (or is it); undefined where git cannot tell. */
function isAncestor(git: Git, ancestor: string, commit: string): boolean | undefined {
  if (ancestor === commit) return true;
  if (git.status) {
    const status = git.status(["merge-base", "--is-ancestor", ancestor, commit]);
    return status === 0 ? true : status === 1 ? false : undefined;
  }
  const base = git.text(["merge-base", ancestor, commit])?.trim();
  return base === undefined ? undefined : base === ancestor;
}

/**
 * The refused steps whose "Yes, the change stays out" (`restsOn`, S1 of the review of aedbc2cc) the undo `commit`, built
 * on `tip` and taking out `steps`, would take away: it takes out a step after the refused step up to the tip that answer
 * was carried out at, by ancestry, without the refused step itself, and changes a file of the refused step. Undefined
 * where git cannot tell. The undo is then built again with those steps (`withRests`).
 */
function brokenRests(projectId: string, git: Git, tip: string, commit: string, steps: readonly string[]): string[] | undefined {
  const names = (listed: string | undefined) => (listed === undefined ? undefined : new Set(listed.split("\0").filter(Boolean)));
  let changed: Set<string> | undefined;
  const broken = new Set<string>();
  for (const refusal of readRefused(projectId)) {
    const rest = refusal.restsOn;
    if (!rest || steps.includes(rest.from)) continue;
    const held = isAncestor(git, rest.to, tip);
    if (held === undefined) return undefined;
    if (!held) continue;
    let between = false;
    for (const step of steps) {
      const after = step !== rest.from && isAncestor(git, rest.from, step);
      if (after === undefined) return undefined;
      if (!after) continue;
      const upTo = isAncestor(git, step, rest.to);
      if (upTo === undefined) return undefined;
      if (upTo) {
        between = true;
        break;
      }
    }
    if (!between) continue;
    changed ??= names(git.text(["diff-tree", "-r", "-z", "--no-renames", "--name-only", tip, commit]));
    const own = names(git.text(["diff-tree", "-r", "-z", "--no-renames", "--name-only", `${rest.from}^1`, rest.from]));
    if (!changed || !own) return undefined;
    if ([...own].some((file) => changed!.has(file))) broken.add(rest.from);
  }
  return [...broken];
}

/**
 * The refused steps whose "Yes, the change stays out" an undo of `steps` would likely take away, read from what each
 * step changed (`files`) without building it: a step after the refused step up to the tip it rests on that changed one of
 * the refused step's files. Asked before an undo is given to an agent, whose merge passes no undo's check: such an undo
 * is built by the app with the refused step instead, or not at all. Undefined where git cannot tell.
 */
function touchedRests(projectId: string, git: Git, tip: string, steps: readonly string[], files: ReadonlyMap<string, readonly string[]>): string[] | undefined {
  const touched = new Set<string>();
  for (const refusal of readRefused(projectId)) {
    const rest = refusal.restsOn;
    if (!rest || steps.includes(rest.from)) continue;
    const held = isAncestor(git, rest.to, tip);
    if (held === undefined) return undefined;
    if (!held) continue;
    const own = git.text(["diff-tree", "-r", "-z", "--no-renames", "--name-only", `${rest.from}^1`, rest.from]);
    if (own === undefined) return undefined;
    const ownFiles = new Set(own.split("\0").filter(Boolean));
    for (const step of steps) {
      if (!(files.get(step) ?? []).some((file) => ownFiles.has(file))) continue;
      const after = isAncestor(git, rest.from, step);
      const upTo = after && isAncestor(git, step, rest.to);
      if (after === undefined || upTo === undefined) return undefined;
      if (upTo) touched.add(rest.from);
    }
  }
  return [...touched];
}

/**
 * Moves rf/integration from `tip` to the undo `commit`, only if it is still at `tip` and it takes away nothing a "Yes, the
 * change stays out" rests on (`brokenRests`, the one place every undo of the app passes), and records it as the app's
 * undo of `steps` (what the door counts, `undosOf`), with the person's notice in plain words. A refusal whose rest's own
 * step is in `steps` holds this undo from then on, in the same write (`restsOn` goes). "moved" where the branch had
 * moved, "rests" where it would take a rest away, "unknown" where git could not tell.
 */
function landUndo(projectId: string, git: Git, tip: string, commit: string, steps: readonly string[], request: RevertRequest, also?: () => void): true | "moved" | "rests" | "unknown" {
  const broken = brokenRests(projectId, git, tip, commit, steps);
  if (broken === undefined) return "unknown";
  if (broken.length) return "rests";
  if (git.text(["update-ref", "--no-deref", `refs/heads/${INTEGRATION_BRANCH}`, commit, tip]) === undefined) return "moved";
  const sessions = sessionsOf(projectId, steps);
  inWriteTransaction(() => {
    writeMetadataValue(`integration_head:${projectId}`, commit);
    for (const refusal of readRefused(projectId)) if (refusal.restsOn && steps.includes(refusal.restsOn.from)) updateRefused(projectId, refusal, { undoneBy: commit, restsOn: undefined });
    also?.();
    recordAutopilotEvent({ projectId, ruleId: REVERTED_RULE, kind: "automatic", summary: `Undid work the owner rejected on ${INTEGRATION_BRANCH}`, outcome: `Reverted ${steps.length} merge${steps.length === 1 ? "" : "s"}${sessions.length ? ` (${sessions.join(", ")})` : ""} in ${commit.slice(0, 12)}.`, refs: { commit, decisionId: request.decisionId, undone: steps.join(",") } });
  });
  // Plain words (decision 0066), and still whose work it was.
  const whose = sessions.length ? ` It was the work of ${sessions.length === 1 ? "session" : "sessions"} ${sessions.join(", ")}; what ${sessions.length === 1 ? "that session" : "those sessions"} did is kept and can be used again.` : "";
  // A person's word only where a person gave it (the join's review of 2026-12-27): a no's own refusal by a person, an
  // answer to the day's question, or a person's no to a merge the app kept after a stop (`askUndo`); never the app's own
  // no to such a merge (its session was stopped) or a refusal the app kept.
  const refusal = request.noOf ? readRefused(projectId).find((entry) => entry.sessionId === request.noOf!.sessionId && entry.commit === request.noOf!.commit) : undefined;
  const move = request.only ? readKeptMoves(projectId).find((one) => request.decisionId === `kept-move:${one.sessionId}:${one.mergeCommit}`) : undefined;
  const person = request.noOf ? Boolean(refusal && refusedByPerson(refusal)) : request.only ? Boolean(move && keptNo(move) && keptNo(move)!.why !== STOPPED) : true;
  createAttentionItem({
    projectId,
    severity: "info",
    title: person ? "A change you said no to was taken out" : "A change that must not go live was taken out",
    detail: `${person ? "You said no to a change, so the app took it out again." : request.noOf ? "A change that was kept out was taken out again." : "The app took out again a merge of its own that must not go live."} Nothing of it goes live. There is nothing for you to do.${whose}\n\n${request.what.map((said) => `- ${redactText(said)}`).join("\n")}`
  });
  logger.info("work the owner rejected was undone", { projectId, decisionId: request.decisionId, undone: steps.length });
  return true;
}

/**
 * Whether `commit` differs from `tip` only in paths of `changes`, each to its entry there, and with `every` in each of
 * them; undefined when that could not be read. A path outside `changes` is later work the undo would take out with it,
 * such as another session's file under a folder the undone merge made where a file was.
 */
function exactlyPutBack(git: Git, tip: string, commit: string, changes: ReadonlyMap<string, Entry | null>, every: boolean): boolean | undefined {
  const listed = git.text(["diff-tree", "-r", "-z", "--raw", "--no-renames", "--no-abbrev", "--ignore-submodules=none", tip, commit]);
  if (listed === undefined) return undefined;
  const fields = listed.split("\0");
  if (fields.at(-1) === "") fields.pop();
  const seen = new Set<string>();
  for (let index = 0; index < fields.length; index += 2) {
    const meta = /^:[0-7]{6} ([0-7]{6}) [0-9a-f]{40,64} ([0-9a-f]{40,64}) [A-Z]$/.exec(fields[index]!);
    const path = fields[index + 1];
    if (!meta || path === undefined || !changes.has(path) || !sameEntry(entryOf(meta[1]!, meta[2]!, path), changes.get(path))) return false;
    seen.add(path);
  }
  return !every || [...changes.keys()].every((path) => seen.has(path));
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

/**
 * Where the undo of a no stands, for the Dashboard, read from what the runs and answers stored (no git, nothing decided
 * here), the person's answer first: its question still open (`asked`, with its id); answered by a person, other than
 * "Not now", and newer than the last check of its undo (`answered`: the next run goes on from that answer,
 * `answerRefusedUndo`); an answer that cannot be used (an account that is not a person's, or a time that cannot be read),
 * which counts for nothing (`reask`: the next run asks a person again); a person's "Not now" (`later`); the
 * checks of its undo waiting until a time (`checkTries`, `checkWaits`; `at` absent where that time cannot be read);
 * otherwise the app's own work.
 */
export type UndoStage = { kind: "asked"; decisionId: string } | { kind: "answered" } | { kind: "reask" } | { kind: "later" } | { kind: "checks"; at?: string } | { kind: "app" };

function undoStage(request: RevertRequest, now: number): UndoStage {
  const item = request.asked ? getAttentionItem(request.asked.decisionId) : undefined;
  if (item?.status === "open") return { kind: "asked", decisionId: item.id };
  const answer = item?.decision?.answer;
  if (answer && !personAnswered(answer)) return { kind: "reask" };
  if (answer?.optionId === LATER) return { kind: "later" };
  // An answer older than the last check of the undo was taken up already: the wait of the checks is what stands (the
  // review of 7e3b8320); a newer answer is carried out at the next run.
  if (answer && !(request.checkTries && Date.parse(request.checkTries.at) > Date.parse(answer.answeredAt))) return { kind: "answered" };
  const retry = checkRetryAt(request);
  if (retry !== undefined && Number.isNaN(retry)) return { kind: "checks" };
  if (retry !== undefined && checkWaits(request, now)) return { kind: "checks", at: new Date(retry).toISOString() };
  return { kind: "app" };
}

/**
 * For the Dashboard's panel (lib/dashboard/now-facts.ts), read only. The undo requests waiting (`readReverts`), each with
 * its question and group (as in an agent's task key, `handToAgent`), whose no it carries out (`noOf`), whether the app
 * asked for it itself (`only`, `askUndo`), and for a no where its undo stands (`undoStage`): while any such request waits,
 * the run combines no work (`refusedUndoWaits`).
 */
export function undoRequestsForDashboard(projectId: string, now: Date = new Date()): Array<{ decisionId: string; group: number; noOf?: { sessionId: string; commit: string }; only: boolean; stage?: UndoStage }> {
  return readReverts(projectId).map((request) => ({ decisionId: request.decisionId, group: request.group ?? 0, ...(request.noOf ? { noOf: { sessionId: request.noOf.sessionId, commit: request.noOf.commit }, stage: undoStage(request, now.getTime()) } : {}), only: request.only === true }));
}

/** For the Dashboard, read only: the parts of answers to the day's question still to be carried out that still stand and were not given up (`readUnfinished`, `stillStands`). */
export function unfinishedAnswersForDashboard(projectId: string): Array<{ sessionId: string; choice: "allow" | "send_back" }> {
  return readUnfinished(projectId).flatMap((entry) => (!entry.gaveUp && stillStands(projectId, entry) ? [{ sessionId: entry.sessionId, choice: entry.choice }] : []));
}

/** For the Dashboard, read only: the merges held for the day's question, by the same conditions the question uses (`heldMerges`). */
export function heldMergesForDashboard(projectId: string, now: Date = new Date()): ReturnType<typeof heldMerges> {
  return heldMerges(projectId, now);
}
