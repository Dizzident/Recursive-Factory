import { dropPermissionRequests } from "@/lib/claude/permission-requests";
import { HostRequestError, HostUnreachable, ProtocolMismatch, getHostClient } from "@/lib/agent-host/client";
import type { HostClient } from "@/lib/agent-host/client";
import { ensureLinkForRow } from "@/lib/agent-host/links";
import { noteHostDraining, noteHostReachable, noteHostUnreachable } from "@/lib/agent-host/backoff";
import { clearResuming, findStalePausedAlerts, markResuming, raisePausedAlerts } from "@/lib/agent-host/paused";
import type { HostView } from "@/lib/agent-host/paused";
import { credentialEnvOnly } from "@/lib/agent-host/session-link";
import { isLiveState } from "@/lib/agent-host/protocol";
import { cleanUpTempFolders } from "@/lib/agent-host/temp-cleanup";
import type { HostInfo, HostSessionInfo } from "@/lib/agent-host/protocol";
import { resolveClaudeRuntimeAuth } from "@/lib/claude/auth-resolver";
import { getRuntimeSessionById, listHostOwnedRuntimeSessions, updateRuntimeSession } from "@/lib/claude/runtime-session-repo";
import { markRuntimeSessionStopped } from "@/lib/claude/runtime-session-service";
import { destroyRuntimeManager } from "@/lib/claude/session-store";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { closeSystemAlert, getSessionById, getProjectById } from "@/lib/mock-db";
import { ensureProjectUnixIdentity, withProjectEnv } from "@/lib/project-user-runtime";

const logger = getLogger("agent-host.reconcile");

export interface ReconcileResult {
  reachable: boolean;
  protocolMismatch?: boolean;
  error?: string;
  host?: HostInfo;
  followed: number;
  /** Conversations the app thought were running that the host does not know or reports as exited. */
  markedExited: string[];
  /** Conversations resumed after a host update. */
  resumed: string[];
  resumeFailed: Array<{ runtimeSessionId: string; reason: string }>;
}

export interface ReconcileDeps {
  client?: HostClient;
  /** Credentials for a resumed conversation (default: the project's Claude login, like a normal start). */
  resolveEnv?: (info: HostSessionInfo) => Promise<Record<string, string> | undefined>;
  /** Clock for the paused alert (tests). */
  now?: Date;
}

let inFlight: Promise<ReconcileResult> | undefined;

async function defaultResolveEnv(info: HostSessionInfo): Promise<Record<string, string> | undefined> {
  const identity = ensureProjectUnixIdentity(info.projectId);
  const auth = await resolveClaudeRuntimeAuth({ env: withProjectEnv(info.projectId), uid: identity.uid, gid: identity.gid, cwd: info.cwd });
  if (auth.mode === "unavailable") {
    throw new Error(auth.info.reason || "Claude authentication is unavailable.");
  }
  return credentialEnvOnly(auth.env);
}

/**
 * Brings the app's view in line with the agent host and finishes what a host update paused:
 *   1. follows every conversation the host still owns (the recorder keeps working without a browser);
 *   2. marks conversations the host no longer knows or reports exited (a host crash) so recovery can resume them;
 *   3. when the host is not draining, resumes the conversations it paused for a drain, each exactly once; one whose turn
 *      had ended by itself is stopped instead, since nothing was interrupted.
 * One run at a time per process; safe to call as often as wanted.
 */
export function reconcileHost(deps: ReconcileDeps = {}): Promise<ReconcileResult> {
  if (inFlight) {
    return inFlight;
  }
  inFlight = runReconcile(deps).finally(() => {
    inFlight = undefined;
  });
  return inFlight;
}

/** Raises and closes the "conversation paused" alerts. A failure here never stops reconcile. */
function checkPausedAlerts(view: HostView | undefined, resumed: string[], now?: Date): void {
  try {
    const gone = new Set(resumed);
    for (const itemId of findStalePausedAlerts(gone)) {
      closeSystemAlert(itemId);
    }
    raisePausedAlerts(view, gone, now);
  } catch (error) {
    logger.error("paused conversation check failed", { error: serializeError(error) });
  }
}

/**
 * Whether the turn a drain waited for ended by itself with success, so there is nothing to continue: the work is being
 * checked or waits for a person, and a "continue the plan" message would start it over. Only when every event of the
 * conversation has been recorded; otherwise the session may still show an earlier turn, and it is resumed.
 */
function finishedItsTurn(info: HostSessionInfo): boolean {
  const turn = getSessionById(info.appSessionId)?.agentTurn;
  const row = getRuntimeSessionById(info.runtimeSessionId);
  return turn?.state === "idle" && turn.subtype === "success" && row !== undefined && row.hostLastOffset >= info.nextOffset;
}

