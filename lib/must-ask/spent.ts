/**
 * When a yes to something on the must-ask list ends: once the change it was given for has reached `main` (decision 0062,
 * changed on 2026-12-27). Until then it counts for that change wherever it is checked: the merge, a retry of the merge,
 * and the door to main. After that the same effect brought in again, as when a file is put back to a version a person
 * allowed once or a spending limit is raised again after it was lowered, asks again.
 *
 * Where each yes's change is, by the commit or commits that must be on `main` for it to have reached it:
 * - the day's question about work that waits before main: the steps of the group the effect was asked in, or, for a merge
 *   held for that question, the merge the app made of it once it made one;
 * - any other question that names a session (finished work): the session's merge;
 * - what the owners settled for a session: that session's merge.
 * A yes with nothing to go by (a deploy request, whose fingerprint is the request itself, used once; a data upgrade's
 * losses, one step that runs once) or whose merge was never made does not end this way.
 *
 * Which yeses ended is stored when the app learns where `main` is (`markReached`, main-door.ts), and, for the merge and
 * finished work only, when the door let a commit go to main: those checks do not read GitHub.
 */
import { getSessionById, listAttentionItems, listAutopilotAudit, mustAskSpentKey, readMetadataValue, writeMetadataValue } from "@/lib/mock-db";
import type { AttentionItem } from "@/lib/types";

import { allowedBy, personAnswered } from "./answers";

/** How it is known that the change reached main: GitHub's main was read and holds it, or the door let it go there. */
export type Reached = "main" | "door";

/** Which checks look: the door to main and its daily question go by `main` only; the merge and finished work by both. */
export type YesUse = "door" | "merge";

export interface PersonYes {
  /** The question's id. */
  source: string;
  fingerprint: string;
  /** Commits that must all be on main; undefined while that is not known (a held merge not made yet), or never. */
  anchors?: string[];
}

function mergeOf(sessionId: string | undefined): string[] | undefined {
  if (!sessionId) return undefined;
  const state = getSessionById(sessionId)?.integrationState;
  return state?.status === "merged" && state.mergedCommit ? [state.mergedCommit] : undefined;
}

function anchorsOf(item: AttentionItem, fingerprint: string): string[] | undefined {
  const action = item.decision!.action;
  if (action.type === "record_only" && action.topic === "main_door") {
    const group = action.groups?.find(({ fingerprints }) => fingerprints.includes(fingerprint));
    if (group?.held) return mergeOf(group.held.sessionId);
    if (group?.culprits.length) return [...group.culprits];
    return action.tip ? [action.tip] : undefined;
  }
  return mergeOf("sessionId" in action && typeof action.sessionId === "string" ? action.sessionId : undefined);
}

/** Every effect a person said yes to in this project, with where its change is. */
export function personYeses(projectId: string): PersonYes[] {
  return listAttentionItems({ projectIds: [projectId] }).flatMap((item) => {
    const { status, decision } = item;
    if (status !== "answered" || !decision?.answer || !personAnswered(decision.answer)) return [];
    return allowedBy(decision, decision.answer.optionId).map(({ fingerprint }) => ({ source: item.id, fingerprint, anchors: anchorsOf(item, fingerprint) }));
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

/** The yeses that ended, as `source:fingerprint`, for the checks of `use`. */
export function spentYeses(projectId: string, use: YesUse): Set<string> {
  return new Set(Object.entries(readSpent(projectId)).flatMap(([key, how]) => (how === "main" || use === "merge" ? [key] : [])));
}

/**
 * Stores which yeses' changes `commit` holds, as known by `how`. `onMain(anchor)`: whether that commit is `commit` or
 * before it. Owners' settlements count by the session they were for.
 */
export function markSpent(projectId: string, how: Reached, onMain: (anchor: string) => boolean): void {
  const spent = readSpent(projectId);
  let changed = false;
  const memo = new Map<string, boolean>();
  const reached = (anchors: readonly string[] | undefined) => Boolean(anchors?.length) && anchors!.every((anchor) => memo.get(anchor) ?? (memo.set(anchor, onMain(anchor)), memo.get(anchor)!));
  const settled = listAutopilotAudit(projectId, 5000).flatMap((entry) => {
    const { sessionId, fingerprints } = entry.refs ?? {};
    return entry.ruleId === "owners_settled_rule" && sessionId ? (fingerprints?.split(",").filter(Boolean) ?? []).map((fingerprint) => ({ source: settledSource(sessionId), fingerprint, anchors: mergeOf(sessionId) })) : [];
  });
  for (const { source, fingerprint, anchors } of [...personYeses(projectId), ...settled]) {
    const key = `${source}:${fingerprint}`;
    if (spent[key] === "main" || spent[key] === how) continue;
    if (!reached(anchors)) continue;
    spent[key] = how;
    changed = true;
  }
  if (changed) writeMetadataValue(mustAskSpentKey(projectId), JSON.stringify(spent));
}
