/**
 * Carrying a person's acceptance of finished work forward to a later commit of the same session (project owner,
 * 2026-12-23, decision dec-98305919cc23). Only when the app can show that the later commit is what the accepted commit
 * merged with rf/integration gives, apart from tests/** and the session's own renumbering, Security finds no new
 * weakening and no new stop applies. Anything that cannot be read or compared asks. Git runs as the project user in the
 * session's worktree, which agents can write during the check (docs/security/threat-model.md, gap 65). A change to this
 * file needs a person (`diffHardStopPaths`).
 */
import type { CheckoutRunner } from "@/lib/autonomy/finished-work";
import { answererKind, wasCarriedOut } from "@/lib/autonomy/who-accepted";
import { findMergeOverrides } from "@/lib/git-runtime";
import type { GitRuntimeMode } from "@/lib/git-runtime";
import { PINNED_MERGE_CONFIG } from "@/lib/integration";
import { handBackBranch } from "@/lib/integration-handback";
import { INTEGRATION_BRANCH } from "@/lib/integration-state";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { integrationHeadKey, listAttentionItems, readMetadataValue } from "@/lib/mock-db";
import { diffHardStopPaths } from "@/lib/playbooks/owner-review";
import { redactText } from "@/lib/playbooks/text";
import { MAX_ASYNC_OUTPUT } from "@/lib/project-user-runtime";
import { sessionWorkingDirectory } from "@/lib/session-workspace";
import type { Session } from "@/lib/types";

const logger = getLogger("autonomy.acceptance-carry");

