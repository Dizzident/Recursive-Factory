/**
 * A conversation in manual permission mode waits for an answer before it runs a tool. With no browser attached nobody
 * sees the request, so the app raises a decision for the conversation's owner
 * (docs/decisions/0031-tool-permission-decisions.md).
 *
 * The decision only offers Deny: no person has accepted answering Allow without the tool input in view. It holds ids
 * and the tool's name, never the input. Allow stays in the conversation.
 */
import { requestDecision, withdrawDecision } from "@/lib/autonomy/decisions";
import { HostRequestError } from "@/lib/agent-host/client";
import {
  clearPermissionRequests,
  deletePermissionRequest,
  getRuntimeSessionById,
  listPermissionRequests,
  listRuntimeSessionsForAppSession
} from "@/lib/claude/runtime-session-repo";
import type { ClaudeRuntimeSessionRow } from "@/lib/claude/runtime-session-repo";
import { permissionState } from "@/lib/claude/permission-state";
import { SESSION_TTL_MS, ensureRuntimeSessionMaintenance } from "@/lib/claude/runtime-session-service";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { findDecisionByKey, getSessionById } from "@/lib/mock-db";
import { redactText } from "@/lib/playbooks/text";
import type { DecisionAction } from "@/lib/types";

const logger = getLogger("claude.permission-requests");

const MAX_REMEMBERED = 500;
const TOOL_NAME = /^[A-Za-z0-9_.:-]{1,80}$/;

export type ToolPermissionAction = Extract<DecisionAction, { type: "tool_permission" }>;

export function setPermissionGraceForTests(ms: number): void {
  permissionState().graceMs = ms;
}

const requestKey = (runtimeSessionId: string, toolUseId: string) => `${runtimeSessionId}:${toolUseId}`;

/** The first decision about a request has attempt 1; a new one is asked only after a failed delivery. */
export function permissionDecisionKey(runtimeSessionId: string, toolUseId: string, attempt = 1): string {
  return `tool_permission:${requestKey(runtimeSessionId, toolUseId)}${attempt > 1 ? `:${attempt}` : ""}`;
}

export function wasPermissionDelivered(runtimeSessionId: string, toolUseId: string): boolean {
  return permissionState().delivered.has(requestKey(runtimeSessionId, toolUseId));
}

function cancelTimer(key: string): void {
  clearTimeout(permissionState().timers.get(key));
  permissionState().timers.delete(key);
}

/** The conversation, while it can still be waiting for an answer. */
function waitingRow(runtimeSessionId: string): ClaudeRuntimeSessionRow | undefined {
  const row = getRuntimeSessionById(runtimeSessionId);
  if (!row || !row.hostOwned || row.status === "expired" || row.status === "ended") return undefined;
  if (row.hostState === "paused" || row.hostState === "exited") return undefined;
  // Older than the inactivity limit: the maintenance pass is about to stop it, or already should have.
  if (!(Date.now() - Date.parse(row.lastActivityAt) <= SESSION_TTL_MS)) return undefined;
  return getSessionById(row.appSessionId)?.status === "executing" ? row : undefined;
}

function storedRequest(runtimeSessionId: string, toolUseId: string) {
  return listPermissionRequests(runtimeSessionId).find((request) => request.toolUseId === toolUseId);
}

