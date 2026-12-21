import { readMetadataValue, writeMetadataValue } from "@/lib/mock-db";
import type { IntegrationBranchState } from "@/lib/types";

export const INTEGRATION_BRANCH = "rf/integration";

/** What the project's integration branch looks like, kept in metadata (one record per project). */
export function getProjectIntegrationState(projectId: string): IntegrationBranchState {
  try {
    const parsed = JSON.parse(readMetadataValue(`integration_state:${projectId}`) ?? "null") as IntegrationBranchState | null;
    if (parsed && typeof parsed === "object" && parsed.branch) {
      return parsed;
    }
  } catch {
    // fall through to the empty state
  }
  return { branch: INTEGRATION_BRANCH, status: "empty", mergedSessionIds: [], queuedSessionIds: [], updatedAt: new Date(0).toISOString() };
}

export function saveProjectIntegrationState(projectId: string, state: Omit<IntegrationBranchState, "updatedAt" | "branch">): IntegrationBranchState {
  const saved: IntegrationBranchState = { ...state, branch: INTEGRATION_BRANCH, updatedAt: new Date().toISOString() };
  writeMetadataValue(`integration_state:${projectId}`, JSON.stringify(saved));
  return saved;
}
