/**
 * How long a yes to something on the must-ask list counts (decisions 0062 and 0066). The rule: whatever cannot be shown
 * to be still waiting counts as used up, and the person is asked again.
 *
 * What a yes belongs to is fixed by what it was given on:
 * - the day's question about work combined already: the steps of the group the effect was asked in. It ends once they are
 *   all on `main`, and once one of them is on neither `main` nor the line of rf/integration any more;
 * - a merge held for that question, finished work, and what the owners settled for a session: that session's work, as the
 *   owners' review recorded it (`reviewRecord`). It counts while that same record is there, made before the answer and of
 *   the commit the question named, the session completed and its merge waiting or made; it ends once the merge the app
 *   made of it is on `main`, and at once when the work is kept out, sent back, opened again, changed to another commit or
 *   combined without a merge of its own (`sessionWork`);
 * - a protected file: besides, once `main`'s own tree holds that file otherwise than when the question was asked (the
 *   version allowed, removed, or another), compared by mode and object id.
 * A yes whose fingerprint names only its own question (a deploy request, the unread range of one question) is used there
 * only. Where `main` is is learned when the app reads it from GitHub (`reachedBy`, main-door.ts); the door letting a
 * commit go to main ends yeses for the merge and finished work only, which do not read GitHub.
 */
import { getSessionById, listAttentionItems, listAutopilotAudit, mustAskSpentKey, readMetadataValue, writeMetadataValue } from "@/lib/mock-db";
import type { AttentionItem, IntegrationState } from "@/lib/types";

import { allowedBy, personAnswered } from "./answers";

/** How it is known that the change reached main: GitHub's main was read and holds it, or the door let it go there. */
export type Reached = "main" | "door";

/** Which checks look: the door to main and its daily question go by `main` only; the merge and finished work by both. */
export type YesUse = "door" | "merge";

export interface PersonYes {
  /** The question's id, or `settled:<session>`. */
  source: string;
  fingerprint: string;
  /** Commits that must all be on main for its change to be there; undefined while there is no such commit. */
  anchors?: string[];
  /** Whether it can be shown to wait still; when not, it is used up. */
  waits: boolean;
  /** A protected file's path: its yes ends too once main changed the file since the question (to the version allowed or another). */
  path?: string;
  /** Where main was when the question was asked, for `path`. */
  base?: string;
}

/** Merge states in which a session's work still waits to be combined. */
const WAITING: ReadonlySet<IntegrationState["status"]> = new Set(["queued", "merging", "awaiting_review"]);

/**
 * Whether a session's work is still what a yes given at `at` was given on, and the merge the app made of it: the same
 * review record (made before `at`, of `commit` where the question named one), the session completed, and its merge
 * waiting or made. Anything else, or anything that cannot be read, ends the yes.
 */
export function sessionWork(sessionId: string | undefined, at: string | undefined, commit?: string): { waits: boolean; anchors?: string[] } {
  const session = sessionId ? getSessionById(sessionId) : undefined;
  const record = session?.reviewRecord;
  const made = Date.parse(record?.madeAt ?? "");
  const given = Date.parse(at ?? "");
  if (!session || session.status !== "completed" || !record || !Number.isFinite(made) || !Number.isFinite(given) || made > given) return { waits: false };
  if (commit !== undefined && record.commit !== commit) return { waits: false };
  const state = session.integrationState;
  if (!state) return { waits: true };
  if (state.status === "merged") return state.mergedCommit ? { waits: true, anchors: [state.mergedCommit] } : { waits: false };
  return { waits: WAITING.has(state.status) };
}

function yesOf(item: AttentionItem, effect: { fingerprint: string; path?: string }): PersonYes {
  const { action, answer } = item.decision!;
  const own = { source: item.id, fingerprint: effect.fingerprint, ...(effect.path ? { path: effect.path } : {}) };
  if (action.type === "record_only" && action.topic === "main_door") {
    const asked = { ...own, ...(effect.path ? { base: action.main } : {}) };
    const group = action.groups?.find(({ fingerprints }) => fingerprints.includes(effect.fingerprint));
    // A question of older code did not name the commit: its yes counts for nothing.
    if (group?.held) return { ...asked, ...sessionWork(group.held.sessionId, answer?.answeredAt, group.held.commit ?? "") };
    if (group?.culprits.length) return { ...asked, anchors: [...group.culprits], waits: true };
    // Asked before groups, or about a range that could not be read: its fingerprint names that range only.
    return { ...asked, anchors: action.tip ? [action.tip] : undefined, waits: Boolean(action.tip) };
  }
  if ("sessionId" in action && typeof action.sessionId === "string") {
    return { ...own, ...sessionWork(action.sessionId, answer?.answeredAt, action.type === "accept_work" ? action.reviewedCommit : undefined) };
  }
  // A deploy request: its fingerprint is the request itself.
  return { ...own, waits: true };
}

/** Every effect a person said yes to in this project, with what it belongs to. */
export function personYeses(projectId: string): PersonYes[] {
  return listAttentionItems({ projectIds: [projectId] }).flatMap((item) => {
    const { status, decision } = item;
    if (status !== "answered" || !decision?.answer || !personAnswered(decision.answer)) return [];
    return allowedBy(decision, decision.answer.optionId).map((effect) => yesOf(item, effect));
  });
}