function raise(runtimeSessionId: string, toolUseId: string, attempt: number): boolean {
  const { inFlight } = permissionState();
  const row = waitingRow(runtimeSessionId);
  const request = row && storedRequest(runtimeSessionId, toolUseId);
  if (!row || !request || inFlight.has(requestKey(runtimeSessionId, toolUseId)) || wasPermissionDelivered(runtimeSessionId, toolUseId)) {
    return false;
  }
  const cleaned = redactText(request.toolName);
  const tool = TOOL_NAME.test(cleaned) ? `the tool ${cleaned}` : "a tool";
  const minutes = SESSION_TTL_MS / 60_000;
  requestDecision({
    projectId: row.projectId,
    dedupeKey: permissionDecisionKey(runtimeSessionId, toolUseId, attempt),
    title: `A conversation is waiting for permission to use ${tool}`,
    question: `Deny ${tool} in session ${row.appSessionId}?`,
    context: [
      `The agent is waiting for permission to use ${tool} and no browser has the conversation open.`,
      "What it wants to do with the tool is not shown here: open the conversation to read it, and to allow it. From here it can only be denied.",
      `Only the person who owns the conversation can answer. After about ${minutes} minutes without activity the conversation is stopped and this question is withdrawn.`,
      ...(attempt > 1 ? ["An earlier answer could not be delivered, so the app is asking again."] : [])
    ].join("\n\n"),
    options: [{ id: "deny", label: "Deny", description: "Refuse this tool call; the agent carries on without it." }],
    ruleId: "tool_permission",
    link: `/projects/${row.projectId}/sessions/${row.appSessionId}`,
    membersOnly: true,
    action: { type: "tool_permission", sessionId: row.appSessionId, runtimeSessionId, toolUseId, attempt }
  });
  return true;
}

function raiseSafely(runtimeSessionId: string, toolUseId: string, attempt: number): boolean {
  try {
    return raise(runtimeSessionId, toolUseId, attempt);
  } catch (error) {
    logger.error("could not ask about a tool permission", { runtimeSessionId, toolUseId, error: serializeError(error) });
    return false;
  }
}

/** Asks the owner after the grace period, unless a browser is attached then or the request was answered. */
export function armPermissionRequest(runtimeSessionId: string, toolUseId: string): void {
  const { timers, graceMs } = permissionState();
  const key = requestKey(runtimeSessionId, toolUseId);
  // The maintenance pass withdraws the question at expiry, so it must run also right after a restart.
  ensureRuntimeSessionMaintenance();
  if (timers.has(key) || wasPermissionDelivered(runtimeSessionId, toolUseId)) return;
  const timer = setTimeout(() => {
    permissionState().timers.delete(key);
    if (!permissionState().browsers.get(runtimeSessionId)) raiseSafely(runtimeSessionId, toolUseId, 1);
  }, graceMs);
  timer.unref();
  timers.set(key, timer);
}

export function armStoredPermissionRequests(runtimeSessionId: string): void {
  try {
    for (const request of listPermissionRequests(runtimeSessionId)) armPermissionRequest(runtimeSessionId, request.toolUseId);
  } catch (error) {
    logger.error("could not read the stored permission requests", { runtimeSessionId, error: serializeError(error) });
  }
}

