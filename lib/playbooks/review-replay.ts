/**
 * Replays past finished-work reviews of one owner on another model and effort, for a person to compare before the owner
 * is switched (scripts/replay-owner-reviews.mjs, docs/PLAYBOOKS.md). It runs the app's own review code
 * (`readSessionChange`, `reviewChangeAsOwner`) on a private database and a private clone:
 *
 * - the app's database is opened read-only to freeze what the reviews need, and written only to add ledger rows;
 * - everything the review code records goes to the private database, which `RF_DB_PATH` must already name;
 * - the clone has no remote, and the reviewer reads a worktree of it at the reviewed commit.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";

import { defaultCheckoutRunner } from "@/lib/autonomy/finished-work";
import type { ClaudeOneShotInput, ClaudeOneShotResult } from "@/lib/claude/one-shot";
import { projectLoginKey } from "@/lib/claude/one-shot-login";
import { getDb, resolveDatabasePath } from "@/lib/db/connection";
import { classifyUsageLimit } from "@/lib/dispatch/usage-limit";
import { HARDENING_ARGS } from "@/lib/git-runtime";
import { getPlaybookRun, getSessionById, writeMetadataValue } from "@/lib/mock-db";
import { ownerMatches, readSessionChange, reviewChangeAsOwner, withIntegrationRequests } from "@/lib/playbooks/owner-review";
import { makeProjectDirectory } from "@/lib/project-files";
import { ensureProjectUnixIdentity } from "@/lib/project-user-runtime";
import { INTEGRATION_BRANCH } from "@/lib/integration-state";
import { sharedCheckoutPath } from "@/lib/session-workspace";
import type { AttentionItem, InstructionProposal, OwnerVerdict, Playbook, PlaybookEffort, PlaybookRun, Session } from "@/lib/types";
import { previousRound } from "@/lib/workflows/steps/delivery";
import { listThread, threadContext } from "@/lib/workflows/thread";
import type { ThreadMessage, WorkflowRun } from "@/lib/workflows/types";

export const REPLAY_USAGE_SOURCE = "review_replay" as const;
/** Sessions where the owner caught real problems: always replayed, every round. */
export const DEFAULT_ALWAYS = ["s-1395", "s-1440", "s-1484", "s-1492"];
const GIT_TIMEOUT_MS = 120_000;
/** The review step posts its message right after its run ends; a review of a merge posts none. */
const STEP_MESSAGE_WINDOW_MS = 20_000;
const MAX_FAILURES_IN_A_ROW = 3;
/** Files that would steer the reviewer's own CLI: a commit that has any is not replayed. */
const CLI_FILES = [".claude", ".mcp.json", "CLAUDE.md", "CLAUDE.local.md"];

export interface ReplayOptions {
  name: string;
  projectId: string;
  ownerTemplateKey: string;
  model: string;
  effort: PlaybookEffort;
  /** How many reviews in all, those of `always` included. */
  limit: number;
  always: string[];
  /** Everything this replay may spend, over all its batches. */
  ceilingUsd: number;
  perRunUsd: number;
  perRunTurns: number;
  perRunMinutes: number;
}

/** One past review with what its prompt was built from, as far as the records still tell. */
export interface FrozenReview {
  run: PlaybookRun;
  session: Session;
  workflowRun: WorkflowRun;
  /** The thread before the review step started. */
  messages: ThreadMessage[];
  approvals: AttentionItem[];
  /** What the review step made of the verdict (weakened policies, cut material and so on). */
  gate?: string;
  judged?: { commit: string; from: string };
  always: boolean;
  /** Known differences from the original prompt. */
  notes: string[];
}

export interface FrozenReplay {
  options: ReplayOptions;
  createdAt: string;
  playbook: Playbook;
  proposals: InstructionProposal[];
  /** Rows the review code looks up, unchanged. */
  rows: Array<{ type: string; id: string; json: string }>;
  reviews: FrozenReview[];
}

export interface ReplayResult {
  runId: string;
  sessionId: string;
  status: "answered" | "malformed" | "failed" | "not_rebuilt" | "usage_limit" | "checked";
  detail?: string;
  commit?: string;
  commitSource?: "recorded" | "inferred";
  notes: string[];
  verdict?: OwnerVerdict;
  gate?: string;
  costUsd?: number;
  /** Claude was started but its cost is not known: the run's whole cap counts towards the ceiling. */
  costUnknown?: boolean;
  turns?: number;
  seconds?: number;
  promptChars?: number;
  outputTokens?: number;
}

