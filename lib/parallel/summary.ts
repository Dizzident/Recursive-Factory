import { ciRunUrl, readCiState } from "@/lib/ci-watch/state";
import { getWaitingBatches } from "@/lib/autonomy/dispatcher";
import type { WaitingBatch } from "@/lib/autonomy/dispatcher";
import { getProjectIntegrationState } from "@/lib/integration-state";
import { getParentRepositoryByProjectId, listSessionsForProject } from "@/lib/mock-db";
import { effectiveSessionLimit, runningSessions, sessionCapacity } from "@/lib/parallel/capacity";
import type { IntegrationBranchState, Session } from "@/lib/types";

export interface ParallelSummary {
  limit: number;
  projectLimit: number;
  globalCap: number;
  running: Array<Pick<Session, "id" | "initialPrompt" | "branchName" | "areas">>;
  /** Approved sessions waiting for a slot or for another session to finish, with the reason. */
  waitingSessions: Array<{ id: string; title: string; reason: string }>;
  waitingBatches: WaitingBatch[];
  integration: IntegrationBranchState;
  /** Latest GitHub CI result of each watched branch (lib/ci-watch). */
  ci: Array<{ branch: string; passed: boolean; commit: string; at: string; url: string }>;
  /** Accepted sessions and where their branch is in the integration flow. */
  integrationSessions: Array<{ id: string; title: string; status: NonNullable<Session["integrationState"]>["status"]; message?: string }>;
}

function titleOf(session: Pick<Session, "id" | "initialPrompt">): string {
  return (session.initialPrompt.split("\n").find((line) => line.trim()) ?? session.id).replace(/^#+\s*/, "").slice(0, 80);
}

function ciResults(projectId: string): ParallelSummary["ci"] {
  const parent = getParentRepositoryByProjectId(projectId);
  if (!parent) return [];
  return Object.entries(readCiState(projectId))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([branch, state]) => ({
      branch,
      passed: state.conclusion === "success",
      commit: state.sha.slice(0, 7),
      at: state.at,
      url: ciRunUrl(parent.githubOrg, parent.githubRepoName, state.runId)
    }));
}

/** What the project page shows about parallel work. */
export function buildParallelSummary(projectId: string): ParallelSummary {
  const sessions = listSessionsForProject(projectId);
  const capacity = sessionCapacity(projectId);
  return {
    limit: effectiveSessionLimit(projectId),
    projectLimit: capacity.projectLimit,
    globalCap: capacity.globalCap,
    running: runningSessions(projectId).map((session) => ({ id: session.id, initialPrompt: session.initialPrompt, branchName: session.branchName, areas: session.areas })),
    waitingSessions: sessions
      .filter((session) => session.status === "approved" && session.autoStart)
      .map((session) => ({ id: session.id, title: titleOf(session), reason: session.waitReason ?? "Waiting for a free session slot." })),
    waitingBatches: getWaitingBatches(projectId),
    integration: getProjectIntegrationState(projectId),
    ci: ciResults(projectId),
    integrationSessions: sessions
      .filter((session) => session.integrationState)
      .map((session) => ({ id: session.id, title: titleOf(session), status: session.integrationState!.status, message: session.integrationState!.message }))
  };
}
