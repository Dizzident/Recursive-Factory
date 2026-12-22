/** The latest CI result per branch of a project: one metadata value, no schema change. */
import { SAFE_BRANCH_NAME } from "@/lib/git-runtime";
import { ciStateKey, readMetadataValue, writeMetadataValue } from "@/lib/mock-db";

export const CI_CONCLUSIONS = ["success", "failure", "timed_out", "startup_failure"] as const;
export type CiConclusion = (typeof CI_CONCLUSIONS)[number];

const MAX_REPORTED = 20;
export const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

export interface CiBranchState {
  conclusion: CiConclusion;
  sha: string;
  runId: number;
  /** When the run was created. */
  at: string;
  /** `<workflow id>:<sha>` pairs already dealt with, oldest first. */
  reported: string[];
}

export type CiState = Record<string, CiBranchState>;

function parseBranch(value: unknown): CiBranchState | undefined {
  const entry = value as Partial<CiBranchState> | null;
  if (
    !entry ||
    !CI_CONCLUSIONS.includes(entry.conclusion as CiConclusion) ||
    typeof entry.sha !== "string" ||
    !SHA.test(entry.sha) ||
    !Number.isSafeInteger(entry.runId) ||
    (entry.runId as number) <= 0 ||
    typeof entry.at !== "string" ||
    !Number.isFinite(Date.parse(entry.at))
  ) {
    return undefined;
  }
  const reported = Array.isArray(entry.reported) ? entry.reported.filter((item): item is string => typeof item === "string").slice(-MAX_REPORTED) : [];
  return { conclusion: entry.conclusion as CiConclusion, sha: entry.sha, runId: entry.runId as number, at: entry.at, reported };
}

export function readCiState(projectId: string): CiState {
  let stored: unknown;
  try {
    stored = JSON.parse(readMetadataValue(ciStateKey(projectId)) ?? "{}");
  } catch {
    return {};
  }
  const state: CiState = {};
  for (const [branch, value] of Object.entries(stored && typeof stored === "object" ? stored : {})) {
    const entry = SAFE_BRANCH_NAME.test(branch) ? parseBranch(value) : undefined;
    if (entry) state[branch] = entry;
  }
  return state;
}

export function writeCiBranch(projectId: string, branch: string, entry: CiBranchState): void {
  writeMetadataValue(ciStateKey(projectId), JSON.stringify({ ...readCiState(projectId), [branch]: { ...entry, reported: entry.reported.slice(-MAX_REPORTED) } }));
}

/** Built by the app from validated parts, never taken from an API answer. */
export function ciRunUrl(owner: string, name: string, runId: number): string {
  return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/actions/runs/${Math.trunc(runId)}`;
}