/** Counts an open browser stream. The returned function ends it; calling it again does nothing. */
export function browserAttached(runtimeSessionId: string): () => void {
  const { browsers } = permissionState();
  browsers.set(runtimeSessionId, (browsers.get(runtimeSessionId) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const left = (browsers.get(runtimeSessionId) ?? 1) - 1;
    if (left > 0) {
      browsers.set(runtimeSessionId, left);
      return;
    }
    browsers.delete(runtimeSessionId);
    armStoredPermissionRequests(runtimeSessionId);
  };
}

function latestAttempt(projectId: string, runtimeSessionId: string, toolUseId: string) {
  let latest: { attempt: number; open: boolean } | undefined;
  for (let attempt = 1; ; attempt += 1) {
    const item = findDecisionByKey(projectId, permissionDecisionKey(runtimeSessionId, toolUseId, attempt));
    if (!item) return latest;
    latest = { attempt, open: item.status === "open" };
  }
}

function withdrawAttempts(projectId: string, runtimeSessionId: string, toolUseId: string): void {
  const latest = latestAttempt(projectId, runtimeSessionId, toolUseId);
  for (let attempt = 1; attempt <= (latest?.attempt ?? 0); attempt += 1) {
    withdrawDecision(projectId, permissionDecisionKey(runtimeSessionId, toolUseId, attempt));
  }
}

/** The conversation no longer waits (turn over, process gone, paused, expired): withdraw and forget its requests. */
export function dropPermissionRequests(runtimeSessionId: string): void {
  const row = getRuntimeSessionById(runtimeSessionId);
  const requests = listPermissionRequests(runtimeSessionId);
  for (const { toolUseId } of requests) {
    cancelTimer(requestKey(runtimeSessionId, toolUseId));
    if (row) withdrawAttempts(row.projectId, runtimeSessionId, toolUseId);
  }
  if (requests.length) clearPermissionRequests(runtimeSessionId);
}

export function dropPermissionRequestsForAppSession(appSessionId: string): void {
  for (const row of listRuntimeSessionsForAppSession(appSessionId)) dropPermissionRequests(row.runtimeSessionId);
}

const processGone = (error: unknown) => error instanceof HostRequestError && (error.hostCode === "not_running" || error.hostCode === "not_found");

/**
 * The one way an answer reaches the agent, for the browser and for decisions. The claim is taken before anything is
 * awaited, so of two answers sent at once only one is delivered. A failed send releases it.
 */
export async function deliverPermissionAnswer(
  row: ClaudeRuntimeSessionRow,
  toolUseId: string,
  granted: boolean,
  message?: string
): Promise<"delivered" | "taken"> {
  const { runtimeSessionId, projectId } = row;
  const { inFlight, delivered } = permissionState();
  const key = requestKey(runtimeSessionId, toolUseId);
  if (inFlight.has(key) || delivered.has(key)) return "taken";
  inFlight.add(key);
  try {
    // Loaded here: the link imports the recorder, which imports this module.
    const { ensureLinkForRow } = await import("@/lib/agent-host/links");
    await ensureLinkForRow(row).respondToPermission(toolUseId, granted, message);
  } catch (error) {
    inFlight.delete(key);
    logger.warn("a permission answer was not delivered", { projectId, runtimeSessionId, sessionId: row.appSessionId, toolUseId, error: serializeError(error) });
    if (processGone(error)) {
      dropPermissionRequests(runtimeSessionId);
    } else {
      // The request is still pending. If its question was already used up, ask again.
      const latest = latestAttempt(projectId, runtimeSessionId, toolUseId);
      if (!latest) {
        if (storedRequest(runtimeSessionId, toolUseId)) armPermissionRequest(runtimeSessionId, toolUseId);
      } else if (!latest.open) {
        raiseSafely(runtimeSessionId, toolUseId, latest.attempt + 1);
      }
    }
    throw error;
  }
  delivered.add(key);
  if (delivered.size > MAX_REMEMBERED) delivered.delete(delivered.values().next().value!);
  inFlight.delete(key);
  cancelTimer(key);
  deletePermissionRequest(runtimeSessionId, toolUseId);
  withdrawAttempts(projectId, runtimeSessionId, toolUseId);
  return "delivered";
}

/** What answering a tool_permission decision does. It can only deny. */
export async function denyFromDecision(action: ToolPermissionAction): Promise<string> {
  const { runtimeSessionId, toolUseId } = action;
  const gone = "The request is no longer waiting; nothing was sent.";
  if (wasPermissionDelivered(runtimeSessionId, toolUseId)) return "The request was already answered; nothing was sent.";
  const row = waitingRow(runtimeSessionId);
  if (!row || !storedRequest(runtimeSessionId, toolUseId)) return gone;
  try {
    const result = await deliverPermissionAnswer(row, toolUseId, false, "The owner of this conversation denied this tool call.");
    return result === "delivered" ? "Denied; the answer was sent to the agent." : "Another answer is being sent; this one was not.";
  } catch (error) {
    if (processGone(error)) return gone;
    return "The answer was not delivered: the agent host refused it or did not answer. A new question is open, and you can also answer in the conversation.";
  }
}
