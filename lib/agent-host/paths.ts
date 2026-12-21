import { join } from "node:path";

import { resolveRuntimeDataRoot } from "@/lib/runtime-paths";

function isTestRuntime(): boolean {
  return process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
}

/** Folder of the control socket. Root-only (0700): project users cannot even look inside. */
export function resolveRunDir(): string {
  if (process.env.RF_RUN_DIR?.trim()) {
    return process.env.RF_RUN_DIR.trim();
  }
  if (isTestRuntime()) {
    return join("/tmp", "recursive-factory", "run");
  }
  return "/srv/recursive-factory/run";
}

export function resolveAgentHostSocketPath(): string {
  if (process.env.RF_AGENT_HOST_SOCKET?.trim()) {
    return process.env.RF_AGENT_HOST_SOCKET.trim();
  }
  return join(resolveRunDir(), "agent-host.sock");
}

/** The host's own state (conversations, pause set) lives on the data volume, which only root can read. */
export function resolveAgentHostStatePath(): string {
  if (process.env.RF_AGENT_HOST_STATE?.trim()) {
    return process.env.RF_AGENT_HOST_STATE.trim();
  }
  return join(resolveRuntimeDataRoot(), "agent-host", "state.json");
}