type LogLine = { kind: "start"; runId: string; at: string } | { kind: "done"; at: string; result: ReplayResult };
export type OneShot = (input: ClaudeOneShotInput) => Promise<ClaudeOneShotResult>;

export interface ReplayPaths {
  /** The app's own database: read, and given ledger rows, nothing else. */
  liveDb: string;
  /** The project's shared checkout, cloned from and never written. */
  liveRepo: string;
  /** Private to root: the frozen selection, the results and the working database. */
  stateDir: string;
}

const planFile = (paths: ReplayPaths) => join(paths.stateDir, "selection.json");
const resultsFile = (paths: ReplayPaths) => join(paths.stateDir, "results.jsonl");

function samePath(a: string, b: string): boolean {
  const real = (path: string) => (existsSync(path) ? realpathSync(path) : resolve(path));
  return real(a) === real(b);
}

/** Every record of the review code goes to `RF_DB_PATH`: it must not be the app's own database. */
export function assertPrivateDatabase(paths: ReplayPaths): void {
  if (samePath(resolveDatabasePath(), paths.liveDb)) throw new Error("The replay's working database is the app's own database. Nothing was done.");
}

// --- Freezing the selection ---

const msOf = (iso: string | undefined) => (iso ? Date.parse(iso) : Number.NaN);

/** What a review of the merge had asked for before `run`, when the work came back from it: rebuilt from the owners' verdicts. */
function mergeRequestsBefore(run: PlaybookRun, sameSession: readonly PlaybookRun[], isStepReview: (run: PlaybookRun) => boolean, names: ReadonlyMap<string, string>): string[] {
  const earlier = sameSession.filter((other) => other.createdAt < run.createdAt);
  const lastStep = earlier.filter((other) => other.playbookId === run.playbookId && isStepReview(other)).at(-1);
  // The owners of one merge are asked one after the other; those of the step before it all start at once.
  const merges = earlier.filter((other) => !isStepReview(other) && (!lastStep || msOf(other.createdAt) > msOf(lastStep.finishedAt) + 60_000));
  const lastOf = new Map<string, PlaybookRun>();
  for (const merge of merges) lastOf.set(merge.playbookId, merge);
  return [...lastOf.values()].flatMap((merge) => {
    const verdict = merge.owner?.verdict;
    return verdict?.decision === "request_changes" ? verdict.reasons.map((reason) => `${names.get(merge.playbookId) ?? merge.playbookId}: ${reason}`) : [];
  });
}