/**
 * What the owners settled for each session, by fingerprint, with what it belongs to: the session's work as reviewed
 * before the last settlement recorded for it, of the commit they settled the finished work at (`sessionWork`).
 */
export function settledYeses(projectId: string, depth = 5000): Array<PersonYes & { sessionId: string; where: string; verdicts?: string; places?: string }> {
  const entries = listAutopilotAudit(projectId, depth).filter(({ ruleId, refs }) => ruleId === "owners_settled_rule" && refs?.sessionId && refs.where);
  const work = new Map<string, ReturnType<typeof sessionWork>>();
  const of = (sessionId: string) => {
    if (!work.has(sessionId)) {
      const own = entries.filter(({ refs }) => refs!.sessionId === sessionId);
      const last = own.map(({ createdAt }) => createdAt).sort().at(-1);
      const settledAt = own.filter(({ refs }) => refs!.where === "Finished work").sort((one, other) => one.createdAt.localeCompare(other.createdAt)).at(-1)?.refs?.commit;
      work.set(sessionId, sessionWork(sessionId, last, settledAt ?? ""));
    }
    return work.get(sessionId)!;
  };
  return entries.flatMap(({ refs }) => {
    const { sessionId, fingerprints, where, verdicts, places } = refs!;
    return (fingerprints?.split(",").filter(Boolean) ?? []).map((fingerprint) => ({ source: settledSource(sessionId), fingerprint, sessionId, where, verdicts, places, ...of(sessionId) }));
  });
}

/** The key of what the owners settled for a session, as `personYeses` names a question. */
export const settledSource = (sessionId: string) => `settled:${sessionId}`;

export function readSpent(projectId: string): Record<string, Reached> {
  try {
    const value = JSON.parse(readMetadataValue(mustAskSpentKey(projectId)) ?? "{}") as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, Reached>) : {};
  } catch {
    // Unreadable: no yes is taken as ended here, until a read of main ends one and writes it anew.
    return {};
  }
}

/**
 * Stores, for every check, each of these yeses that waits no more, so that it never counts again, even if its session
 * later looks as if it waited again. Returns the yeses that still wait.
 */
export function endUnwaiting<T extends Pick<PersonYes, "source" | "fingerprint" | "waits">>(projectId: string, yeses: readonly T[]): T[] {
  const spent = readSpent(projectId);
  const ended = yeses.filter(({ source, fingerprint, waits }) => !waits && spent[`${source}:${fingerprint}`] !== "main");
  if (ended.length) {
    for (const { source, fingerprint } of ended) spent[`${source}:${fingerprint}`] = "main";
    writeMetadataValue(mustAskSpentKey(projectId), JSON.stringify(spent));
  }
  return yeses.filter(({ waits }) => waits);
}

/** The yeses that ended, as `source:fingerprint`, for the checks of `use`. */
export function spentYeses(projectId: string, use: YesUse): Set<string> {
  return new Set(Object.entries(readSpent(projectId)).flatMap(([key, how]) => (how === "main" || use === "merge" ? [key] : [])));
}

/** What `markSpent` may learn about a yes beside whether its anchors are on main. */
export interface SpentChecks {
  /** Whether that commit is still on the line of rf/integration; a step on neither line waits no more. */
  onLine?: (anchor: string) => boolean;
  /**
   * Whether main's own tree ends this protected file's yes: the file there is not what it was at `base` (main when the
   * question was asked; undefined: not known, so it ends), whether main now holds the version allowed or another.
   */
  onMainTree?: (path: string, base: string | undefined) => boolean;
  /** Every yes counts as used up: what main holds could not be told safely. */
  all?: boolean;
}

/**
 * Stores which yeses ended, as known by `how`: those whose anchors are all on `commit` (`onMain(anchor)`: that commit is
 * `commit` or before it), and, for every check, those that wait no more, whose steps left both lines, or whose protected
 * file main's tree holds as allowed. Owners' settlements count by the session they were for.
 */
export function markSpent(projectId: string, how: Reached, onMain: (anchor: string) => boolean, checks: SpentChecks = {}): void {
  const spent = readSpent(projectId);
  let changed = false;
  const memo = new Map<string, boolean>();
  const ask = (test: (anchor: string) => boolean, key: string, anchor: string) => memo.get(`${key}${anchor}`) ?? (memo.set(`${key}${anchor}`, test(anchor)), memo.get(`${key}${anchor}`)!);
  const reached = (anchors: readonly string[] | undefined) => Boolean(anchors?.length) && anchors!.every((anchor) => ask(onMain, "main:", anchor));
  const left = (anchors: readonly string[] | undefined) => Boolean(checks.onLine && anchors?.some((anchor) => !ask(onMain, "main:", anchor) && !ask(checks.onLine!, "line:", anchor)));
  for (const { source, fingerprint, anchors, waits, path, base } of [...personYeses(projectId), ...settledYeses(projectId)]) {
    const key = `${source}:${fingerprint}`;
    if (spent[key] === "main") continue;
    // Ended for every check: it waits no more, its change left both lines, main's tree holds it, or nothing can be told.
    if (checks.all || !waits || left(anchors) || (how === "main" && path && checks.onMainTree?.(path, base))) {
      spent[key] = "main";
      changed = true;
      continue;
    }
    if (spent[key] === how || !reached(anchors)) continue;
    spent[key] = how;
    changed = true;
  }
  if (changed) writeMetadataValue(mustAskSpentKey(projectId), JSON.stringify(spent));
}
