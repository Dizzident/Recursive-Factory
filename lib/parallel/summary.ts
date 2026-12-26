import { ciRunUrl, readCiState } from "@/lib/ci-watch/state";
import { getWaitingBatches } from "@/lib/autonomy/dispatcher";
import type { WaitingBatch } from "@/lib/autonomy/dispatcher";
import { SERIAL_AREA_PREFIX } from "@/lib/dispatch/areas";
import { readUpdaterHistory, readUpdaterStatus } from "@/lib/host-updater/status";
import type { UpdaterHistory, UpdaterStatus } from "@/lib/host-updater/status";
import { getProjectIntegrationState } from "@/lib/integration-state";
import { getParentRepositoryByProjectId, getSessionById, listSessionsForProject } from "@/lib/mock-db";
import { effectiveSessionLimit, holdsSlot, runningSessions, sessionCapacity } from "@/lib/parallel/capacity";
import { TEMPLATE_PROJECT_ID } from "@/lib/playbooks/templates";
import type { IntegrationBranchState, Session } from "@/lib/types";

/** The session holding a waiting batch back, as it is when the page is read. */
export interface BlockedBy {
  lead: string;
  sessionId: string;
  /** Absent when the session no longer exists. */
  title?: string;
  state: "not_started" | "in_progress" | "ended" | "gone";
}

export interface ParallelSummary {
  limit: number;
  projectLimit: number;
  globalCap: number;
  running: Array<Pick<Session, "id" | "initialPrompt" | "branchName" | "areas">>;
  /** Approved sessions waiting for a slot or for another session to finish, with the reason. */
  waitingSessions: Array<{ id: string; title: string; reason: string }>;
  waitingBatches: Array<WaitingBatch & { blockedBy?: BlockedBy }>;
  integration: IntegrationBranchState;
  /** Latest GitHub CI result of each watched branch (lib/ci-watch). */
  ci: Array<{ branch: string; passed: boolean; commit: string; at: string; url: string; notRun?: { reason: string; url: string } }>;
  /** What the host updater last reported; it covers the whole server, so only the factory's own project has it. */
  updater: UpdaterStatus | null;
  /** The updates the host updater made; only on the factory's own project. */
  updaterHistory: UpdaterHistory | null;
  /** Unfinished sessions whose last `npm ci` failed: the newest few and how many there are in all. */
  failedInstalls: { total: number; newest: Array<{ id: string; title: string; durationMs: number }> };
  /** Accepted sessions and where their branch is in the integration flow. */
  integrationSessions: Array<{ id: string; title: string; status: NonNullable<Session["integrationState"]>["status"]; message?: string }>;
}

const MAX_FAILED_INSTALLS = 5;

function failedInstalls(sessions: Session[]): ParallelSummary["failedInstalls"] {
  const failed = sessions
    .filter((session) => session.status !== "completed" && session.dependencyInstall?.outcome === "failed")
    .sort((a, b) => b.dependencyInstall!.at.localeCompare(a.dependencyInstall!.at));
  return {
    total: failed.length,
    newest: failed.slice(0, MAX_FAILED_INSTALLS).map((session) => ({ id: session.id, title: titleOf(session), durationMs: session.dependencyInstall!.durationMs }))
  };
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
      url: ciRunUrl(parent.githubOrg, parent.githubRepoName, state.runId),
      notRun: state.notRun && { reason: state.notRun.reason, url: ciRunUrl(parent.githubOrg, parent.githubRepoName, state.notRun.runId) }
    }));
}

function blockedBy(projectId: string, blocker: NonNullable<WaitingBatch["blocker"]>): BlockedBy {
  const session = getSessionById(blocker.sessionId);
  if (!session || session.projectId !== projectId) return { ...blocker, state: "gone" };
  const state = session.status === "completed" || session.status === "failed" ? "ended" : session.status === "executing" || holdsSlot(session) ? "in_progress" : "not_started";
  return { ...blocker, title: titleOf(session), state };
}

/** What the project page shows about parallel work. */
export function buildParallelSummary(projectId: string): ParallelSummary {
  const sessions = listSessionsForProject(projectId);
  const capacity = sessionCapacity(projectId);
  return {
    limit: effectiveSessionLimit(projectId),
    projectLimit: capacity.projectLimit,
    globalCap: capacity.globalCap,
    running: runningSessions(projectId).map((session) => ({ id: session.id, initialPrompt: session.initialPrompt, branchName: session.branchName, areas: session.areas?.filter((area) => !area.startsWith(SERIAL_AREA_PREFIX)) })),
    waitingSessions: sessions
      .filter((session) => session.status === "approved" && session.autoStart)
      .map((session) => ({ id: session.id, title: titleOf(session), reason: session.waitReason ?? "Waiting for a free session slot." })),
    waitingBatches: getWaitingBatches(projectId).map((batch) => (batch.blocker ? { ...batch, blockedBy: blockedBy(projectId, batch.blocker) } : batch)),
    integration: getProjectIntegrationState(projectId),
    ci: ciResults(projectId),
    updater: projectId === TEMPLATE_PROJECT_ID ? readUpdaterStatus() : null,
    updaterHistory: projectId === TEMPLATE_PROJECT_ID ? readUpdaterHistory() : null,
    failedInstalls: failedInstalls(sessions),
    integrationSessions: sessions
      .filter((session) => session.integrationState)
      .map((session) => ({ id: session.id, title: titleOf(session), status: session.integrationState!.status, message: session.integrationState!.message }))
  };
}
