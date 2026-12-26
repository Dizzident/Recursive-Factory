import {
  armPermissionRequest,
  armStoredPermissionRequests,
  dropPermissionRequests,
  wasPermissionDelivered
} from "@/lib/claude/permission-requests";
import {
  markRuntimeSessionStopped,
  persistPermissionRequest,
  persistRuntimeEvent,
  updateRuntimeClaudeSessionId
} from "@/lib/claude/runtime-session-service";
import type { ClaudeEvent } from "@/lib/claude/types";
import { modelRefusal, modelSettingsSentence, reportedAnother } from "@/lib/claude/models";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { getSessionById, patchSession, updateSessionClaudeRuntime } from "@/lib/mock-db";
import { MODEL_REFUSED, noteRoleModelRefused, noteRoleModelWorked, noteRoleSettingsRefused } from "@/lib/role-models";
import { transitionSession } from "@/lib/session-lifecycle";
import { noteAgentTurnEnded, noteAgentWorking } from "@/lib/autonomy/turns";

/** What the recorder needs from a conversation handle (the host link; tests use small fakes). */
export interface RecordableManager {
  on(event: string, listener: (...args: any[]) => void): unknown;
  getClaudeSessionId(): string | undefined;
  stop?(): Promise<void>;
}

const logger = getLogger("claude.runtime-recorder");

/** Keeps which model Claude Code says it uses, so a session that got another one than asked for shows it. */
function noteReportedModel(appSessionId: string, reported: unknown): void {
  const session = getSessionById(appSessionId);
  if (!session || typeof reported !== "string" || session.agentModel?.reported === reported) return;
  patchSession(appSessionId, { agentModel: { ...session.agentModel, reported } });
  if (reportedAnother(session.agentModel?.model, [reported])) {
    logger.warn("claude uses another model than the one asked for", { sessionId: appSessionId, model: session.agentModel?.model, reported });
  }
}

/** The turn's subtype when a settings file, and not the account, kept the model from being used. */
const MODEL_SETTINGS = "model_settings";

const recorded = new WeakSet<object>();

/**
 * Records what the app keeps about a conversation (activity, permission requests, conversation id, cost, turn state) on the
 * manager itself, so it keeps being recorded when no browser is attached and exactly once when several are. The stream
 * route only forwards frames; the background runner (autopilot) relies on this recorder alone.
 * Attach before `manager.start()` so the first events are not missed. Idempotent per manager.
 */
export function attachRuntimeRecorder(input: {
  manager: RecordableManager;
  runtimeSessionId: string;
  appSessionId: string;
  projectId: string;
}): void {
  if (recorded.has(input.manager)) {
    return;
  }
  recorded.add(input.manager);
  const { manager, runtimeSessionId, appSessionId } = input;

  manager.on("event", (event: ClaudeEvent) => {
    if (event.type === "heartbeat") {
      return;
    }
    persistRuntimeEvent(runtimeSessionId, event);

    switch (event.type) {
      case "permission_request":
        noteAgentWorking(appSessionId);
        // A replayed event of a request that was already answered is not stored or asked about again.
        if (wasPermissionDelivered(runtimeSessionId, event.toolUseId)) break;
        persistPermissionRequest(runtimeSessionId, { toolUseId: event.toolUseId, toolName: event.toolName, input: event.input });
        armPermissionRequest(runtimeSessionId, event.toolUseId);
        break;
      case "user_message":
      case "assistant_text":
      case "tool_use":
      case "tool_result":
        noteAgentWorking(appSessionId);
        break;
      case "init": {
        updateRuntimeClaudeSessionId(runtimeSessionId, event.claudeSessionId);
        updateSessionClaudeRuntime({
          sessionId: appSessionId,
          claudeSessionId: event.claudeSessionId,
          authMode: event.auth.mode,
          runtimeSessionId
        });
        noteReportedModel(appSessionId, event.raw?.model);
        break;
      }
      case "result": {
        dropPermissionRequests(runtimeSessionId);
        const failed = event.raw?.is_error === true || (event.subtype !== undefined && event.subtype !== "success");
        const agent = getSessionById(appSessionId)?.agentModel;
        const asked = agent?.model;
        const refusal = failed ? modelRefusal(event.result, asked) : undefined;
        if (refusal === "settings" && !noteRoleSettingsRefused(input.projectId, "builder", asked, appSessionId)) {
          // As far as is known only this session's settings stand in the way: it fails like any other, and the project's
          // work goes on.
          transitionSession(appSessionId, "failed", { errorSummary: modelSettingsSentence(asked) });
          noteAgentTurnEnded(appSessionId, { subtype: MODEL_SETTINGS, text: event.result });
          break;
        }
        if (refusal) {
          // The session is not finished and has not failed: it goes on once a person saves the setting. Its process
          // was started with the refused one, so it ends here (recovery starts a new one when the setting is saved).
          noteAgentTurnEnded(appSessionId, { subtype: MODEL_REFUSED, text: event.result });
          if (refusal === "refused") noteRoleModelRefused(input.projectId, "builder", asked);
          void Promise.resolve(manager.stop?.()).catch((error: unknown) => logger.warn("could not stop a session whose model was refused", { sessionId: appSessionId, error: serializeError(error) }));
          break;
        }
        if (!failed) noteRoleModelWorked(input.projectId, "builder", asked, agent?.startedAt);
        const claudeSessionId = event.claudeSessionId || manager.getClaudeSessionId();
        updateRuntimeClaudeSessionId(runtimeSessionId, claudeSessionId);
        updateSessionClaudeRuntime({ sessionId: appSessionId, claudeSessionId });
        // Keep successful sessions open for follow-up turns.
        if (event.subtype && event.subtype !== "success") {
          transitionSession(appSessionId, "failed", { errorSummary: event.result || "Claude reported a non-success result." });
        }
        noteAgentTurnEnded(appSessionId, { subtype: event.subtype ?? "success", text: event.result });
        break;
      }
      default:
        break;
    }
  });
  manager.on("exit", () => {
    dropPermissionRequests(runtimeSessionId);
    markRuntimeSessionStopped(runtimeSessionId);
  });
  manager.on("state", (hostState: string) => {
    // A pause for a host update ends the turn, so nothing waits for the answer any more.
    if (hostState === "paused" || hostState === "exited") dropPermissionRequests(runtimeSessionId);
  });
  // After a restart of this server: requests stored before it may still be waiting.
  armStoredPermissionRequests(runtimeSessionId);
  // The manager emits "error" next to an error event; without a listener Node would throw on it.
  manager.on("error", () => undefined);
}