const GIT_TIMEOUT_MS = 60_000;
const FSCK_TIMEOUT_MS = 300_000;
/** A diff as the files are: the repository's settings and attributes must not move, merge or hide lines. */
const PLAIN_DIFF = ["--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", "--text", "--no-relative", "--ignore-submodules=none", "--inter-hunk-context=0", "--diff-algorithm=myers", "--no-indent-heuristic"];
const MAX_LIST_BYTES = 4 * 1024 * 1024;
export const MAX_DELTA_CHARS = 6000;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const NUMBERED_FILES = {
  threatModel: "docs/security/threat-model.md",
  schema: ["lib/mock-db.ts", "scripts/run-data-upgrades.mjs", "docs/architecture/data-model.md"]
};
const DECISION_RECORD = /^docs\/decisions\/(\d{4})-([a-z0-9-]+)\.md$/;
const SCHEMA_VERSION = /CURRENT_DATA_SCHEMA_VERSION[^"\n]*(?:\|\| )?"(\d+)"/;
const RISK_LINE = /^(\d+)\. (\*\*.*)$/;
const riskTitle = (text: string) => /^\*\*[^*]+\*\*/.exec(text)?.[0] ?? text;

/**
 * Switched off until held work can be combined (it-812): a carried acceptance can be held at the merge again and again
 * (docs/decisions/0039). Turning it on is a change to this protected file. Tests switch it on.
 */
export const acceptanceCarry = { enabled: false };

/** What a person last accepted of this session's finished work. */
export interface PriorAcceptance {
  decisionId: string;
  /** Absent when the decision did not record which commit it showed: nothing can then be compared. */
  commit?: string;
  /** The files the decision showed as weakening a security policy, or possibly. */
  weakenings: string[];
}

/**
 * The latest answer a person gave to a finished-work decision of this session, when it was "accept". From the app's
 * decision records only. A later "keep going" or "stop", or a latest answer that is not a person's or did nothing, is no
 * acceptance.
 * Undefined while carrying is switched off, so nothing is compared, shown to Security or carried.
 */
export function latestAcceptance(session: Pick<Session, "id" | "projectId">): PriorAcceptance | undefined {
  if (!acceptanceCarry.enabled) return undefined;
  const answered = listAttentionItems({ projectIds: [session.projectId] })
    .flatMap((item) => (item.decision?.answer && item.decision.action.type === "accept_work" && item.decision.action.sessionId === session.id ? [item] : []))
    .sort((a, b) => a.decision!.answer!.answeredAt.localeCompare(b.decision!.answer!.answeredAt));
  const latest = answered.at(-1);
  const answer = latest?.decision?.answer;
  const action = latest?.decision?.action;
  if (!latest || !wasCarriedOut(latest) || answererKind(answer) !== "person" || answer?.optionId !== "accept" || action?.type !== "accept_work") return undefined;
  return { decisionId: latest.id, commit: action.reviewedCommit, weakenings: action.weakenings ?? [] };
}

export type Comparison =
  | { ok: false; accepted?: string; why: string }
  | {
      ok: true;
      accepted: string;
      head: string;
      /** The verified rf/integration tip the accepted commit was merged with. */
      base: string;
      /** The tree that merge gives, and the tree of `head`. */
      expectedTree: string;
      headTree: string;
      /** Files under tests/** that differ: allowed. */
      tests: string[];
      /** The session's own numbers that changed, such as `decision 0036` -> `0037`: allowed. */
      renumbered: string[];
      /** Files that differ otherwise: any one of them asks a person. */
      other: string[];
      /** The diff from the rebuilt tree to `head`, redacted and capped. */
      delta: string;
      deltaCut: boolean;
    };

interface CompareInput {
  session: Session;
  accepted: string | undefined;
  head: string | undefined;
  runner: CheckoutRunner;
  mode?: GitRuntimeMode;
}

type Git = (args: string[], timeoutMs?: number) => Promise<{ status: number | null; stdout: string }>;

/** History as the commits themselves have it: no replace refs, grafts or commit-graph, all of which an agent can write. */
function gitFor(session: Session, runner: CheckoutRunner): Git {
  const cwd = sessionWorkingDirectory(session);
  return async (args, timeoutMs = GIT_TIMEOUT_MS) => {
    const result = await runner({
      projectId: session.projectId,
      cwd,
      command: "git",
      args: ["-c", "core.useReplaceRefs=false", "-c", "core.commitGraph=false", "-c", "core.quotePath=false", "-c", "core.attributesFile=/dev/null", "-c", "core.multiPackIndex=false", "-c", "fsck.skipList=/dev/null", "--no-replace-objects", ...args],
      timeoutMs,
      env: { GIT_GRAFT_FILE: "/dev/null" } as unknown as NodeJS.ProcessEnv,
      maxStdoutBytes: MAX_LIST_BYTES
    });
    // Cut or unfinished output is a failure: a list read in part would hide files.
    const cut = result.timedOut || result.overflowed || result.stdout.length >= MAX_LIST_BYTES;
    return { status: cut ? null : result.status, stdout: result.stdout };
  };
}

async function id(git: Git, args: string[]): Promise<string | undefined> {
  const result = await git(args);
  const value = result.status === 0 ? result.stdout.trim() : "";
  return OBJECT_ID.test(value) ? value : undefined;
}

/** rf/integration, only when it is where the app's own last merge left it (stored in the database, root only). */
export async function verifiedIntegrationTip(session: Session, runner: CheckoutRunner): Promise<string | undefined> {
  const stored = readMetadataValue(integrationHeadKey(session.projectId));
  if (!stored) return undefined;
  const tip = await id(gitFor(session, runner), ["rev-parse", "--verify", `refs/heads/${INTEGRATION_BRANCH}^{commit}`]);
  return tip === stored ? tip : undefined;
}

/** Whether HEAD and the session's branch are both still at `head`: that branch is what gets published. */
export async function stillAt(session: Session, head: string, runner: CheckoutRunner): Promise<boolean> {
  try {
    const git = gitFor(session, runner);
    return (await id(git, ["rev-parse", "--verify", "HEAD^{commit}"])) === head && (await id(git, ["rev-parse", "--verify", `refs/heads/${handBackBranch(session)}^{commit}`])) === head;
  } catch (error) {
    logger.warn("could not read the session's commit again", { projectId: session.projectId, sessionId: session.id, error: serializeError(error) });
    return false;
  }
}

/**
 * Git reads an object by its id without checking that the content still has that id, and an agent can write the object
 * files. This rehashes the whole object database and follows everything the three commits reach.
 */
async function objectsVerify(git: Git, commits: string[]): Promise<boolean> {
  return (await git(["fsck", "--full", "--no-dangling", "--no-reflogs", "--no-progress", ...commits], FSCK_TIMEOUT_MS)).status === 0;
}

export async function compareWithAcceptance(input: CompareInput): Promise<Comparison> {
  const { session, accepted, head } = input;
  const no = (why: string): Comparison => ({ ok: false, accepted, why });
  if (!accepted || !OBJECT_ID.test(accepted)) return no("the acceptance did not record which commit it was about");
  if (!head || !OBJECT_ID.test(head)) return no("the current commit could not be read");
  try {
    const overrides = findMergeOverrides({ projectId: session.projectId, cwd: sessionWorkingDirectory(session), mode: input.mode });
    if (!overrides.ok) return no("the repository's merge settings could not be read");
    if (overrides.found.length) return no("the repository has settings that change how a merge combines files or which history it reads");
    const git = gitFor(session, input.runner);
    const base = await verifiedIntegrationTip(session, input.runner);
    if (!base) return no(`${INTEGRATION_BRANCH} could not be verified as where the app's last merge left it`);
    if ((await id(git, ["rev-parse", "--verify", `${accepted}^{commit}`])) !== accepted) return no("the accepted commit is not in the repository");
    if (!(await stillAt(session, head, input.runner))) return no("the branch is not at the commit that was checked");
    const unverified = "the repository's objects could not be verified";
    if (!(await objectsVerify(git, [accepted, head, base]))) return no(unverified);

    // Ours is the accepted work, as when the session merges rf/integration into its branch.
    const merged = await git([...PINNED_MERGE_CONFIG, `--attr-source=${base}`, "merge-tree", "--write-tree", "--name-only", "--no-messages", accepted, base]);
    const [expectedTree = "", ...conflicts] = merged.stdout.split("\n").filter(Boolean);
    if (merged.status === 1) return no(`merging the accepted work with ${INTEGRATION_BRANCH} conflicts in ${conflicts.slice(0, 10).map((file) => redactText(file)).join(", ")}`);
    if (merged.status !== 0 || !OBJECT_ID.test(expectedTree)) return no("git could not rebuild the merge");
    const headTree = await id(git, ["rev-parse", "--verify", `${head}^{tree}`]);
    if (!headTree) return no("the current commit's tree could not be read");

    const changes = await treeChanges(git, expectedTree, headTree);
    if (!changes) return no("the differences could not be listed");
    const isTest = (change: TreeChange) => change.path.startsWith("tests/") && !diffHardStopPaths([change.path]).length && change.modes.every((mode) => ["000000", "100644", "100755"].includes(mode));
    const tests = changes.filter(isTest).map((change) => change.path);
    const rest = changes.filter((change) => !isTest(change));
    const renumbering = rest.length ? await explainRenumbering(git, { accepted, base, expectedTree, headTree, changes: rest }) : { renumbered: [], explained: new Set<string>() };
    if (!renumbering) return no("the differences could not be read");

    const diff = await git(["diff", ...PLAIN_DIFF, "-U3", expectedTree, headTree]);
    if (diff.status !== 0) return no("the differences could not be shown");
    const delta = redactText(diff.stdout.slice(0, MAX_ASYNC_OUTPUT));
    // Again after reading, so an object swapped in only for the reads has to be swapped between the two checks.
    if (!(await objectsVerify(git, [accepted, head, base]))) return no(unverified);
    return {
      ok: true,
      accepted,
      head,
      base,
      expectedTree,
      headTree,
      tests,
      renumbered: renumbering.renumbered,
      other: rest.map((change) => change.path).filter((path) => !renumbering.explained.has(path)),
      delta: delta.slice(0, MAX_DELTA_CHARS),
      deltaCut: delta.length > MAX_DELTA_CHARS || delta !== diff.stdout
    };
  } catch (error) {
    logger.warn("could not compare with an accepted commit", { projectId: session.projectId, sessionId: session.id, error: serializeError(error) });
    return no("the comparison could not run");
  }
}

interface TreeChange {
  path: string;
  status: string;
  modes: string[];
}

async function treeChanges(git: Git, from: string, to: string): Promise<TreeChange[] | undefined> {
  const result = await git(["diff-tree", "-r", "-z", "--no-renames", "--ignore-submodules=none", from, to]);
  if (result.status !== 0) return undefined;
  const parts = result.stdout.split("\0");
  const changes: TreeChange[] = [];
  for (let at = 0; at + 1 < parts.length; at += 2) {
    const fields = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])/.exec(parts[at]);
    if (!fields || !parts[at + 1]) return undefined;
    changes.push({ path: parts[at + 1], status: fields[3], modes: [fields[1], fields[2]] });
  }
  return changes;
}

