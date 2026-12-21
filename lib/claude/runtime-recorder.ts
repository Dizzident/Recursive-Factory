import {
  clearAllPermissionRequestsForRuntime,
  markRuntimeSessionStopped,
  persistPermissionRequest,
  persistRuntimeEvent,
  updateRuntimeClaudeSessionId
} from "@/lib/claude/runtime-session-service";
import type { ClaudeEvent } from "@/lib/claude/types";
import { updateSessionClaudeRuntime } from "@/lib/mock-db";
import { transitionSession } from "@/lib/session-lifecycle";
import { noteAgentTurnEnded, noteAgentWorking } from "@/lib/autonomy/turns";

/** What the recorder needs from a conversation handle (the host link; tests use small fakes). */
export interface RecordableManager {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, listener: (...args: any[]) => void): unknown;
  getClaudeSessionId(): string | undefined;
}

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
        persistPermissionRequest(runtimeSessionId, { toolUseId: event.toolUseId, toolName: event.toolName, input: event.input });
        noteAgentWorking(appSessionId);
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
        break;
      }
      case "result": {
        clearAllPermissionRequestsForRuntime(runtimeSessionId);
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
    markRuntimeSessionStopped(runtimeSessionId);
  });
  // The manager emits "error" next to an error event; without a listener Node would throw on it.
  manager.on("error", () => undefined);
}
