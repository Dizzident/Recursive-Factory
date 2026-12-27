import { existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makePassableTempDir } from "./temp";

interface FakeTerminal {
  pid: number;
  onData: (cb: (chunk: string) => void) => void;
  onExit: (cb: (event: { exitCode?: number; signal?: number }) => void) => void;
  write: (data: string) => void;
  resize: (cols: number, rows: number) => void;
  kill: (signal?: string) => void;
}

const fakeSpawn = vi.fn();

vi.mock("node-pty", () => ({
  spawn: fakeSpawn
}));

function buildFakeTerminal(pid = 999): {
  terminal: FakeTerminal;
  emitData: (chunk: string) => void;
  emitExit: (event: { exitCode?: number; signal?: number }) => void;
  writes: string[];
  resizes: Array<{ cols: number; rows: number }>;
  kills: string[];
} {
  const dataListeners = new Set<(chunk: string) => void>();
  const exitListeners = new Set<(event: { exitCode?: number; signal?: number }) => void>();
  const writes: string[] = [];
  const resizes: Array<{ cols: number; rows: number }> = [];
  const kills: string[] = [];
  return {
    terminal: {
      pid,
      onData: (cb) => {
        dataListeners.add(cb);
      },
      onExit: (cb) => {
        exitListeners.add(cb);
      },
      write: (data) => {
        writes.push(data);
      },
      resize: (cols, rows) => {
        resizes.push({ cols, rows });
      },
      kill: (signal = "SIGTERM") => {
        kills.push(signal);
        for (const listener of exitListeners) listener({ signal: 15 });
      }
    },
    emitData: (chunk) => {
      for (const listener of dataListeners) {
        listener(chunk);
      }
    },
    emitExit: (event) => {
      for (const listener of exitListeners) {
        listener(event);
      }
    },
    writes,
    resizes,
    kills
  };
}