async function blob(git: Git, tree: string, path: string): Promise<string | undefined> {
  const result = await git(["cat-file", "blob", `${tree}:${path}`]);
  return result.status === 0 ? result.stdout : undefined;
}

/** The lines `to` adds compared with `from` in one file: their numbers in `to` and their text. */
async function addedLines(git: Git, from: string, to: string, path: string): Promise<Map<number, string> | undefined> {
  const result = await git(["--literal-pathspecs", "diff", ...PLAIN_DIFF, "-U0", from, to, "--", path]);
  if (result.status !== 0) return undefined;
  const added = new Map<number, string>();
  let line = 0;
  for (const text of result.stdout.split("\n")) {
    const hunk = /^@@ -\S+ \+(\d+)/.exec(text);
    if (hunk) line = Number(hunk[1]);
    else if (line && text.startsWith("+")) added.set(line++, text.slice(1));
  }
  return added;
}

interface Numbers {
  gaps: Map<number, number>;
  decisions: Map<string, { to: string; slug: string }>;
  schema?: { from: number; to: number };
}

/** Rewrites one line's references to the session's own numbers, in the recognised forms only. */
function renumberLine(path: string, line: string, numbers: Numbers): string {
  const gap = (value: string) => String(numbers.gaps.get(Number(value)) ?? value);
  let result = line.replace(/\b[Gg]aps? \d+(?:(?:, | and )\d+)*/g, (match) => match.replace(/\d+/g, gap));
  if (path === NUMBERED_FILES.threatModel) result = result.replace(/^(\d+)(?=\. \*\*)/, gap);
  result = result.replace(/\b([Dd]ecisions? )(\d{4})\b/g, (match, word: string, value: string) => `${word}${numbers.decisions.get(value)?.to ?? value}`);
  for (const [from, { to, slug }] of numbers.decisions) {
    result = result.replaceAll(`${from}-${slug}.md`, `${to}-${slug}.md`);
    if (path === `docs/decisions/${from}-${slug}.md`) result = result.replace(new RegExp(`^# ${from}(?=\\.)`), `# ${to}`);
  }
  const schema = numbers.schema;
  if (schema && NUMBERED_FILES.schema.includes(path)) {
    const { from, to } = schema;
    result = result
      .replace(new RegExp(`(CURRENT_DATA_SCHEMA_VERSION[^"\\n]*")${from}(")`), `$1${to}$2`)
      .replace(new RegExp(`\\bapplyUpgradeToV${from}\\b`, "g"), `applyUpgradeToV${to}`)
      .replace(new RegExp(`\\bfromVersion === ${from - 1}\\b`, "g"), `fromVersion === ${to - 1}`)
      .replace(new RegExp(`\\bv${from}(?=:)`, "g"), `v${to}`)
      .replace(new RegExp(`^\\| ${from} \\|`), `| ${to} |`)
      .replace(new RegExp(`\\b([Vv]ersion )${from}\\b`, "g"), `$1${to}`)
      .replace(new RegExp(`(currently \`")${from}("\`)`), `$1${to}$2`);
  }
  return result;
}

