import { hasLiveRuntimeForAppSession } from "@/lib/claude/runtime-session-service";
import { listSessionsForProject } from "@/lib/mock-db";
import { oneLine, capText } from "@/lib/playbooks/text";
import { computeSessionSuccessRate, formatSessionSuccessRate } from "@/lib/session-metrics";
import { COLLECTOR_MAX_CHARS } from "./types";
import type { CollectorContext } from "./types";

export function collectSessions(context: CollectorContext): string {
  const sessions = listSessionsForProject(context.project.id);
  if (!sessions.length) {
    return "The project has no sessions yet.";
  }
  const since = new Date(context.now.getTime() - context.playbook.windowHours * 3_600_000).toISOString();

  const byStatus = new Map<string, number>();
  for (const session of sessions) {
    const status = session.closedReason ? "closed" : session.status;
    byStatus.set(status, (byStatus.get(status) ?? 0) + 1);
  }
  const recent = sessions.filter((session) => session.updatedAt >= since);
  const stalled = sessions.filter((session) => session.status === "executing" && !hasLiveRuntimeForAppSession(session.id));

  const pushOutcomes = new Map<string, number>();
  for (const session of sessions.filter((candidate) => candidate.branchPush)) {
    const status = session.branchPush!.status;
    pushOutcomes.set(status, (pushOutcomes.get(status) ?? 0) + 1);
  }
  const failedPushes = sessions.filter((session) => session.branchPush?.status === "failed" && session.branchPush.at >= since);

  const lines = [
    `Sessions by status (all time): ${[...byStatus.entries()].map(([status, count]) => `${status}=${count}`).join(", ")}`,
    `Success rate (completed / finished): ${formatSessionSuccessRate(computeSessionSuccessRate(sessions))}`,
    `Sessions touched in the last ${context.playbook.windowHours}h: ${recent.length} (${recent.filter((s) => s.status === "failed" && !s.closedReason).length} failed, ${recent.filter((s) => s.status === "completed").length} completed)`,
    `Stalled sessions (executing but no live Claude process): ${stalled.length}`,
    ...stalled.slice(0, 10).map((session) => `  - ${session.id} since ${session.updatedAt}: ${oneLine(session.initialPrompt, 100)}`),
    `Branch push outcomes (all time): ${pushOutcomes.size ? [...pushOutcomes.entries()].map(([status, count]) => `${status}=${count}`).join(", ") : "none recorded"}`,
    ...failedPushes.slice(0, 5).map((session) => `  - push failed for ${session.id} at ${session.branchPush!.at}: ${oneLine(session.branchPush!.message, 160)}`)
  ];
  return capText(lines.join("\n"), COLLECTOR_MAX_CHARS, "session summary");
}