async function runReconcile(deps: ReconcileDeps): Promise<ReconcileResult> {
  const client = deps.client ?? getHostClient();
  const result: ReconcileResult = { reachable: false, followed: 0, markedExited: [], resumed: [], resumeFailed: [] };
  let status: Awaited<ReturnType<HostClient["status"]>>;
  try {
    status = await client.status();
  } catch (error) {
    if (error instanceof HostUnreachable || error instanceof ProtocolMismatch) {
      noteHostUnreachable();
      result.error = error.message;
      result.protocolMismatch = error instanceof ProtocolMismatch;
      checkPausedAlerts(undefined, [], deps.now);
      return result;
    }
    throw error;
  }
  noteHostReachable();
  result.reachable = true;
  result.host = status.host;
  noteHostDraining(status.host.draining);
  const byId = new Map(status.sessions.map((info) => [info.runtimeSessionId, info]));

  for (const row of listHostOwnedRuntimeSessions()) {
    const info = byId.get(row.runtimeSessionId);
    if (info?.state !== "starting") {
      clearResuming(row.runtimeSessionId);
    }
    if (!info || info.state === "exited") {
      updateRuntimeSession(row.runtimeSessionId, { hostState: "exited", pausedAt: null });
      markRuntimeSessionStopped(row.runtimeSessionId);
      dropPermissionRequests(row.runtimeSessionId);
      // The link of the lost conversation stops following it; a restart creates a fresh one.
      destroyRuntimeManager(row.runtimeSessionId);
      result.markedExited.push(row.runtimeSessionId);
      continue;
    }
    updateRuntimeSession(row.runtimeSessionId, { hostState: info.state, pausedAt: info.state === "paused" ? (info.pausedAt ?? null) : null });
    // The new link starts from the row just written, so it reports no change of state: drop here.
    if (info.state === "paused") dropPermissionRequests(row.runtimeSessionId);
    ensureLinkForRow(getRuntimeSessionById(row.runtimeSessionId) ?? row, client).follow();
    result.followed += 1;
  }

  if (status.host.draining) {
    checkPausedAlerts(status, [], deps.now);
    return result;
  }
  for (const info of status.sessions) {
    if (info.state !== "paused" || info.pauseReason !== "drain") {
      continue;
    }
    const session = getSessionById(info.appSessionId);
    if (!session || session.status !== "executing") {
      // The session was finished or removed while paused: nothing to continue.
      await client.request({ op: "stop", runtimeSessionId: info.runtimeSessionId }).catch(() => undefined);
      continue;
    }
    if (finishedItsTurn(info)) {
      // A later message starts it again with `--resume`.
      await client.request({ op: "stop", runtimeSessionId: info.runtimeSessionId }).catch(() => undefined);
      logger.info("conversation not resumed after a host update: its turn was finished", { runtimeSessionId: info.runtimeSessionId, sessionId: info.appSessionId, projectId: info.projectId });
      continue;
    }
    try {
      const env = await (deps.resolveEnv ?? defaultResolveEnv)(info);
      if (!getProjectById(info.projectId)) {
        continue;
      }
      await client.request({ op: "resume", runtimeSessionId: info.runtimeSessionId, env });
      result.resumed.push(info.runtimeSessionId);
      markResuming(info.runtimeSessionId);
      logger.info("conversation resumed after a host update", { runtimeSessionId: info.runtimeSessionId, sessionId: info.appSessionId, projectId: info.projectId });
    } catch (error) {
      if (error instanceof HostRequestError && error.hostCode === "already_running") {
        continue;
      }
      result.resumeFailed.push({ runtimeSessionId: info.runtimeSessionId, reason: error instanceof Error ? error.message : "resume failed" });
      logger.warn("could not resume a conversation", { runtimeSessionId: info.runtimeSessionId, error: serializeError(error) });
    }
  }
  checkPausedAlerts(status, result.resumed, deps.now);
  // Only reached with a reachable host that is not draining; never fails the pass.
  await cleanUpTempFolders(client, status);
  return result;
}

const globalLoop = globalThis as typeof globalThis & { __rfHostReconcileTimer?: NodeJS.Timeout };

/** Starts the periodic reconcile (every 15 s) and an early first pass. Idempotent. */
export function startHostReconcileLoop(intervalMs = 15_000): void {
  if (globalLoop.__rfHostReconcileTimer) {
    return;
  }
  const tick = () => {
    reconcileHost().catch((error) => logger.error("reconcile failed", { error: serializeError(error) }));
  };
  globalLoop.__rfHostReconcileTimer = setInterval(tick, intervalMs);
  globalLoop.__rfHostReconcileTimer.unref();
  const first = setTimeout(tick, 2000);
  first.unref();
}

export function stopHostReconcileLoopForTests(): void {
  if (globalLoop.__rfHostReconcileTimer) {
    clearInterval(globalLoop.__rfHostReconcileTimer);
    globalLoop.__rfHostReconcileTimer = undefined;
  }
}

export { isLiveState };