/**
 * Which of the differences are the session's own numbers and references to them. The old numbers come only from items
 * the accepted commit itself added; a new number must be free in the rebuilt tree; and rewriting the session's own lines
 * of the rebuilt tree must give the current file exactly. Undefined: something could not be read.
 */
async function explainRenumbering(
  git: Git,
  input: { accepted: string; base: string; expectedTree: string; headTree: string; changes: TreeChange[] }
): Promise<{ renumbered: string[]; explained: Set<string> } | undefined> {
  const { accepted, base, expectedTree, headTree, changes } = input;
  const nothing = { renumbered: [], explained: new Set<string>() };
  const fork = await id(git, ["merge-base", accepted, base]);
  if (!fork) return undefined;
  const numbers: Numbers = { gaps: new Map(), decisions: new Map() };

  const ownRisks = await addedLines(git, fork, accepted, NUMBERED_FILES.threatModel);
  if (!ownRisks) return undefined;
  const expectedModel = await blob(git, expectedTree, NUMBERED_FILES.threatModel);
  const headModel = await blob(git, headTree, NUMBERED_FILES.threatModel);
  const riskLines = (content: string | undefined) => (content ?? "").split("\n").map((line) => RISK_LINE.exec(line)).filter((match) => match !== null);
  if (expectedModel !== undefined && headModel !== undefined) {
    const used = new Set(riskLines(expectedModel).map((match) => Number(match[1])));
    for (const line of ownRisks.values()) {
      const own = RISK_LINE.exec(line);
      if (!own) continue;
      // Found again by its bold title, since its text may cite its own number; the rewrite below must still match exactly.
      const now = riskLines(headModel).filter((match) => riskTitle(match[2]) === riskTitle(own[2]));
      if (now.length === 1 && now[0][1] !== own[1] && !used.has(Number(now[0][1]))) numbers.gaps.set(Number(own[1]), Number(now[0][1]));
    }
  }

  const added = await git(["diff", ...PLAIN_DIFF, "--name-only", "--diff-filter=A", "-z", fork, accepted]);
  if (added.status !== 0) return undefined;
  const usedRecords = await git(["ls-tree", "-r", "-z", "--name-only", expectedTree, "--", "docs/decisions"]);
  if (usedRecords.status !== 0) return undefined;
  const taken = new Set(usedRecords.stdout.split("\0").flatMap((path) => DECISION_RECORD.exec(path)?.[1] ?? []));
  for (const path of added.stdout.split("\0")) {
    const own = DECISION_RECORD.exec(path);
    if (!own || !changes.some((change) => change.path === path && change.status === "D")) continue;
    const now = changes.map((change) => (change.status === "A" ? DECISION_RECORD.exec(change.path) : null)).find((match) => match?.[2] === own[2]);
    if (now && !taken.has(now[1])) numbers.decisions.set(own[1], { to: now[1], slug: own[2] });
  }

  const schemaAt = async (ref: string) => {
    const content = await blob(git, ref, "lib/mock-db.ts");
    const value = content === undefined ? undefined : SCHEMA_VERSION.exec(content)?.[1];
    return value === undefined ? undefined : Number(value);
  };
  const [forked, own, expected, now] = [await schemaAt(fork), await schemaAt(accepted), await schemaAt(base), await schemaAt(headTree)];
  // The session bumped it, and took the next free number after rf/integration's.
  if (forked !== undefined && own !== undefined && expected !== undefined && now !== undefined && own !== forked && now !== own && now === expected + 1) {
    numbers.schema = { from: own, to: now };
  }
  if (!numbers.gaps.size && !numbers.decisions.size && !numbers.schema) return nothing;

  const explained = new Set<string>();
  const renamed = new Map([...numbers.decisions].map(([from, { to, slug }]) => [`docs/decisions/${from}-${slug}.md`, `docs/decisions/${to}-${slug}.md`]));
  for (const change of changes) {
    if (explained.has(change.path)) continue;
    const to = renamed.get(change.path) ?? change.path;
    if ([...renamed.values()].includes(change.path)) continue;
    const moved = to !== change.path;
    const created = moved ? changes.find((other) => other.path === to) : undefined;
    // Content only: a changed mode, a new file or a deleted one is not a renumbering.
    if (moved ? !created || change.modes[0] !== created.modes[1] : change.status !== "M" || change.modes[0] !== change.modes[1]) continue;
    const before = await blob(git, expectedTree, change.path);
    const after = await blob(git, headTree, to);
    const session = await addedLines(git, base, expectedTree, change.path);
    const ownLines = await addedLines(git, fork, accepted, change.path);
    if (before === undefined || after === undefined || !session || !ownLines) return undefined;
    const bumped = new Set([...ownLines.values()].filter((line) => SCHEMA_VERSION.test(line)));
    const rewritten = before
      .split("\n")
      .map((line, index) => (session.has(index + 1) || bumped.has(line) ? renumberLine(change.path, line, numbers) : line))
      .join("\n");
    if (rewritten !== after) continue;
    explained.add(change.path);
    if (moved) explained.add(to);
  }
  const renumbered = [
    ...[...numbers.gaps].map(([from, to]) => `threat-model gap ${from} -> ${to}`),
    ...[...numbers.decisions].map(([from, { to }]) => `decision ${from} -> ${to}`),
    ...(numbers.schema ? [`schema version ${numbers.schema.from} -> ${numbers.schema.to}`] : [])
  ];
  return { renumbered, explained };
}

