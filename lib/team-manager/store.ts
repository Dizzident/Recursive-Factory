/** What the Team Manager remembers between runs: one bounded record per project (deleted with the project). */
import { readMetadataValue, teamManagerStateKey, writeMetadataValue } from "@/lib/mock-db";
import type { Advice } from "@/lib/team-manager/advise";
import type { Finding, FindingKind } from "@/lib/team-manager/detect";

export interface ActionRecord {
  at: string;
  operation: string;
  targetId: string;
  summary: string;
  findingId?: string;
}

export interface PolicyProposalRecord {
  kind: FindingKind;
  area: "security" | "architecture";
  title: string;
  /** The task that carries the proposal; its status says whether it is decided. */
  taskId: string;
  createdAt: string;
}

export interface DuplicateNote {
  taskIds: string[];
  reason: string;
}

export interface TeamManagerState {
  updatedAt?: string;
  findings: Finding[];
  /** Fingerprint of the findings the stored advice was given for; only a successful call sets it. */
  fingerprint?: string;
  advice?: Advice;
  /** Failed advice calls for one fingerprint, so an unanswerable question is not paid for on every run. */
  failed?: { fingerprint: string; count: number };
  /** Times each operation was tried on each target (`<operation>:<target>`), so caps survive restarts. */
  attempts: Record<string, number>;
  actions: ActionRecord[];
  /** Distinct targets seen per finding kind, with the day each was first seen: how recurrence is judged. */
  history: Partial<Record<FindingKind, Record<string, string>>>;
  policy: PolicyProposalRecord[];
  duplicates: DuplicateNote[];
  dispatch?: { code: string; since: string };
  /** The stored record is not readable: caps cannot be checked, so nothing is done and it is not overwritten. */
  unreadable?: true;
}

export const MAX_ACTIONS = 100;
const MAX_HISTORY_PER_KIND = 50;
const HISTORY_MS = 14 * 24 * 60 * 60_000;
const MAX_POLICY = 50;

const empty = (): TeamManagerState => ({ findings: [], attempts: {}, actions: [], history: {}, policy: [], duplicates: [] });

export function readState(projectId: string): TeamManagerState {
  const stored = readMetadataValue(teamManagerStateKey(projectId));
  if (stored === undefined) return empty();
  try {
    const parsed: unknown = JSON.parse(stored);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { ...empty(), ...(parsed as Partial<TeamManagerState>) };
  } catch {
    // Unreadable.
  }
  return { ...empty(), unreadable: true };
}

export function writeState(projectId: string, state: TeamManagerState): void {
  if (state.unreadable) return;
  // Only the dated priority keys are dropped, from earlier days: a once-only attempt is never forgotten.
  const today = state.updatedAt?.slice(0, 10) ?? "";
  const attempts = Object.entries(state.attempts).filter(([key]) => !key.startsWith("set_priority:") || key.endsWith(today));
  writeMetadataValue(
    teamManagerStateKey(projectId),
    JSON.stringify({
      ...state,
      attempts: Object.fromEntries(attempts),
      actions: state.actions.slice(-MAX_ACTIONS),
      policy: state.policy.slice(-MAX_POLICY)
    })
  );
}

/** Adds this run's targets to the history and drops what is older than two weeks. */
export function noteHistory(state: TeamManagerState, findings: readonly Finding[], now: Date): void {
  const cutoff = new Date(now.getTime() - HISTORY_MS).toISOString();
  for (const finding of findings) {
    const seen = (state.history[finding.kind] ??= {});
    seen[finding.targetId] ??= now.toISOString();
  }
  for (const [kind, seen] of Object.entries(state.history)) {
    state.history[kind as FindingKind] = Object.fromEntries(Object.entries(seen!).filter(([, at]) => at >= cutoff).slice(-MAX_HISTORY_PER_KIND));
  }
}

export const recurrence = (state: TeamManagerState, kind: FindingKind): number => Object.keys(state.history[kind] ?? {}).length;
