import { executingSessionState } from "@/lib/autonomy/interruption";
import type { ExecutingSessionState } from "@/lib/autonomy/interruption";
import { listAttentionItems, listAutopilotAudit, listSessionsForProject } from "@/lib/mock-db";
import { oneLine, capText } from "@/lib/playbooks/text";
import { computeSessionSuccessRate, formatSessionSuccessRate } from "@/lib/session-metrics";
import { COLLECTOR_MAX_CHARS } from "./types";
import type { CollectorContext } from "./types";
import type { AttentionItem, Session } from "@/lib/types";
import { getRun } from "@/lib/workflows/store";

const ALL_AUDIT_ENTRIES = 1_000_000;
const MAX_QUIET_ROWS = 10;
const MAX_FINISHED_ROWS = 10;
const MAX_DECISIONS_PER_ROW = 2;
/** Executing sessions with no live process, except those that finished their turn, which get a section of their own. */
type QuietState = Exclude<ExecutingSessionState, "live" | "idle_after_success">;
/** Their labels, in the order they are listed: interrupted first, so the row limit cuts them last. */
const QUIET_LABELS: Record<QuietState, string> = {
  interrupted: "interrupted",
  held_by_host: "held by the agent host",
  just_quiet: "went quiet moments ago"
};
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

/** When the last turn ended, in ms, or NaN. Not `session.updatedAt`: recording a turn leaves it, and other edits move it. */
function turnEndedAt({ agentTurn }: Session): number {
  const endedAt = Date.parse(agentTurn?.endedAt ?? "");
  return Number.isNaN(endedAt) ? Date.parse(agentTurn?.updatedAt ?? "") : endedAt;
}

function formatWait(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) return `${Math.floor(hours / 24)}d ${hours % 24}h`;
  return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

/** Sorts times in ms oldest first, unreadable ones (NaN) last. */
const oldestFirst = (a: number, b: number) => (Number.isNaN(a) ? Infinity : a) - (Number.isNaN(b) ? Infinity : b) || 0;

/** The session a decision names, itself or through its workflow run; undefined when it names none or the run is gone. */
function sessionOfDecision({ decision }: AttentionItem): string | undefined {
  const action = decision?.action;
  if (action?.type === "workflow_step") return getRun(action.runId)?.subject.sessionId;
  return action && "sessionId" in action ? action.sessionId : undefined;
}

/**
 * The project's open decisions by the session they name, oldest first. `membersOnly` ones are left out whole: people
 * who are not members may read a run's report.
 */
function pendingDecisions(projectId: string): Map<string, AttentionItem[]> {
  const bySession = new Map<string, AttentionItem[]>();
  const open = listAttentionItems({ projectIds: [projectId], status: "open" }).filter((item) => item.kind === "decision" && !item.membersOnly);
  for (const item of open.sort((a, b) => oldestFirst(Date.parse(a.createdAt), Date.parse(b.createdAt)))) {
    const sessionId = sessionOfDecision(item);
    if (sessionId) bySession.set(sessionId, [...(bySession.get(sessionId) ?? []), item]);
  }
  return bySession;
}

/** Id, type and age only: a question's title, text or request must not reach the prompts this report goes into. */
function decisionNote(decisions: AttentionItem[], now: Date): string {
  if (!decisions.length) return "no pending decision found";
  const shown = decisions.slice(0, MAX_DECISIONS_PER_ROW).map(({ id, createdAt, decision }) => {
    const asked = Date.parse(createdAt);
    return `${id} (${decision!.action.type}, open ${Number.isNaN(asked) ? "time unknown" : formatWait(now.getTime() - asked)})`;
  });
  const more = decisions.length - shown.length;
  return `pending decision${decisions.length > 1 ? "s" : ""} ${shown.join(", ")}${more ? ` and ${more} more` : ""}`;
}

/** The section on sessions whose last turn finished successfully, longest wait first; empty when there are none. */
function finishedTurnLines(sessions: Session[], projectId: string, now: Date): string[] {
  if (!sessions.length) return [];
  const pending = pendingDecisions(projectId);
  const rows = sessions.map((session) => ({ session, ended: turnEndedAt(session) })).sort((a, b) => oldestFirst(a.ended, b.ended));
  return [
    `Finished turn, not concluded (executing sessions with no live Claude process, not stalled; longest wait first; members-only questions are not shown): ${rows.length}`,
    ...rows.slice(0, MAX_FINISHED_ROWS).map(({ session, ended }) => {
      const wait = Number.isNaN(ended) ? "an unknown time, waiting time unknown" : `${new Date(ended).toISOString()}, waiting ${formatWait(now.getTime() - ended)}`;
      // The note stands before the prompt, so a prompt's text cannot pass for it.
      return `  - ${session.id} turn finished at ${wait}, ${decisionNote(pending.get(session.id) ?? [], now)}: ${oneLine(session.initialPrompt, 100)}`;
    }),
    ...(rows.length > MAX_FINISHED_ROWS ? [`  - ${rows.length - MAX_FINISHED_ROWS} more not shown`] : [])
  ];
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
  const quietByState: Record<QuietState, Session[]> = { interrupted: [], held_by_host: [], just_quiet: [] };
  const finished: Session[] = [];
  for (const session of sessions) {
    const state = executingSessionState(session, context.now);
    if (state === "idle_after_success") finished.push(session);
    else if (state && state !== "live") quietByState[state].push(session);
  }
  const quiet = (Object.keys(QUIET_LABELS) as QuietState[]).flatMap((state) => quietByState[state].map((session) => ({ session, label: QUIET_LABELS[state] })));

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
    `Stalled sessions (interrupted: no live Claude process and the last turn did not finish successfully): ${quietByState.interrupted.length}`,
    `Other executing sessions with no live Claude process, left alone on purpose (not stalled): held by the agent host (paused for a host update)=${quietByState.held_by_host.length}, finished turn, not concluded=${finished.length}, went quiet moments ago=${quietByState.just_quiet.length}`,
    ...quiet.slice(0, MAX_QUIET_ROWS).map(({ session, label }) => `  - ${session.id} since ${session.updatedAt} [${label}]: ${oneLine(session.initialPrompt, 100)}`),
    ...(quiet.length > MAX_QUIET_ROWS ? [`  - ${quiet.length - MAX_QUIET_ROWS} more not shown`] : []),
    ...finishedTurnLines(finished, context.project.id, context.now),
    `Branch push outcomes (all time): ${pushOutcomes.size ? [...pushOutcomes.entries()].map(([status, count]) => `${status}=${count}`).join(", ") : "none recorded"}`,
    ...failedPushes.slice(0, 5).map((session) => `  - push failed for ${session.id} at ${session.branchPush!.at}: ${oneLine(session.branchPush!.message, 160)}`)
  ];
  return capText(lines.join("\n"), COLLECTOR_MAX_CHARS, "session summary");
}