export function freezeReplay(options: ReplayOptions, paths: ReplayPaths, now = new Date()): FrozenReplay {
  const live = new Database(paths.liveDb, { readonly: true, fileMustExist: true });
  try {
    live.pragma("busy_timeout = 10000");
    const all = <T>(type: string) => (live.prepare("SELECT json FROM records WHERE type = ?").all(type) as Array<{ json: string }>).map((row) => JSON.parse(row.json) as T);
    const row = (type: string, id: string) => live.prepare("SELECT type, id, json FROM records WHERE type = ? AND id = ?").get(type, id) as FrozenReplay["rows"][number] | undefined;
    const playbooks = all<Playbook>("playbook").filter((entry) => entry.projectId === options.projectId);
    const playbook = playbooks.find((entry) => entry.templateKey === options.ownerTemplateKey);
    if (!playbook) throw new Error(`The project has no playbook ${options.ownerTemplateKey}.`);
    const names = new Map(playbooks.map((entry) => [entry.id, entry.name]));
    const workflowRuns = new Map(all<WorkflowRun>("workflow_run").filter((entry) => entry.projectId === options.projectId).map((entry) => [entry.id, entry]));
    const threads = new Map<string, ThreadMessage[]>();
    for (const message of all<ThreadMessage>("workflow_message")) threads.set(message.runId, [...(threads.get(message.runId) ?? []), message]);
    const stepMessage = (run: PlaybookRun): { workflowRun: WorkflowRun; message: ThreadMessage } | undefined => {
      for (const workflowRun of workflowRuns.values()) {
        if (workflowRun.subject.sessionId !== run.owner?.sessionId) continue;
        const own = new Set(workflowRun.steps.filter((step) => step.uses === "delivery.owner_review").map((step) => step.id));
        const template = playbooks.find((entry) => entry.id === run.playbookId)?.templateKey;
        const message = (threads.get(workflowRun.id) ?? []).find((entry) => {
          const after = msOf(entry.createdAt) - msOf(run.finishedAt);
          const step = workflowRun.steps.find((candidate) => candidate.id === entry.stepId);
          return entry.kind === "step" && own.has(entry.stepId ?? "") && step?.params?.templateKey === template && after >= -1000 && after < STEP_MESSAGE_WINDOW_MS;
        });
        if (message) return { workflowRun, message };
      }
      return undefined;
    };
    const reviews = all<PlaybookRun>("playbook_run")
      .filter((run) => run.projectId === options.projectId && run.owner?.kind === "review" && run.owner.sessionId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const bySession = new Map<string, PlaybookRun[]>();
    for (const run of reviews) bySession.set(run.owner!.sessionId!, [...(bySession.get(run.owner!.sessionId!) ?? []), run]);
    const own = reviews
      .filter((run) => run.playbookId === playbook.id && run.status === "completed" && run.owner?.verdict)
      .flatMap((run) => {
        const step = stepMessage(run);
        return step ? [{ run, ...step }] : [];
      })
      .reverse();
    const named = own.filter(({ run }) => options.always.includes(run.owner!.sessionId!));
    // The first batch then holds one round of every named session: the latest where the owner asked for changes, if any.
    const first = options.always.flatMap((id) => {
      const rounds = named.filter(({ run }) => run.owner!.sessionId === id);
      const pick = rounds.find(({ run }) => run.owner!.verdict!.decision === "request_changes") ?? rounds[0];
      return pick ? [pick] : [];
    });
    const wanted = [...first, ...named.filter((entry) => !first.includes(entry))];
    const chosen = [...wanted, ...own.filter((entry) => !wanted.includes(entry)).slice(0, Math.max(0, options.limit - wanted.length))];
    const sessions = new Map(all<Session>("session").map((entry) => [entry.id, entry]));
    const approvals = all<AttentionItem>("attention_item").filter((item) => item.kind === "decision" && item.decision?.action.type === "approve_plan" && item.decision.answer);
    const isStepReview = (run: PlaybookRun) => Boolean(stepMessage(run));
    const frozen = chosen.flatMap(({ run, workflowRun, message }): FrozenReview[] => {
      const session = sessions.get(run.owner!.sessionId!);
      if (!session) return [];
      const notes: string[] = [];
      const data = Object.values(workflowRun.states).map((state) => state.data).find((entry) => (entry?.runIds as string[] | undefined)?.includes(run.id)) as { startSeq?: number; judged?: FrozenReview["judged"] } | undefined;
      const thread = (threads.get(workflowRun.id) ?? []).sort((a, b) => a.seq - b.seq);
      const startSeq = data?.startSeq ?? Math.max(0, ...thread.filter((entry) => entry.createdAt <= run.createdAt).map((entry) => entry.seq)) + 1;
      const messages = thread.filter((entry) => entry.seq < startSeq);
      const requests = mergeRequestsBefore(run, bySession.get(session.id) ?? [], isStepReview, names);
      if (requests.length) notes.push("What the review of the merge had asked for was rebuilt from the owners' verdicts.");
      const reply = messages.filter((entry) => entry.kind === "step" && entry.stepId === "develop").at(-1)?.summary;
      return [
        {
          run,
          session: {
            ...session,
            worktreePath: undefined,
            integrationState: requests.length ? { status: "changes_requested", attempts: 1, queuedAt: run.createdAt, updatedAt: run.createdAt, reviewRequests: requests } : undefined,
            agentTurn: { state: "idle", updatedAt: run.createdAt, ...(reply ? { replyText: reply } : {}) }
          },
          workflowRun,
          messages,
          approvals: approvals.filter((item) => item.decision!.action.type === "approve_plan" && (item.decision!.action as { sessionId?: string }).sessionId === session.id && item.decision!.answer!.answeredAt <= run.createdAt),
          gate: message.verdict,
          judged: data?.judged ? { commit: data.judged.commit, from: data.judged.from } : undefined,
          always: options.always.includes(session.id),
          notes
        }
      ];
    });
    return {
      options,
      createdAt: now.toISOString(),
      playbook,
      proposals: all<InstructionProposal>("instruction_proposal").filter((proposal) => proposal.ownerPlaybookId === playbook.id),
      rows: [row("project", options.projectId), row("intervention_policy", options.projectId), ...(live.prepare("SELECT type, id, json FROM records WHERE type = 'agent'").all() as FrozenReplay["rows"])].flatMap((entry) => (entry ? [entry] : [])),
      reviews: frozen
    };
  } finally {
    live.close();
  }
}

/** The frozen selection of this replay: made once, then the same for every batch. */
export function openReplay(options: ReplayOptions, paths: ReplayPaths): FrozenReplay {
  assertPrivateDatabase(paths);
  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  if (existsSync(planFile(paths))) {
    const frozen = JSON.parse(readFileSync(planFile(paths), "utf8")) as FrozenReplay;
    for (const key of ["projectId", "ownerTemplateKey", "model", "effort"] as const) {
      if (frozen.options[key] !== options[key]) throw new Error(`The replay "${options.name}" was started with ${key} ${frozen.options[key]}, not ${options[key]}. Use another name.`);
    }
    return { ...frozen, options: { ...options, limit: frozen.options.limit, always: frozen.options.always } };
  }
  const frozen = freezeReplay(options, paths);
  writeFileSync(planFile(paths), JSON.stringify(frozen), { mode: 0o600 });
  return frozen;
}

/**
 * The app's record of the login it saved for the project (lib/claude/one-shot-login.ts), copied so that the replay's own
 * database knows it. It is a fingerprint, not the token.
 */
export function copyLoginRecord(projectId: string, paths: ReplayPaths): void {
  assertPrivateDatabase(paths);
  const live = new Database(paths.liveDb, { readonly: true, fileMustExist: true });
  try {
    const row = live.prepare("SELECT value FROM metadata WHERE key = ?").get(projectLoginKey(projectId)) as { value: string } | undefined;
    if (row) writeMetadataValue(projectLoginKey(projectId), row.value);
  } finally {
    live.close();
  }
}

// --- The private clone ---

async function git(projectId: string, cwd: string, args: string[]): Promise<string> {
  const result = await defaultCheckoutRunner({ projectId, cwd, command: "git", args: [...HARDENING_ARGS, "--no-replace-objects", ...args], timeoutMs: GIT_TIMEOUT_MS });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr.trim().split("\n").at(-1)?.slice(0, 300) ?? "no reason given"}`);
  return result.stdout;
}

/**
 * A clone under the private code root, made and owned by the project's user, with the live branches as `refs/live/*`
 * and no remote. It borrows the live repository's objects, so it copies none and git only reads there.
 */
export async function preparePrivateClone(projectId: string, paths: ReplayPaths): Promise<string> {
  const repo = sharedCheckoutPath(projectId);
  if (samePath(repo, paths.liveRepo)) throw new Error("The replay's code root is the app's own. Nothing was done.");
  if (existsSync(join(repo, ".git"))) return repo;
  const parent = resolve(repo, "..");
  const identity = ensureProjectUnixIdentity(projectId);
  makeProjectDirectory(identity, parent);
  await git(projectId, parent, ["clone", "--quiet", "--shared", "--no-checkout", "--no-tags", paths.liveRepo, repo]);
  await git(projectId, repo, ["fetch", "--quiet", "--no-tags", ".", "+refs/remotes/origin/*:refs/live/*"]);
  await git(projectId, repo, ["remote", "remove", "origin"]);
  // The clone starts on whatever branch the live checkout is on, and git keeps a branch in use from being moved.
  await git(projectId, repo, ["symbolic-ref", "HEAD", "refs/heads/replay-unused"]);
  return repo;
}

/** The commit that was at the tip of `ref` at `at`, by first parents. */
async function tipAt(projectId: string, repo: string, ref: string, at: string): Promise<string | undefined> {
  const until = Math.floor(Date.parse(at) / 1000);
  const listed = await git(projectId, repo, ["log", "--first-parent", "--format=%H %ct", ref, "--"]).catch(() => "");
  return listed.split("\n").map((line) => line.split(" ")).find(([id, time]) => id && Number(time) <= until)?.[0];
}

async function judgedCommit(review: FrozenReview, repo: string): Promise<{ commit: string; from: string; source: "recorded" | "inferred" } | undefined> {
  const { projectId, id } = review.session;
  if (review.judged) {
    const known = await git(projectId, repo, ["cat-file", "-e", `${review.judged.commit}^{commit}`]).then(() => true, () => false);
    return known ? { ...review.judged, source: "recorded" } : undefined;
  }
  const commit = await tipAt(projectId, repo, `refs/live/rf/session-${id}`, review.run.createdAt);
  const base = await tipAt(projectId, repo, `refs/live/${INTEGRATION_BRANCH}`, review.run.createdAt);
  if (!commit || !base) return undefined;
  const from = (await git(projectId, repo, ["merge-base", base, commit]).catch(() => "")).trim();
  return from ? { commit, from, source: "inferred" } : undefined;
}

// --- One review ---

const REPLACED_TYPES = ["playbook", "playbook_version", "session", "workflow_run", "workflow_message", "attention_item", "instruction_proposal", "project", "intervention_policy", "agent"];

/** Fills the working database with one review as it was: nothing recorded after it, and the owner on the tested model. */
function loadReview(frozen: FrozenReplay, review: FrozenReview, worktreePath: string, instructionsBlob: string | undefined): void {
  const { options, playbook } = frozen;
  const at = review.run.createdAt;
  const db = getDb();
  const insert = db.prepare("INSERT OR REPLACE INTO records (type, id, json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)");
  const put = (type: string, id: string, value: unknown) => insert.run(type, id, typeof value === "string" ? value : JSON.stringify(value), at, at);
  db.transaction(() => {
    for (const type of REPLACED_TYPES) db.prepare("DELETE FROM records WHERE type = ?").run(type);
    for (const row of frozen.rows) put(row.type, row.id, row.json);
    put("playbook", playbook.id, {
      ...playbook,
      model: options.model,
      effort: options.effort,
      budget: { ...playbook.budget, maxBudgetUsd: options.perRunUsd, maxTurns: options.perRunTurns, timeoutMinutes: options.perRunMinutes },
      builderInstructions: playbook.builderInstructions && instructionsBlob ? { ...playbook.builderInstructions, blobId: instructionsBlob } : playbook.builderInstructions
    } satisfies Playbook);
    put("session", review.session.id, { ...review.session, worktreePath });
    put("workflow_run", review.workflowRun.id, review.workflowRun);
    for (const message of review.messages) put("workflow_message", message.id, message);
    for (const item of review.approvals) put("attention_item", item.id, item);
    for (const proposal of frozen.proposals) {
      const occurrences = proposal.occurrences.filter((entry) => entry.at < at);
      // Whether it was applied by then is not recorded: one changed since counts as still open.
      if (proposal.createdAt < at && occurrences.length) put("instruction_proposal", proposal.id, { ...proposal, occurrences, status: proposal.updatedAt > at ? "open" : proposal.status });
    }
  })();
}

const sameFiles = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().every((file, index) => file === [...b].sort()[index]);

/** Stands in for Claude when only the rebuild is checked. */
const checkOnly: OneShot = async () => ({ ok: false, code: "process_error", reason: "Check only: Claude was not started." });
/** The second check of a changed instructions file would be another Claude call: it is not replayed, so that file needs a person. */
const noJudge: OneShot = async () => ({ ok: false, code: "process_error", reason: "Not part of the replay." });

export async function replayReview(frozen: FrozenReplay, review: FrozenReview, repo: string, oneShot: OneShot | undefined, clock: () => number = Date.now): Promise<ReplayResult> {
  const { options, playbook } = frozen;
  const { projectId, id: sessionId } = review.session;
  const base = { runId: review.run.id, sessionId, notes: [...review.notes] };
  const notRebuilt = (detail: string, extra: Partial<ReplayResult> = {}): ReplayResult => ({ ...base, ...extra, status: "not_rebuilt", detail });
  const judged = await judgedCommit(review, repo);
  if (!judged) return notRebuilt("The commit it reviewed is not in the repository any more, or could not be told.");
  const at = { commit: judged.commit, commitSource: judged.source };
  const worktree = join(repo, "..", "worktrees", sessionId);
  try {
    const cliFiles = await git(projectId, repo, ["ls-tree", "-r", "--name-only", judged.commit, "--", ...CLI_FILES]);
    if (cliFiles.trim()) return notRebuilt("The reviewed commit has files that would steer the reviewer's own CLI.", at);
    await git(projectId, repo, ["update-ref", `refs/heads/${INTEGRATION_BRANCH}`, judged.from]);
    await git(projectId, repo, ["worktree", "add", "--quiet", "--force", "-B", `rf/session-${sessionId}`, worktree, judged.commit]);
    const accepted = playbook.builderInstructions;
    let blob: string | undefined;
    if (accepted && accepted.acceptedAt > review.run.createdAt) {
      blob = (await git(projectId, repo, ["rev-parse", "--verify", `${judged.from}:${accepted.path}`]).catch(() => "")).trim() || undefined;
      base.notes.push("The owner's accepted instructions have changed since: the version on the integration branch at that time is shown.");
    }
    loadReview(frozen, review, worktree, blob);
    const change = await readSessionChange(sessionId, defaultCheckoutRunner, "real");
    if (!change || change.judged?.commit !== judged.commit) return notRebuilt("The change could not be read at the reviewed commit.", at);
    const match = ownerMatches(projectId, change.files).find((entry) => entry.playbook.id === playbook.id);
    const files = match ? [...match.owned, ...match.watched] : [];
    if (!match || !sameFiles(files.slice(0, 50), review.run.owner?.files ?? [])) return notRebuilt("The rebuilt change has other files than the ones it reviewed.", at);

    const planSteps = review.workflowRun.steps.filter((step) => step.uses === "delivery.plan").map((step) => step.id);
    const thread = listThread(review.workflowRun.id);
    const notes = threadContext(review.workflowRun.id, undefined, undefined, planSteps);
    const previous = withIntegrationRequests(getSessionById(sessionId)!, previousRound(review.workflowRun.steps, thread));
    let answer: ClaudeOneShotResult | undefined;
    let promptChars = 0;
    const startedAt = clock();
    const decision = await reviewChangeAsOwner(
      sessionId,
      match,
      change,
      {
        gitMode: "real",
        judgeRunner: noJudge,
        oneShot: async (input) => {
          promptChars = input.prompt.length + (input.systemPrompt?.length ?? 0);
          answer = await (oneShot ?? checkOnly)({ ...input, usageSource: REPLAY_USAGE_SOURCE, usageRefId: `replay:${options.name}:${review.run.id}` });
          return answer;
        }
      },
      notes,
      previous
    );
    const run = decision.runId ? getPlaybookRun(decision.runId) : undefined;
    if (!answer) return notRebuilt(decision.summary, at);
    if (!oneShot) return { ...base, ...at, status: "checked", promptChars };
    const measured = {
      ...at,
      promptChars,
      costUsd: answer.costUsd,
      ...(answer.costUsd === undefined ? { costUnknown: true } : {}),
      turns: answer.numTurns,
      outputTokens: answer.usage?.outputTokens,
      seconds: Math.round((clock() - startedAt) / 1000)
    };
    if (!answer.ok) return { ...base, ...measured, status: classifyUsageLimit(answer.reason) ? "usage_limit" : "failed", detail: answer.reason };
    const verdict = run?.owner?.verdict;
    if (!verdict) return { ...base, ...measured, status: "malformed", detail: run?.error ?? "No verdict could be read." };
    return { ...base, ...measured, status: "answered", verdict, gate: decision.decision };
  } catch (error) {
    return notRebuilt(error instanceof Error ? error.message : String(error), at);
  } finally {
    await git(projectId, repo, ["worktree", "remove", "--force", worktree]).catch(() => undefined);
  }
}

// --- Batches ---

export function readResults(paths: ReplayPaths): LogLine[] {
  if (!existsSync(resultsFile(paths))) return [];
  return readFileSync(resultsFile(paths), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as LogLine);
}

function append(paths: ReplayPaths, line: LogLine): void {
  appendFileSync(resultsFile(paths), `${JSON.stringify(line)}\n`, { mode: 0o600 });
}

/** The working database's ledger rows that the app's ledger does not have yet. Safe to repeat: the ids are the same. */
export function bookLedger(paths: ReplayPaths): number {
  const rows = getDb().prepare("SELECT id, json, created_at, updated_at FROM records WHERE type = 'claude_usage' AND json_extract(json, '$.source') = ?").all(REPLAY_USAGE_SOURCE) as Array<{ id: string; json: string; created_at: string; updated_at: string }>;
  if (!rows.length) return 0;
  const live = new Database(paths.liveDb, { fileMustExist: true });
  try {
    live.pragma("busy_timeout = 30000");
    const insert = live.prepare("INSERT OR IGNORE INTO records (type, id, json, created_at, updated_at) VALUES ('claude_usage', ?, ?, ?, ?)");
    return rows.reduce((added, row) => added + insert.run(row.id, row.json, row.created_at, row.updated_at).changes, 0);
  } finally {
    live.close();
  }
}

/** What the replay has spent so far, an unknown cost and a review that was cut off counting as the whole cap of one run. */
export function spentUsd(lines: readonly LogLine[], perRunUsd: number): number {
  let spent = 0;
  let open: string | undefined;
  for (const line of lines) {
    if (line.kind === "start") {
      if (open) spent += perRunUsd;
      open = line.runId;
    } else {
      open = undefined;
      spent += line.result.costUnknown ? Math.max(perRunUsd, line.result.costUsd ?? 0) : (line.result.costUsd ?? 0);
    }
  }
  return spent + (open ? perRunUsd : 0);
}

/** Reviews still to do: a usage limit is not an answer, so that review is tried again. */
export function pendingReviews(frozen: FrozenReplay, lines: readonly LogLine[]): FrozenReview[] {
  const done = new Set(lines.flatMap((line) => (line.kind === "done" && line.result.status !== "usage_limit" ? [line.result.runId] : [])));
  return frozen.reviews.filter((review) => !done.has(review.run.id));
}

export interface BatchOutcome {
  stopped: "finished" | "batch" | "ceiling" | "usage_limit" | "failures" | "asked";
  ran: ReplayResult[];
  spentUsd: number;
  left: number;
}

export async function runBatch(input: {
  frozen: FrozenReplay;
  paths: ReplayPaths;
  batch: number;
  oneShot: OneShot;
  stopRequested?: () => boolean;
  onResult?: (result: ReplayResult) => void;
}): Promise<BatchOutcome> {
  const { frozen, paths, batch, oneShot } = input;
  const { projectId, ceilingUsd, perRunUsd } = frozen.options;
  assertPrivateDatabase(paths);
  // Rows an interrupted batch wrote but had not booked.
  bookLedger(paths);
  const repo = await preparePrivateClone(projectId, paths);
  const ran: ReplayResult[] = [];
  let failures = 0;
  const end = (stopped: BatchOutcome["stopped"]): BatchOutcome => {
    const lines = readResults(paths);
    return { stopped, ran, spentUsd: spentUsd(lines, perRunUsd), left: pendingReviews(frozen, lines).length };
  };
  for (const review of pendingReviews(frozen, readResults(paths))) {
    if (input.stopRequested?.()) return end("asked");
    if (ran.filter((result) => result.status !== "not_rebuilt").length >= batch) return end("batch");
    if (spentUsd(readResults(paths), perRunUsd) + perRunUsd > ceilingUsd) return end("ceiling");
    append(paths, { kind: "start", runId: review.run.id, at: new Date().toISOString() });
    const result = await replayReview(frozen, review, repo, oneShot);
    bookLedger(paths);
    append(paths, { kind: "done", at: new Date().toISOString(), result });
    ran.push(result);
    input.onResult?.(result);
    if (result.status === "usage_limit") return end("usage_limit");
    failures = result.status === "failed" || result.status === "malformed" ? failures + 1 : result.status === "answered" ? 0 : failures;
    if (failures >= MAX_FAILURES_IN_A_ROW) return end("failures");
  }
  return end("finished");
}

/** Rebuilds every review without starting Claude, so a person knows beforehand which ones can be replayed. */
export async function checkReplay(frozen: FrozenReplay, paths: ReplayPaths, onResult?: (result: ReplayResult) => void): Promise<ReplayResult[]> {
  assertPrivateDatabase(paths);
  const repo = await preparePrivateClone(frozen.options.projectId, paths);
  const results: ReplayResult[] = [];
  for (const review of frozen.reviews) {
    const result = await replayReview(frozen, review, repo, undefined);
    results.push(result);
    onResult?.(result);
  }
  return results;
}

// --- The comparison ---

const quantile = (values: number[], q: number) => (values.length ? [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.ceil(q * values.length) - 1)] : undefined);
const spread = (values: Array<number | undefined>, format: (value: number) => string) => {
  const known = values.filter((value): value is number => value !== undefined);
  return known.length ? `median ${format(quantile(known, 0.5)!)}, p95 ${format(quantile(known, 0.95)!)}, most ${format(Math.max(...known))}` : "not known";
};
const usd = (value: number) => `$${value.toFixed(value < 0.1 ? 3 : 2)}`;
const seconds = (run: PlaybookRun) => (run.startedAt && run.finishedAt ? Math.round((msOf(run.finishedAt) - msOf(run.startedAt)) / 1000) : undefined);
const words = (verdict: OwnerVerdict) => [verdict.summary, ...(verdict.decision === "request_changes" ? verdict.reasons.map((reason) => `  - ${reason}`) : []), ...(verdict.decision === "escalate" ? [`  Recommendation: ${verdict.recommendation}`] : [])].join("\n");
const GATE: Record<string, string> = { pass: "approve" };