describe("auth-terminal-store", () => {
  beforeEach(() => {
    vi.resetModules();
    fakeSpawn.mockReset();
    delete process.env.RF_AUTH_TERMINAL_IDLE_TTL_MS;
  });

  // Every terminal of these tests has ended by then, however it ended.
  afterEach(() => vi.waitFor(() => expect(readdirSync(tmpdir()).filter((name) => name.startsWith("rf-one-shot-"))).toEqual([]), { timeout: 15_000 }));

  it("reuses active sessions per user and project", async () => {
    const fake = buildFakeTerminal();
    fakeSpawn.mockReturnValue(fake.terminal);
    const store = await import("@/lib/claude/auth-terminal-store");

    const first = store.createOrReuseAuthTerminalSession({
      userId: "u-1",
      projectId: "p-1",
      uid: 1000,
      gid: 1000,
      cwd: "/tmp",
      env: process.env
    });
    const second = store.createOrReuseAuthTerminalSession({
      userId: "u-1",
      projectId: "p-1",
      uid: 1000,
      gid: 1000,
      cwd: "/tmp",
      env: process.env
    });

    expect(first.recovered).toBe(false);
    expect(second.recovered).toBe(true);
    expect(second.session.terminalSessionId).toBe(first.session.terminalSessionId);
    expect(fakeSpawn).toHaveBeenCalledTimes(1);
    fake.emitExit({ exitCode: 0 });
  });

  it("creates a new session when forceNew is requested", async () => {
    const fakeFirst = buildFakeTerminal(501);
    const fakeSecond = buildFakeTerminal(502);
    fakeSpawn.mockReturnValueOnce(fakeFirst.terminal).mockReturnValueOnce(fakeSecond.terminal);
    const store = await import("@/lib/claude/auth-terminal-store");

    const first = store.createOrReuseAuthTerminalSession({
      userId: "u-force",
      projectId: "p-force",
      uid: 1000,
      gid: 1000,
      cwd: "/tmp",
      env: process.env
    });
    const second = store.createOrReuseAuthTerminalSession({
      userId: "u-force",
      projectId: "p-force",
      uid: 1000,
      gid: 1000,
      cwd: "/tmp",
      env: process.env,
      forceNew: true
    });

    expect(first.session.terminalSessionId).not.toBe(second.session.terminalSessionId);
    expect(second.recovered).toBe(false);
    expect(fakeFirst.kills).toContain("SIGTERM");
    expect(fakeSpawn).toHaveBeenCalledTimes(2);
    fakeSecond.emitExit({ exitCode: 0 });
  });

  it("supports input/resize and explicit end with ownership checks", async () => {
    const fake = buildFakeTerminal(201);
    fakeSpawn.mockReturnValue(fake.terminal);
    const store = await import("@/lib/claude/auth-terminal-store");

    const created = store.createOrReuseAuthTerminalSession({
      userId: "u-2",
      projectId: "p-2",
      uid: 1000,
      gid: 1000,
      cwd: "/tmp",
      env: process.env
    });

    const denied = store.writeAuthTerminalInput({
      terminalSessionId: created.session.terminalSessionId,
      userId: "u-x",
      projectId: "p-2",
      data: "no"
    });
    const wrote = store.writeAuthTerminalInput({
      terminalSessionId: created.session.terminalSessionId,
      userId: "u-2",
      projectId: "p-2",
      data: "yes"
    });
    const resized = store.resizeAuthTerminal({
      terminalSessionId: created.session.terminalSessionId,
      userId: "u-2",
      projectId: "p-2",
      cols: 120,
      rows: 40
    });
    const ended = store.endAuthTerminalSession({
      terminalSessionId: created.session.terminalSessionId,
      userId: "u-2",
      projectId: "p-2"
    });

    expect(denied).toBe(false);
    expect(wrote).toBe(true);
    expect(resized).toBe(true);
    expect(ended).toBe(true);
    expect(fake.writes).toEqual(["yes"]);
    expect(fake.resizes).toEqual([{ cols: 120, rows: 40 }]);
    expect(fake.kills).toContain("SIGTERM");
  });

  it("records the token it saves, so that the app's own calls accept it and no other", async () => {
    vi.stubEnv("RF_USER_HOME_ROOT", makePassableTempDir("rf-auth-homes-"));
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", undefined);
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
    try {
      const fake = buildFakeTerminal();
      fakeSpawn.mockReturnValue(fake.terminal);
      const store = await import("@/lib/claude/auth-terminal-store");
      const { resolveOneShotLogin } = await import("@/lib/claude/one-shot-login");
      const { writeProjectClaudeOAuthToken } = await import("@/lib/claude/oauth-token-store");
      const { ensureProjectUnixIdentity } = await import("@/lib/project-user-runtime");
      const identity = ensureProjectUnixIdentity("p-saved");
      const token = `sk-ant-oat01-${"s".repeat(30)}`;
      store.createOrReuseAuthTerminalSession({ userId: "u-saved", projectId: "p-saved", uid: identity.uid, gid: identity.gid, cwd: "/", env: { HOME: identity.homeDir, CLAUDE_CODE_OAUTH_TOKEN: "stored-before" } as unknown as NodeJS.ProcessEnv });
      // Nothing of the project is where the command looks, and it is handed no login.
      const [, args, options] = fakeSpawn.mock.calls[0] as [string, string[], { cwd: string; env: NodeJS.ProcessEnv }];
      expect(args).toEqual(["setup-token"]);
      expect(options.env.HOME).toMatch(/\/rf-one-shot-[^/]+\/[0-9a-f]{32}$/);
      expect([options.cwd, options.env.CLAUDE_CONFIG_DIR]).toEqual([options.env.HOME, `${options.env.HOME}/.claude`]);
      expect(options.env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
      fake.emitData(`Your token: ${token}\r\n`);
      expect(resolveOneShotLogin("p-saved", identity)).toMatchObject({ auth: { mode: "cli_login" }, env: { CLAUDE_CODE_OAUTH_TOKEN: token } });
      writeProjectClaudeOAuthToken({ ...identity, token: `sk-ant-oat01-${"p".repeat(30)}` });
      expect(resolveOneShotLogin("p-saved", identity).auth.mode).toBe("unavailable");
      fake.emitExit({ exitCode: 0 });
      await vi.waitFor(() => expect(existsSync(options.cwd)).toBe(false));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps the project's home for another login command, and does not vouch for what that prints", async () => {
    vi.stubEnv("RF_USER_HOME_ROOT", makePassableTempDir("rf-auth-homes-"));
    vi.stubEnv("RF_CLAUDE_LOGIN_COMMAND", "auth login");
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", undefined);
    vi.stubEnv("ANTHROPIC_API_KEY", undefined);
    try {
      const fake = buildFakeTerminal();
      fakeSpawn.mockReturnValue(fake.terminal);
      const store = await import("@/lib/claude/auth-terminal-store");
      const { resolveOneShotLogin } = await import("@/lib/claude/one-shot-login");
      const { ensureProjectUnixIdentity } = await import("@/lib/project-user-runtime");
      const identity = ensureProjectUnixIdentity("p-other-command");
      store.createOrReuseAuthTerminalSession({ userId: "u-o", projectId: "p-other-command", uid: identity.uid, gid: identity.gid, cwd: "/", env: { HOME: identity.homeDir } as unknown as NodeJS.ProcessEnv });
      expect(fakeSpawn.mock.calls[0][2]).toMatchObject({ cwd: "/", env: { HOME: identity.homeDir } });
      fake.emitData(`sk-ant-oat01-${"o".repeat(30)}\r\n`);
      expect(resolveOneShotLogin("p-other-command", identity).auth.mode).toBe("unavailable");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("removes the private home when the command cannot be started", async () => {
    fakeSpawn.mockImplementation(() => {
      throw new Error("no terminal");
    });
    const store = await import("@/lib/claude/auth-terminal-store");
    expect(() => store.createOrReuseAuthTerminalSession({ userId: "u-n", projectId: "p-n", uid: process.getuid!(), gid: process.getgid!(), cwd: "/", env: {} as NodeJS.ProcessEnv })).toThrow("no terminal");
    expect(fakeSpawn).toHaveBeenCalledTimes(1);
    const { cwd } = fakeSpawn.mock.calls[0][2] as { cwd: string };
    expect(cwd).toContain("/rf-one-shot-");
    await vi.waitFor(() => expect(existsSync(cwd)).toBe(false));
  });

  it("expires idle sessions and cleans them up", async () => {
    process.env.RF_AUTH_TERMINAL_IDLE_TTL_MS = "1";
    const fake = buildFakeTerminal(301);
    fakeSpawn.mockReturnValue(fake.terminal);
    const store = await import("@/lib/claude/auth-terminal-store");

    const created = store.createOrReuseAuthTerminalSession({
      userId: "u-3",
      projectId: "p-3",
      uid: 1000,
      gid: 1000,
      cwd: "/tmp",
      env: process.env
    });

    await new Promise((resolve) => setTimeout(resolve, 5));
    const session = store.getAuthTerminalSession({
      terminalSessionId: created.session.terminalSessionId,
      userId: "u-3",
      projectId: "p-3"
    });

    expect(session).toBeUndefined();
    expect(fake.kills).toContain("SIGTERM");
  });
});
