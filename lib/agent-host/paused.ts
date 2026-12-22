/**
 * Conversations that stay paused: the attention alert and the state the project and session pages show. Derived from
 * the runtime session rows and the host's status; no state of its own besides the "just resumed" set.
 */
import { getHostClient } from "@/lib/agent-host/client";
import type { HostClient } from "@/lib/agent-host/client";
import type { HostInfo, HostSessionInfo } from "@/lib/agent-host/protocol";
import { listHostOwnedRuntimeSessions } from "@/lib/claude/runtime-session-repo";
import type { ClaudeRuntimeSessionRow } from "@/lib/claude/runtime-session-repo";
import { getLogger } from "@/lib/logging/logger";
import { createAttentionItem, getSessionById, listAttentionItems } from "@/lib/mock-db";

const logger = getLogger("agent-host.paused");

export const PAUSED_ALERT_AFTER_MS = 5 * 60_000;
const TITLE_PREFIX = "Conversation paused: ";

export interface HostView {
  host: HostInfo;
  sessions: HostSessionInfo[];
}

export interface PausedConversation {
  runtimeSessionId: string;
  appSessionId: string;
  state: "paused" | "resuming";
  pausedAt?: string;
}

const globalState = globalThis as typeof globalThis & { __rfResumingConversations?: Set<string> };

function resumingSet(): Set<string> {
  globalState.__rfResumingConversations ??= new Set();
  return globalState.__rfResumingConversations;
}

/** Reconcile reports what it resumed, and forgets it once the conversation is past "starting". */
export function markResuming(runtimeSessionId: string): void {
  resumingSet().add(runtimeSessionId);
}

export function clearResuming(runtimeSessionId: string): void {
  resumingSet().delete(runtimeSessionId);
}

const alertTitle = (row: ClaudeRuntimeSessionRow) => `${TITLE_PREFIX}session ${row.appSessionId}, runtime ${row.runtimeSessionId}`;

const isOverdue = (row: ClaudeRuntimeSessionRow, now: Date) => Boolean(row.pausedAt) && now.getTime() - Date.parse(row.pausedAt!) > PAUSED_ALERT_AFTER_MS;

/** A paused conversation of a finished or removed session is stopped, not resumed: there is nothing to tell. */
const isAwaited = (row: ClaudeRuntimeSessionRow) => getSessionById(row.appSessionId)?.status === "executing";

/**
 * Raises one warning per pause for conversations paused longer than PAUSED_ALERT_AFTER_MS. `view` is undefined when
 * the host cannot be reached. The alert names ids only, never anything from the conversation or an error.
 */
export function raisePausedAlerts(view: HostView | undefined, resumed: ReadonlySet<string>, now: Date = new Date()): void {
  // A drain that still has turns running is work in progress, not a forgotten pause.
  if (view?.host.draining && view.host.sessions.starting + view.host.sessions.running > 0) {
    return;
  }
  const manual = new Set(view?.sessions.filter((info) => info.pauseReason === "manual").map((info) => info.runtimeSessionId));
  const overdue = listHostOwnedRuntimeSessions().filter(
    (row) => row.hostState === "paused" && !resumed.has(row.runtimeSessionId) && !manual.has(row.runtimeSessionId) && isOverdue(row, now) && isAwaited(row)
  );
  if (!overdue.length) {
    return;
  }
  const items = listAttentionItems();
  for (const row of overdue) {
    const title = alertTitle(row);
    // Open, or raised since this pause began (and then acknowledged or dismissed): do not raise it again.
    if (items.some((item) => item.membersOnly && item.projectId === row.projectId && item.title === title && (item.status === "open" || item.createdAt >= row.pausedAt!))) {
      continue;
    }
    createAttentionItem({
      projectId: row.projectId,
      severity: "warning",
      title,
      detail: `This conversation has been paused for more than ${PAUSED_ALERT_AFTER_MS / 60_000} minutes and has not resumed.`,
      recommendation: "Open the session. An administrator can resume paused conversations under Admin, System Settings.",
      link: `/projects/${row.projectId}/sessions/${row.appSessionId}`,
      membersOnly: true
    });
    logger.warn("a conversation stays paused", { projectId: row.projectId, sessionId: row.appSessionId, runtimeSessionId: row.runtimeSessionId });
  }
}

/** Ids of open paused alerts whose conversation is no longer paused. */
export function findStalePausedAlerts(resumed: ReadonlySet<string>): string[] {
  const open = listAttentionItems({ status: "open" }).filter((item) => item.membersOnly && item.title.startsWith(TITLE_PREFIX));
  if (!open.length) {
    return [];
  }
  const paused = new Set(
    listHostOwnedRuntimeSessions()
      .filter((row) => row.hostState === "paused" && !resumed.has(row.runtimeSessionId))
      .map(alertTitle)
  );
  return open.filter((item) => !paused.has(item.title)).map((item) => item.id);
}

/**
 * Paused and resuming conversations of one project (or one of its sessions). The caller has checked access to the
 * project. The host is only asked when there is a paused row.
 */
export async function listPausedConversations(
  projectId: string,
  options: { appSessionId?: string; client?: HostClient; now?: Date } = {}
): Promise<PausedConversation[]> {
  const resuming = resumingSet();
  const rows = listHostOwnedRuntimeSessions().filter(
    (row) =>
      row.projectId === projectId &&
      (!options.appSessionId || row.appSessionId === options.appSessionId) &&
      (row.hostState === "paused" || (row.hostState === "starting" && resuming.has(row.runtimeSessionId))) &&
      isAwaited(row)
  );
  if (!rows.length) {
    return [];
  }
  let view: HostView | undefined;
  if (rows.some((row) => row.hostState === "paused")) {
    try {
      view = await (options.client ?? getHostClient()).request<HostView>({ op: "status" }, { timeoutMs: 2000 });
    } catch {
      // Unreachable or another protocol version: nothing is going to resume right now.
    }
  }
  const now = options.now ?? new Date();
  return rows.map((row) => {
    const manual = view?.sessions.some((info) => info.runtimeSessionId === row.runtimeSessionId && info.pauseReason === "manual");
    const willResume = resuming.has(row.runtimeSessionId) || Boolean(view && !view.host.draining && !manual && !isOverdue(row, now));
    return { runtimeSessionId: row.runtimeSessionId, appSessionId: row.appSessionId, state: willResume ? "resuming" : "paused", pausedAt: row.pausedAt };
  });
}