/** Security's answer about what changed since the acceptance. */
export interface SinceAcceptance {
  verdict: "no_new_weakening" | "new_weakening" | "cannot_judge";
  reason: string;
  accepted: string;
  head: string;
}

export interface CarryReview {
  ownerName: string;
  decision: string;
  summary?: string;
  /** What the owner found a hard stop to cover, when it gave findings. */
  hardStops?: ReadonlyArray<{ category: string; finding: string }>;
  /** Set on a Security owner's review. */
  security?: { ownAnswer: string; notShown: boolean; weakened: string[]; since?: SinceAcceptance };
}

/**
 * The one decision: why the acceptance does not carry over, or undefined when it does. It replaces only the question the
 * Security owner's escalation would raise; every other question of finished work is asked as always, another owner's
 * escalation included. Work that touches a protected file is never weighed at all (finished-work.ts).
 */
export function refusalToCarry(input: {
  acceptance: PriorAcceptance;
  comparison: Comparison;
  checksPassed: boolean;
  heldByPerson: boolean;
  reviews: readonly CarryReview[];
  agentAskedForPerson: boolean;
  instructionsWaiting: boolean;
}): string | undefined {
  const { acceptance, comparison, reviews } = input;
  if (!comparison.ok) return comparison.why;
  if (comparison.accepted !== acceptance.commit) return "the comparison is about another commit";
  if (comparison.other.length) return `these files differ from the accepted work merged with ${INTEGRATION_BRANCH}: ${comparison.other.slice(0, 10).map((file) => redactText(file)).join(", ")}${comparison.other.length > 10 ? ` and ${comparison.other.length - 10} more` : ""}`;
  if (!input.checksPassed) return "the checks did not pass";
  if (input.heldByPerson) return "a person sent this work back or kept it out after they accepted it";
  if (input.agentAskedForPerson) return "the agent asked for a person";
  if (input.instructionsWaiting) return "the work changes instructions to planners and builders that a person must accept";
  const blocked = reviews.find((review) => review.decision === "unavailable" || review.decision === "request_changes");
  if (blocked) return `the ${blocked.ownerName} ${blocked.decision === "unavailable" ? "could not review it" : "asked for changes"}`;
  const other = reviews.find((review) => !review.security && review.decision === "escalate");
  if (other) return `the ${other.ownerName} asked for a person for a reason of its own`;
  const stopped = reviews.flatMap((review) => (review.hardStops ?? []).filter((found) => found.finding === "acts").map((found) => `${review.ownerName}: ${found.category}`));
  if (stopped.length) return `an owner found that it does something a hard stop covers (${stopped.join(", ")})`;
  const security = reviews.flatMap((review) => (review.security ? [review.security] : []));
  if (!security.length) return "no Security review looked at it, so no one judged whether it newly weakens something";
  for (const review of security) {
    if (review.ownAnswer !== "approve") return "the Security owner did not approve it";
    if (review.notShown) return "the Security owner was not shown all it had to judge";
    const since = review.since;
    if (!since || since.accepted !== comparison.accepted || since.head !== comparison.head) return "the Security owner gave no answer about what changed since the acceptance";
    if (since.verdict !== "no_new_weakening" || !since.reason.trim()) return `the Security owner ${since.verdict === "new_weakening" ? "found a new weakening" : "could not say that nothing is newly weakened"}: ${since.reason}`;
    const fresh = review.weakened.filter((file) => !acceptance.weakenings.includes(file));
    if (fresh.length) return `the Security owner's review finds a weakening, or may, that the acceptance did not show: ${fresh.join(", ")}`;
  }
  return undefined;
}
