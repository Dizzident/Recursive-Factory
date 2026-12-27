import { HostUnreachable, ProtocolMismatch, getHostClient } from "@/lib/agent-host/client";
import type { HostClient } from "@/lib/agent-host/client";
import { PROTOCOL_VERSION } from "@/lib/agent-host/protocol";
import type { HostInfo } from "@/lib/agent-host/protocol";
import { hostBackoffSnapshot, noteHostDraining } from "@/lib/agent-host/backoff";
import { reconcileHost } from "@/lib/agent-host/reconcile";
import type { ReconcileDeps, ReconcileResult } from "@/lib/agent-host/reconcile";
import { getLogger } from "@/lib/logging/logger";

const logger = getLogger("agent-host.update");

export interface DrainSummary {
  paused: string[];
  failed: Array<{ runtimeSessionId: string; message: string }>;
  info: HostInfo;
}

/**
 * Step 1 of a host update: the host stops accepting new work and pauses every conversation with a turn running, at the
 * end of that turn (one that does not end in `timeoutMs` is interrupted); idle ones are left alone. Afterwards the host
 * can be replaced; the pause set is on the data volume.
 */
export async function drainAgentHost(options: { client?: HostClient; timeoutMs?: number } = {}): Promise<DrainSummary> {
  const client = options.client ?? getHostClient();
  const waitMs = options.timeoutMs ?? 10 * 60_000;
  logger.info("draining the agent host", { timeoutMs: waitMs });
  noteHostDraining(true);
  // The host waits up to `waitMs` per turn, then up to its grace period; the request itself must outlast that.
  const summary = await client.request<DrainSummary>({ op: "drain", timeoutMs: waitMs }, { timeoutMs: waitMs + 2 * 60_000 });
  logger.info("agent host drained", { paused: summary.paused.length, failed: summary.failed.length });
  return summary;
}

/**
 * Step 3 of a host update (after the host runs the new version): resumes the conversations paused by the drain, with
 * `claude --resume` and a short continuation message. Also cancels a drain on a host that was not replaced.
 */
export async function resumeAfterUpdate(options: { client?: HostClient; deps?: ReconcileDeps } = {}): Promise<ReconcileResult> {
  const client = options.client ?? getHostClient();
  const hello = await client.hello();
  if (hello.draining) {
    await client.request({ op: "undrain" });
  }
  return reconcileHost({ ...options.deps, client });
}

export interface AgentHostHealth {
  state: "ok" | "unreachable" | "protocol_mismatch" | "draining";
  reachable: boolean;
  socketPath: string;
  appProtocol: number;
  hostProtocol?: number;
  hostVersion?: string;
  bootId?: string;
  startedAt?: string;
  uptimeSec?: number;
  draining?: boolean;
  running: number;
  paused: number;
  idle: number;
  exited: number;
  warnings: string[];
  error?: string;
  retryFailures: number;
}

/** What the admin page, the deployment collector and the deploy scripts report about the host. Never throws. */
export async function getAgentHostHealth(options: { client?: HostClient } = {}): Promise<AgentHostHealth> {
  const client = options.client ?? getHostClient();
  const base = { socketPath: client.socketPath, appProtocol: PROTOCOL_VERSION, running: 0, paused: 0, idle: 0, exited: 0, retryFailures: hostBackoffSnapshot().failures };
  try {
    const host = await client.hello();
    const warnings: string[] = [];
    if (host.protocol !== PROTOCOL_VERSION) {
      warnings.push(`The host speaks protocol ${host.protocol}, the app ${PROTOCOL_VERSION}.`);
    }
    if (host.draining) {
      warnings.push("The host is draining: it accepts no new work until it is updated or the drain is cancelled.");
    }
    if (host.sessions.paused > 0) {
      warnings.push(`${host.sessions.paused} conversation(s) are paused and wait to be resumed.`);
    }
    return {
      ...base,
      state: host.draining ? "draining" : "ok",
      reachable: true,
      hostProtocol: host.protocol,
      hostVersion: host.hostVersion,
      bootId: host.bootId,
      startedAt: host.startedAt,
      uptimeSec: host.uptimeSec,
      draining: host.draining,
      running: host.sessions.starting + host.sessions.running,
      idle: host.sessions.idle,
      paused: host.sessions.paused,
      exited: host.sessions.exited,
      warnings
    };
  } catch (error) {
    if (error instanceof ProtocolMismatch) {
      return { ...base, state: "protocol_mismatch", reachable: true, hostProtocol: error.hostProtocol, warnings: [error.message], error: error.message };
    }
    const message = error instanceof HostUnreachable ? error.message : error instanceof Error ? error.message : "unknown error";
    return { ...base, state: "unreachable", reachable: false, warnings: [], error: message };
  }
}
