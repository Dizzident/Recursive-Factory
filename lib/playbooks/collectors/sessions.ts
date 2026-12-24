import { hasLiveRuntimeForAppSession } from "@/lib/claude/runtime-session-service";
import { listAutopilotAudit, listSessionsForProject } from "@/lib/mock-db";
import { oneLine, capText } from "@/lib/playbooks/text";
import { computeSessionSuccessRate, formatSessionSuccessRate } from "@/lib/session-metrics";
import { COLLECTOR_MAX_CHARS } from "./types";
import type { CollectorContext } from "./types";
import type { Session } from "@/lib/types";

const ALL_AUDIT_ENTRIES = 1_000_000;
/** The line the v11 data upgrade (lib/mock-db.ts) added to the plans it closed; it wrote no audit record. */
const V11_CLOSE_LINE = "Failure: Its plan was rejected and the tasks went back to the queue.";

/** Ids of the sessions the audit says were closed: plan rejected or sent back, or interrupted planning released. */
function closeRecords(projectId: string): Set<string> {
  const ids = new Set<string>();
  for (const { ruleId, summary, refs } of listAutopilotAudit(projectId, ALL_AUDIT_ENTRIES)) {
    const id = refs?.sessionId;
    if (id && (ruleId === "plan_approval" || ruleId === "escalation") && summary.startsWith(`Closed ${id}`)) {
      ids.add(id);
    }
  }
  return ids;
}

/**
 * A plan closed before any work, not a failure. A stored `closedReason` (gave way, split) says so itself. For the other
 * closes the audit does: they skip reflection, and a later move to completed or failed queues one, so a reflection status
 * means the session was put back to work. An agent conversation means nothing here: opening a failed session's page
 * connects one. Anything that cannot be told apart counts as failed.
 */
function closedWithoutWork(session: Session, recorded: Set<string>): boolean {
  if (session.status !== "failed") return false;
  if (session.closedReason) return true;
  if (session.reflectionStatus) return false;
  return recorded.has(session.id) || (Boolean(session.dispatchedTaskIds?.length) && session.plan.split("\n").at(-1) === V11_CLOSE_LINE);
}

export function collectSessions(context: CollectorContext): string {
  const sessions = listSessionsForProject(context.project.id);
  if (!sessions.length) {
    return "The project has no sessions yet.";
  }
  const since = new Date(context.now.getTime() - context.playbook.windowHours * 3_600_000).toISOString();

  const recorded = closeRecords(context.project.id);
  const closed = new Set(sessions.filter((session) => closedWithoutWork(session, recorded)).map((session) => session.id));
  const byStatus = new Map<string, number>();
  for (const session of sessions) {
    const status = closed.has(session.id) ? "closed_without_work" : session.status;
    byStatus.set(status, (byStatus.get(status) ?? 0) + 1);
  }
  const recent = sessions.filter((session) => session.updatedAt >= since);
  const working = recent.filter((session) => !closed.has(session.id) && (session.status === "executing" || session.status === "completed" || session.status === "failed"));
  const stalled = sessions.filter((session) => session.status === "executing" && !hasLiveRuntimeForAppSession(session.id));

  const pushOutcomes = new Map<string, number>();
  for (const session of sessions.filter((candidate) => candidate.branchPush)) {
    const status = session.branchPush!.status;
    pushOutcomes.set(status, (pushOutcomes.get(status) ?? 0) + 1);
  }
  const failedPushes = sessions.filter((session) => session.branchPush?.status === "failed" && session.branchPush.at >= since);

  const lines = [
    `Sessions by status (all time): ${[...byStatus.entries()].map(([status, count]) => `${status}=${count}`).join(", ")}`,
    `Success rate (completed / working sessions that finished): ${formatSessionSuccessRate(computeSessionSuccessRate(sessions.filter((session) => !closed.has(session.id))))}`,
    `Sessions touched in the last ${context.playbook.windowHours}h: ${recent.length}. Working sessions (executing, completed or failed while working): ${working.length}, of which ${working.filter((s) => s.status === "failed").length} failed while working and ${working.filter((s) => s.status === "completed").length} completed. Plans closed without work (not failures): ${recent.filter((s) => closed.has(s.id)).length}`,
    `Stalled sessions (executing but no live Claude process): ${stalled.length}`,
    ...stalled.slice(0, 10).map((session) => `  - ${session.id} since ${session.updatedAt}: ${oneLine(session.initialPrompt, 100)}`),
    `Branch push outcomes (all time): ${pushOutcomes.size ? [...pushOutcomes.entries()].map(([status, count]) => `${status}=${count}`).join(", ") : "none recorded"}`,
    ...failedPushes.slice(0, 5).map((session) => `  - push failed for ${session.id} at ${session.branchPush!.at}: ${oneLine(session.branchPush!.message, 160)}`)
  ];
  return capText(lines.join("\n"), COLLECTOR_MAX_CHARS, "session summary");
}
