import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterAll, beforeAll } from "vitest";

import { HostClient, setHostClientForTests } from "@/lib/agent-host/client";
import { AgentHost } from "@/lib/agent-host/host";
import type { AgentHostOptions } from "@/lib/agent-host/host";
import { resolveRuntimeDataRoot } from "@/lib/runtime-paths";

export const MOCK_CLAUDE = resolve(__dirname, "fixtures", "mock-claude.mjs");

/**
 * Call at the top of a test file: everything it (and its hosts) creates under os.tmpdir() goes into one folder that is
 * removed when the file is done.
 */
export function isolateTempDir(): void {
  let own = "";
  let previous: string | undefined;
  beforeAll(() => {
    previous = process.env.TMPDIR;
    own = mkdtempSync(join(tmpdir(), "rf-own-"));
    process.env.TMPDIR = own;
  });
  afterAll(() => {
    if (previous === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = previous;
    }
    rmSync(own, { recursive: true, force: true });
  });
}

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
  const dir = overrides.dir ?? mkdtempSync(join(tmpdir(), "rf-agent-host-"));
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
    buildEnv: (_projectId, env) => ({ PATH: process.env.PATH, ...(env ?? {}) }) as NodeJS.ProcessEnv,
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

export async function closeTestHosts(): Promise<void> {
  for (const testHost of Array.from(open)) {
    await testHost.close();
  }
  setHostClientForTests(undefined);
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
