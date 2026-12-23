/**
 * The one status the workspace frame shows (header chip and footer). Server only.
 *
 * It says whether the agent host answers, not that the whole application is healthy. Only the label leaves this
 * module: the health check's socket path, error text, versions and session counts stay here.
 */
import { getAgentHostHealth } from "@/lib/agent-host/update";
import { getLogger, serializeError } from "@/lib/logging/logger";

export type FrameStatus = "online" | "degraded" | "unknown";

/** How long one answer is reused, so that page renders do not each ask the host. */
export const FRAME_STATUS_TTL_MS = 5_000;
/** How long a page render waits for the host before it shows "unknown". */
export const FRAME_STATUS_TIMEOUT_MS = 1_000;

interface FrameStatusState {
  label?: FrameStatus;
  expiresAt: number;
  /** The check in flight, until the host answers or the client gives up. There is never a second one. */
  probe?: Promise<FrameStatus>;
  /** What renders await while the check is still within the time limit. */
  waiting?: Promise<FrameStatus>;
}

const shared = globalThis as typeof globalThis & { __rfFrameStatus?: FrameStatusState };
const logger = getLogger("frame-status");

async function checkHost(): Promise<FrameStatus> {
  try {
    const health = await getAgentHostHealth();
    return health.state === "ok" ? "online" : "degraded";
  } catch (error) {
    logger.warn("the frame status check failed", { operation: "frameStatus.check", error: serializeError(error) });
    return "unknown";
  }
}

function remember(state: FrameStatusState, label: FrameStatus): FrameStatus {
  state.label = label;
  state.expiresAt = Date.now() + FRAME_STATUS_TTL_MS;
  return label;
}

export async function getFrameStatus(): Promise<FrameStatus> {
  const state = (shared.__rfFrameStatus ??= { expiresAt: 0 });
  if (state.label && Date.now() < state.expiresAt) {
    return state.label;
  }
  if (state.waiting) {
    return state.waiting;
  }
  // A check that already ran over the time limit is not waited for again.
  if (state.probe) {
    return "unknown";
  }

  const probe = checkHost().then((label) => {
    state.probe = undefined;
    return remember(state, label);
  });
  state.probe = probe;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<FrameStatus>((resolve) => {
    timer = setTimeout(() => resolve(remember(state, "unknown")), FRAME_STATUS_TIMEOUT_MS);
  });
  state.waiting = Promise.race([probe, timedOut]).finally(() => {
    clearTimeout(timer);
    state.waiting = undefined;
  });
  return state.waiting;
}

export function resetFrameStatusForTests(): void {
  shared.__rfFrameStatus = undefined;
}
