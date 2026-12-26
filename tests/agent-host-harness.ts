import type { ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { HostClient, setHostClientForTests } from "@/lib/agent-host/client";
import { AgentHost } from "@/lib/agent-host/host";
import type { AgentHostOptions } from "@/lib/agent-host/host";
import { resolveRuntimeDataRoot } from "@/lib/runtime-paths";
import { makeTempDir } from "./temp";

export const MOCK_CLAUDE = resolve(__dirname, "fixtures", "mock-claude.mjs");

export interface TestHost {
  host: AgentHost;
  client: HostClient;
  dir: string;
  socketPath: string;
  statePath: string;
  /** Stops the host (closes the socket, keeps the state file) and starts a new one on the same state: a host restart. */
  restart: (overrides?: Partial<AgentHostOptions>) => Promise<TestHost>;
  close: () => Promise<void>;
}

const open = new Set<TestHost>();

export async function startTestHost(overrides: Partial<AgentHostOptions> & { dir?: string } = {}): Promise<TestHost> {
  // Short: an agent session's TMPDIR is long (/run/rft/<32 hex>), and a socket path has a small length limit.
  const dir = overrides.dir ?? makeTempDir("rf-ah-");
  const socketPath = overrides.socketPath ?? join(dir, "run", "agent-host.sock");
  const statePath = overrides.statePath ?? join(dir, "state", "state.json");
  mkdirSync(join(dir, "state"), { recursive: true });
  const uid = process.getuid?.() ?? 0;
  const gid = process.getgid?.() ?? 0;
  const options: AgentHostOptions = {
    socketPath,
    statePath,
    hostVersion: "test-1",
    ownerUid: uid,
    allowedCwdRoots: ["/"],
    snapshotRoot: join(resolveRuntimeDataRoot(), "runtime-sessions"),
    pauseTimeoutMs: 2000,
    interruptGraceMs: 1000,
    buildEnv: (_projectId, env) => ({ PATH: process.env.PATH, TMPDIR: tmpdir(), ...(env ?? {}) }) as NodeJS.ProcessEnv,
    resolveIdentity: () => ({ uid, gid }),
    ...overrides
  };
  const host = new AgentHost(options);
  await host.start();
  const client = new HostClient({ socketPath, connectTimeoutMs: 1000, requestTimeoutMs: 10_000 });
  const testHost: TestHost = {
    host,
    client,
    dir,
    socketPath,
    statePath,
    restart: async (next) => {
      await testHost.close();
      return startTestHost({ ...options, ...next, dir });
    },
    close: async () => {
      open.delete(testHost);
      await host.killAllProcessesForTests();
      await host.close();
    }
  };
  open.add(testHost);
  setHostClientForTests(client);
  return testHost;
}

/**
 * Stops every host a test left open and waits for its conversation processes to exit. Only handles and PIDs the test
 * itself holds are ever signalled: no pkill, killall, pgrep or any name or pattern match, because the sessions of one
 * project share a Unix user and a match would reach their processes too (docs/security/host-safety-list.md).
 */
export async function closeTestHosts(): Promise<void> {
  for (const testHost of Array.from(open)) {
    await testHost.close();
  }
  setHostClientForTests(undefined);
}

/** Kills a child the test spawned itself and waits for it to exit, so nothing still writes to its folder. */
export async function killAndWait(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const exited = new Promise<void>((done) => child.once("exit", () => done()));
  if (child.kill("SIGKILL")) {
    await exited;
  }
}

export async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 5000, what = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) {
      return;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 15));
  }
  throw new Error(`Timed out waiting for ${what}`);
}
