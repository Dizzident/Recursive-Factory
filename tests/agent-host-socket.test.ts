import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { HostClient, HostUnreachable } from "@/lib/agent-host/client";
import { checkSocketPermissions } from "@/lib/agent-host/socket-security";
import { startTestHost, waitUntil } from "./agent-host-harness";

const uid = process.getuid?.() ?? 0;
const isRoot = uid === 0;

describe("agent host control socket permissions", () => {
  it("creates the socket folder as 0700 and the socket as 0600, owned by the expected owner", async () => {
    const host = await startTestHost();
    const dir = statSync(dirname(host.socketPath));
    const socket = lstatSync(host.socketPath);
    expect(dir.mode & 0o777).toBe(0o700);
    expect(socket.isSocket()).toBe(true);
    expect(socket.mode & 0o777).toBe(0o600);
    expect(socket.uid).toBe(uid);
    expect(dir.uid).toBe(uid);
    expect(checkSocketPermissions({ socketPath: host.socketPath, expectedUid: uid })).toEqual([]);
  });

  it("has no permission bits for group or others, so only the owner (root in production) can connect", async () => {
    const host = await startTestHost();
    expect(lstatSync(host.socketPath).mode & 0o077).toBe(0);
    expect(statSync(dirname(host.socketPath)).mode & 0o077).toBe(0);
  });

  it("reports a socket or folder that is open to others", async () => {
    const host = await startTestHost();
    chmodSync(host.socketPath, 0o660);
    expect(checkSocketPermissions({ socketPath: host.socketPath, expectedUid: uid }).join(" ")).toMatch(/mode 660, expected 600/);
    chmodSync(host.socketPath, 0o600);
    chmodSync(dirname(host.socketPath), 0o755);
    expect(checkSocketPermissions({ socketPath: host.socketPath, expectedUid: uid }).join(" ")).toMatch(/mode 755, expected 700/);
    chmodSync(dirname(host.socketPath), 0o700);
  });

  it("reports an owner other than the expected one (root in production)", async () => {
    const host = await startTestHost();
    const problems = checkSocketPermissions({ socketPath: host.socketPath, expectedUid: uid + 1 }).join(" ");
    expect(problems).toMatch(/owned by uid/);
  });

  it("refuses to start when the permissions cannot be right (the folder or socket is not owned by the expected owner)", async () => {
    if (isRoot) {
      return; // as root the host chowns both to the expected owner itself
    }
    await expect(startTestHost({ ownerUid: uid + 1 })).rejects.toThrow(/Refusing to start/);
  });

  it("removes a stale socket file left by a crashed host and listens again", async () => {
    const first = await startTestHost();
    await first.host.close();
    const second = await startTestHost({ dir: first.dir, socketPath: first.socketPath, statePath: first.statePath });
    await expect(second.client.hello()).resolves.toMatchObject({ protocol: 1 });
  });

  it.skipIf(!isRoot)("a project user (not root) cannot connect to the socket", async () => {
    const host = await startTestHost();
    // Folder 0700 root:root: the user cannot even traverse to the socket.
    const probe = spawnSync(
      process.execPath,
      ["-e", `require("net").connect(${JSON.stringify(host.socketPath)}).on("connect",()=>process.exit(0)).on("error",(e)=>{console.log(e.code);process.exit(1)})`],
      { uid: 20001, gid: 20001, encoding: "utf8" }
    );
    expect(probe.status).toBe(1);
    expect(probe.stdout.trim()).toMatch(/EACCES|EPERM/);
  });

  it("the client reports a socket it may not use as unreachable, with a plain reason", async () => {
    const client = new HostClient({ socketPath: join(mkdtempSync(join(tmpdir(), "rf-nosock-")), "missing.sock"), connectTimeoutMs: 500 });
    await expect(client.hello()).rejects.toBeInstanceOf(HostUnreachable);
    await expect(client.hello()).rejects.toThrow(/not running/);
  });
});

describe("the agent host entry point (scripts/agent-host.mjs) runs the app's TypeScript", () => {
  it("starts, answers hello with its version and protocol, keeps the socket private, and stops on SIGTERM", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rf-entry-"));
    const socketPath = join(dir, "run", "agent-host.sock");
    const root = resolve(__dirname, "..");
    const child = spawn(
      process.execPath,
      ["--experimental-transform-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", "./scripts/ts-register.mjs", "scripts/agent-host.mjs"],
      {
        cwd: root,
        env: {
          ...({} as Record<string, string>),
          PATH: process.env.PATH as string,
          RF_AGENT_HOST_ALLOW_NON_ROOT: "1",
          RF_AGENT_HOST_SOCKET: socketPath,
          RF_AGENT_HOST_STATE: join(dir, "state", "state.json"),
          RF_RUNTIME_DATA_ROOT: join(dir, "data"),
          RF_LOG_DIR: join(dir, "logs"),
          RF_LOG_ENABLE_CONSOLE: "0",
          RF_BUILD_ID: "entry-test"
        } as unknown as NodeJS.ProcessEnv,
        stdio: ["ignore", "pipe", "pipe"]
      }
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    try {
      await waitUntil(() => existsSync(socketPath), 15_000, `the host socket (stderr: ${stderr})`);
      const client = new HostClient({ socketPath, connectTimeoutMs: 2000 });
      const hello = await client.hello();
      expect(hello).toMatchObject({ protocol: 1, draining: false });
      expect(hello.hostVersion).toMatch(/\+entry-test$/);
      expect(lstatSync(socketPath).mode & 0o777).toBe(0o600);
      const exited = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
      child.kill("SIGTERM");
      expect(await exited).toBe(0);
    } finally {
      child.kill("SIGKILL");
    }
  }, 30_000);

  it("refuses to run as a non-root user unless explicitly allowed", async () => {
    if (isRoot) {
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), "rf-entry-"));
    const result = spawnSync(
      process.execPath,
      ["--experimental-transform-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", "./scripts/ts-register.mjs", "scripts/agent-host.mjs"],
      { cwd: resolve(__dirname, ".."), env: { PATH: process.env.PATH, RF_AGENT_HOST_SOCKET: join(dir, "x.sock"), RF_LOG_DIR: join(dir, "logs"), RF_LOG_ENABLE_CONSOLE: "0" } as unknown as NodeJS.ProcessEnv, encoding: "utf8", timeout: 20_000 }
    );
    expect(result.status).toBe(1);
    expect(existsSync(join(dir, "x.sock"))).toBe(false);
  }, 30_000);
});