/** What a person reads to decide: counts first, then both answers wherever the verdicts differ and for the named sessions. */
export function replayReport(frozen: FrozenReplay, lines: readonly LogLine[], current: Pick<Playbook, "budget"> = frozen.playbook): string {
  const latest = new Map(lines.flatMap((line) => (line.kind === "done" ? [[line.result.runId, line.result] as const] : [])));
  const pairs = frozen.reviews.flatMap((review) => {
    const result = latest.get(review.run.id);
    return result ? [{ review, result }] : [];
  });
  const { options } = frozen;
  const answered = pairs.filter((pair) => pair.result.status === "answered");
  const ran = pairs.filter((pair) => ["answered", "malformed", "failed"].includes(pair.result.status));
  const same = answered.filter(({ review, result }) => review.run.owner!.verdict!.decision === result.verdict!.decision);
  const decisions = ["approve", "request_changes", "escalate"] as const;
  const { budget } = current;
  const over = (pick: (result: ReplayResult) => boolean) => ran.filter(({ result }) => pick(result)).length;
  const out: string[] = [
    `Replay "${options.name}": ${frozen.playbook.name} on ${options.model} at ${options.effort} effort`,
    `Before: model ${frozen.playbook.model ?? "not set"}, effort ${frozen.playbook.effort ?? "not set"}`,
    `${frozen.reviews.length} reviews chosen; ${ran.length} replayed, ${pairs.filter((pair) => pair.result.status === "not_rebuilt").length} could not be rebuilt, ${pendingReviews(frozen, lines).length} still to do.`,
    "",
    `Verdicts: ${same.length} of ${answered.length} the same. Malformed answers: ${over((result) => result.status === "malformed")}. Runs that did not finish: ${over((result) => result.status === "failed")}.`,
    `${"before \\ now".padEnd(18)}${decisions.map((name) => name.padStart(17)).join("")}`,
    ...decisions.map((before) => `${before.padEnd(18)}${decisions.map((after) => String(answered.filter(({ review, result }) => review.run.owner!.verdict!.decision === before && result.verdict!.decision === after).length).padStart(17)).join("")}`),
    `Escalations: ${answered.filter(({ review }) => review.run.owner!.verdict!.decision === "escalate").length} before, ${answered.filter(({ result }) => result.verdict!.decision === "escalate").length} now. After the app's own checks: ${answered.filter(({ review }) => review.gate === "escalate").length} before, ${answered.filter(({ result }) => result.gate === "escalate").length} now.`,
    "",
    `Cost of one review before: ${spread(ran.map(({ review }) => review.run.costUsd), usd)}`,
    `Cost of one review now:    ${spread(ran.map(({ result }) => result.costUsd), usd)}`,
    `Time before: ${spread(ran.map(({ review }) => seconds(review.run)), (value) => `${value} s`)}`,
    `Time now:    ${spread(ran.map(({ result }) => result.seconds), (value) => `${value} s`)}`,
    `Turns before: ${spread(ran.map(({ review }) => review.run.turnsUsed), String)}`,
    `Turns now:    ${spread(ran.map(({ result }) => result.turns), String)}`,
    `Over the playbook's own limits: ${over((result) => (result.costUsd ?? 0) > budget.maxBudgetUsd)} over $${budget.maxBudgetUsd}, ${over((result) => (result.turns ?? 0) > budget.maxTurns)} over ${budget.maxTurns} turns, ${over((result) => (result.seconds ?? 0) > budget.timeoutMinutes * 60)} over ${budget.timeoutMinutes} minutes.`,
    `Spent by this replay: ${usd(spentUsd(lines, options.perRunUsd))} of at most $${options.ceilingUsd} (a run whose cost is not known counts as $${options.perRunUsd}).`
  ];
  const describe = ({ review, result }: (typeof pairs)[number]) => [
    "",
    `### ${review.session.id}, reviewed ${review.run.createdAt.slice(0, 16).replace("T", " ")} UTC (${review.run.id})`,
    `Commit ${result.commit?.slice(0, 10) ?? "unknown"} (${result.commitSource ?? "not found"})${result.notes.length ? `. ${result.notes.join(" ")}` : ""}`,
    `BEFORE: ${review.run.owner!.verdict!.decision}; after the app's checks: ${GATE[review.gate ?? ""] ?? review.gate ?? "not known"}`,
    words(review.run.owner!.verdict!),
    result.verdict ? `NOW: ${result.verdict.decision}; after the app's checks: ${result.gate}\n${words(result.verdict)}` : `NOW: ${result.status.replace("_", " ")}: ${result.detail ?? ""}`
  ].join("\n");
  const named = pairs.filter((pair) => pair.review.always);
  if (options.always.length) {
    out.push("", "## The named sessions", ...options.always.filter((id) => !frozen.reviews.some((review) => review.session.id === id)).map((id) => `${id}: no finished-work review of it was found.`), ...named.map(describe));
  }
  const rest = pairs.filter((pair) => !pair.review.always);
  const differ = rest.filter((pair) => pair.result.status !== "not_rebuilt" && pair.review.run.owner!.verdict!.decision !== pair.result.verdict?.decision);
  out.push("", `## Other reviews with another verdict, or none (${differ.length})`, ...differ.map(describe));
  const lost = rest.filter((pair) => pair.result.status === "not_rebuilt");
  if (lost.length) out.push("", "## Could not be rebuilt", ...lost.map(({ review, result }) => `${review.session.id} (${review.run.id}): ${result.detail}`));
  return out.join("\n");
}
