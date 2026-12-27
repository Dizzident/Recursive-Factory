import { resolveClaudeRuntimeAuth } from "@/lib/claude/auth-resolver";
import type { ResolveClaudeAuthResult } from "@/lib/claude/auth-resolver";
import { HostOutdated, HostUnreachable, ProtocolMismatch, HostRequestError } from "@/lib/agent-host/client";
import type { HostClient } from "@/lib/agent-host/client";
import { HostSessionLink, credentialEnvOnly } from "@/lib/agent-host/session-link";
import { noteHostReachable, noteHostUnreachable } from "@/lib/agent-host/backoff";
import { resolveDisallowedTools } from "@/lib/claude/claude-session";
import { attachRuntimeRecorder } from "@/lib/claude/runtime-recorder";
import {
  ensureRuntimeSession,
  findLiveRuntimeTabForAppSession,
  markRuntimeSessionStarted
} from "@/lib/claude/runtime-session-service";
import { initialExecutionPrompt } from "@/lib/claude/session-plan";
import { queueOwnerBootstrapTasks } from "@/lib/playbooks/owner-guidance";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { getSessionById, getSystemSettings, updateSessionClaudeRuntime } from "@/lib/mock-db";
import { detectPlanDrift } from "@/lib/plan-drift";
import { describeRelatedWork, gatherRelatedWork } from "@/lib/related-work";
import { makeProjectDirectory } from "@/lib/project-files";
import { ensureProjectUnixIdentity, withProjectEnv } from "@/lib/project-user-runtime";
import { prepareSessionWorkspace } from "@/lib/session-workspace";
import { ModelRefusedError } from "@/lib/role-models";
import { transitionSession } from "@/lib/session-lifecycle";
import { noteAgentWorking } from "@/lib/autonomy/turns";

const logger = getLogger("claude.background-runtime");

/** Each tool call is a turn: 50 stopped real features partway. Same limit as the browser-driven runtime. */
export const EXECUTION_MAX_TURNS = 300;
export const BACKGROUND_TAB_ID = "autopilot";

export type BackgroundStart =
  | { ok: true; runtimeSessionId: string; alreadyRunning: boolean }
  | { ok: false; reason: string; authUnavailable?: boolean; hostUnreachable?: boolean; /** The host answers but has to be updated first; nothing was attempted. */ hostOutdated?: boolean; modelRefused?: boolean };

export interface BackgroundRuntimeDeps {
  resolveAuth?: typeof resolveClaudeRuntimeAuth;
  /** The agent host client (tests point it at a host in the same process). */
  client?: HostClient;
  claudeBinary?: string;
  /** Extra deny rules. They add to the default ones and cannot remove them. */
  disallowedTools?: string[];
  workspace?: Parameters<typeof prepareSessionWorkspace>[1];
}

/**
 * Starts (or reuses) the Claude process of an app session without a browser, the way the stream route does when a
 * session page is opened: same project user, same checkout, same recorder. `message` is sent as the first message of a
 * resumed conversation; a session that never had a conversation gets its execution prompt instead (never re-sent into
 * an existing conversation: that made the agent redo finished work).
 */
