import { mkdirSync } from "node:fs";

import { resolveClaudeRuntimeAuth } from "@/lib/claude/auth-resolver";
import type { ResolveClaudeAuthResult } from "@/lib/claude/auth-resolver";
import { ClaudeSessionManager } from "@/lib/claude/claude-session";
import { attachRuntimeRecorder } from "@/lib/claude/runtime-recorder";
import {
  ensureRuntimeSession,
  findLiveRuntimeTabForAppSession,
  markRuntimeSessionStarted,
  persistStdinPayload,
  persistStdoutLine
} from "@/lib/claude/runtime-session-service";
import { initialExecutionPrompt } from "@/lib/claude/session-plan";
import { getLogger } from "@/lib/logging/logger";
import { getSessionById, getSystemSettings, updateSessionClaudeRuntime } from "@/lib/mock-db";
import { ensureProjectUnixIdentity, withProjectEnv } from "@/lib/project-user-runtime";
import { prepareSessionWorkspace } from "@/lib/session-workspace";
import { transitionSession } from "@/lib/session-lifecycle";
import { noteAgentWorking } from "@/lib/autonomy/turns";

const logger = getLogger("claude.background-runtime");

/** Each tool call is a turn: 50 stopped real features partway. Same limit as the browser-driven runtime. */
export const EXECUTION_MAX_TURNS = 300;
export const BACKGROUND_TAB_ID = "autopilot";

export type BackgroundStart =
  | { ok: true; runtimeSessionId: string; alreadyRunning: boolean }
  | { ok: false; reason: string; authUnavailable?: boolean };

export interface BackgroundRuntimeDeps {
  resolveAuth?: typeof resolveClaudeRuntimeAuth;
  spawn?: ConstructorParameters<typeof ClaudeSessionManager>[2];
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
  mkdirSync(workingDirectory, { recursive: true });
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
    createManager: ({ resumeSessionId }) =>
      new ClaudeSessionManager(
        {
          cwd: workingDirectory,
          uid: identity.uid,
          gid: identity.gid,
          env: withProjectEnv(session.projectId, auth.env),
          maxTurns: EXECUTION_MAX_TURNS,
          permissionMode: settings.sessionPermissionMode,
          resumeSessionId: resumeSessionId || session.claudeSessionId,
          onStdinWrite: (payload) => persistStdinPayload(runtimeSession.runtimeSessionId, payload as unknown as Record<string, unknown>),
          onStdoutLine: (line) => persistStdoutLine(runtimeSession.runtimeSessionId, line)
        },
        auth.info,
        deps.spawn
      )
  });
  attachRuntimeRecorder({
    manager: runtimeSession.manager,
    runtimeSessionId: runtimeSession.runtimeSessionId,
    appSessionId: session.id,
    projectId: session.projectId
  });
  updateSessionClaudeRuntime({ sessionId: session.id, runtimeSessionId: runtimeSession.runtimeSessionId, authMode: auth.info.mode });

  const message = input.message?.trim();
  if (runtimeSession.manager.isRunning()) {
    if (message) {
      runtimeSession.manager.sendMessage(message);
      noteAgentWorking(session.id);
      if (session.status !== "executing") {
        transitionSession(session.id, "executing");
      }
    }
    return { ok: true, runtimeSessionId: runtimeSession.runtimeSessionId, alreadyRunning: true };
  }

  markRuntimeSessionStarted(runtimeSession.runtimeSessionId);
  transitionSession(session.id, "executing");
  // Re-read: preparing the workspace recorded the worktree and branch the prompt names.
  const execution = initialExecutionPrompt(getSessionById(session.id) ?? session, runtimeSession.claudeSessionId);
  const firstMessage = [execution, message].filter(Boolean).join("\n\n");
  runtimeSession.manager.start(firstMessage);
  noteAgentWorking(session.id);
  logger.info("agent started in the background", { ...context, runtimeSessionId: runtimeSession.runtimeSessionId, resumed: !execution });
  return { ok: true, runtimeSessionId: runtimeSession.runtimeSessionId, alreadyRunning: false };
}