export async function startAgentInBackground(
  input: { sessionId: string; message?: string; requestId?: string },
  deps: BackgroundRuntimeDeps = {}
): Promise<BackgroundStart> {
  const session = getSessionById(input.sessionId);
  if (!session) {
    return { ok: false, reason: "The session no longer exists." };
  }
  if (session.closedReason) {
    return { ok: false, reason: "The app closed this plan before it started, so no agent is started for it." };
  }
  // A person chose "Keep it out" for this work (decision 0066, rule 4): the turn at work ends by itself, and no new one is
  // started until a person accepts the work again.
  if (session.integrationState?.personNo?.keepOut) {
    logger.info("background start refused: a person kept this work out", { sessionId: session.id, projectId: session.projectId, requestId: input.requestId });
    return { ok: false, reason: "A person kept this work out, so no agent is started for it until a person accepts it again." };
  }
  const context = { sessionId: session.id, projectId: session.projectId, userId: session.userId, requestId: input.requestId };

  const liveTab = findLiveRuntimeTabForAppSession(session.id, session.userId);
  const settings = getSystemSettings();
  // Each session works in its own git worktree (created on the first start, reused on every resume).
  const workspace = await prepareSessionWorkspace(session.id, deps.workspace);
  if (!workspace.ok) {
    logger.warn("background start refused: no workspace", { ...context, reason: workspace.reason });
    return { ok: false, reason: workspace.reason };
  }
  const workingDirectory = workspace.cwd;
  const identity = ensureProjectUnixIdentity(session.projectId);
  makeProjectDirectory(identity, workingDirectory);
  const resolveAuth = deps.resolveAuth ?? resolveClaudeRuntimeAuth;
  const auth: ResolveClaudeAuthResult = await resolveAuth({
    env: withProjectEnv(session.projectId),
    uid: identity.uid,
    gid: identity.gid,
    cwd: workingDirectory
  });
  if (auth.mode === "unavailable") {
    logger.warn("background start refused: auth unavailable", { ...context, reason: auth.info.reason });
    return { ok: false, reason: auth.info.reason || "Claude authentication is unavailable.", authUnavailable: true };
  }

  const runtimeSession = ensureRuntimeSession({
    userId: session.userId,
    projectId: session.projectId,
    appSessionId: session.id,
    tabId: liveTab ?? BACKGROUND_TAB_ID,
    storagePath: settings.runtimeDataRoot,
    cwd: workingDirectory,
    auth: auth.info,
    createManager: ({ runtimeSessionId, snapshotDir }) =>
      new HostSessionLink({ runtimeSessionId, appSessionId: session.id, projectId: session.projectId, snapshotDir, client: deps.client })
  });
  attachRuntimeRecorder({
    manager: runtimeSession.manager,
    runtimeSessionId: runtimeSession.runtimeSessionId,
    appSessionId: session.id,
    projectId: session.projectId
  });
  updateSessionClaudeRuntime({ sessionId: session.id, runtimeSessionId: runtimeSession.runtimeSessionId, authMode: auth.info.mode });

  const message = input.message?.trim();
  // Re-read: preparing the workspace recorded the worktree and branch the prompt names.
  // One list for the prompt that names the denied commands and for the CLI that denies them.
  const disallowedTools = resolveDisallowedTools(deps.disallowedTools);
  const startingSession = getSessionById(session.id) ?? session;
  const drift = detectPlanDrift(startingSession, runtimeSession.claudeSessionId);
  const execution = initialExecutionPrompt(startingSession, runtimeSession.claudeSessionId, disallowedTools, drift);
  // A message into an existing conversation (owner, checks or integration send-back, a restart, a user's answer) gets a
  // fresh list of related work. A first execution prompt already has one.
  const followUp = message
    ? [message, ...describeRelatedWork(gatherRelatedWork({ projectId: session.projectId, excludeSessionId: session.id, baseBranch: startingSession.baseBranch }), "build")].join("\n")
    : undefined;
  const firstMessage = execution ? [execution, message].filter(Boolean).join("\n\n") : followUp;
  let mode: Awaited<ReturnType<typeof runtimeSession.manager.attachOrStart>>;
  try {
    mode = await runtimeSession.manager.attachOrStart({
      appSessionId: session.id,
      projectId: session.projectId,
      cwd: workingDirectory,
      snapshotDir: runtimeSession.snapshotDir,
      env: credentialEnvOnly(auth.env),
      options: {
        maxTurns: EXECUTION_MAX_TURNS,
        permissionMode: settings.sessionPermissionMode,
        disallowedTools,
        resumeSessionId: runtimeSession.claudeSessionId || session.claudeSessionId,
        claudeBinary: deps.claudeBinary
      },
      message: firstMessage || undefined,
      messageKind: execution ? "execution" : "continuation",
      followUp
    });
    noteHostReachable();
  } catch (error) {
    if (error instanceof HostUnreachable || error instanceof ProtocolMismatch) {
      noteHostUnreachable();
      logger.warn("background start refused: agent host unavailable", { ...context, reason: error.message });
      return { ok: false, reason: error.message, hostUnreachable: true };
    }
    if (error instanceof HostOutdated) {
      logger.warn("background start refused: agent host too old", { ...context, reason: error.message });
      return { ok: false, reason: error.message, hostOutdated: true };
    }
    if (error instanceof ModelRefusedError) {
      logger.warn("background start refused: the builder's model was refused before", { ...context });
      return { ok: false, reason: error.message, modelRefused: true };
    }
    const reason = error instanceof HostRequestError ? error.message : "The agent host could not start the conversation.";
    logger.error("background start failed", { ...context, reason, error: serializeError(error) });
    return { ok: false, reason };
  }

  if (mode === "paused") {
    // Paused for a host update: the update orchestrator resumes it; nothing to start here. The host takes no message for
    // it, so one that was to be delivered is refused, not lost.
    if (message) {
      logger.warn("message not delivered: the conversation is paused for a host update", { ...context });
      return { ok: false, reason: "The conversation is paused while the agent host is updated. Send this again when the update is done." };
    }
    return { ok: true, runtimeSessionId: runtimeSession.runtimeSessionId, alreadyRunning: true };
  }
  if (mode === "attached") {
    if (message || session.status !== "executing") {
      noteAgentWorking(session.id);
      if (session.status !== "executing") {
        transitionSession(session.id, "executing");
      }
    }
    return { ok: true, runtimeSessionId: runtimeSession.runtimeSessionId, alreadyRunning: true };
  }

  markRuntimeSessionStarted(runtimeSession.runtimeSessionId);
  transitionSession(session.id, "executing");
  noteAgentWorking(session.id);
  if (execution) queueOwnerBootstrapTasks(session.projectId, startingSession.worktreePath);
  logger.info("agent started in the background", { ...context, runtimeSessionId: runtimeSession.runtimeSessionId, resumed: !execution });
  return { ok: true, runtimeSessionId: runtimeSession.runtimeSessionId, alreadyRunning: false };
}
