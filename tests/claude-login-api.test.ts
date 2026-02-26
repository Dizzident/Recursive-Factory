import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("@/lib/startup", () => ({
  ensureApplicationRuntimeStarted: vi.fn()
}));

vi.mock("@/lib/auth", () => ({
  getSessionUser: vi.fn()
}));

vi.mock("@/lib/mock-db", () => ({
  hasProjectAccess: vi.fn(),
  getProjectById: vi.fn(),
  getSystemSettings: vi.fn(() => ({
    sourceCodeRoot: "/tmp/rf-code"
  }))
}));

vi.mock("@/lib/project-user-runtime", () => ({
  ensureProjectUnixIdentity: vi.fn(() => ({ uid: 1001, gid: 1001, username: "rf-proj", homeDir: "/tmp/home" })),
  withProjectEnv: vi.fn(() => ({ ...process.env, HOME: "/tmp/home", USER: "rf-proj", LOGNAME: "rf-proj" }))
}));

vi.mock("@/lib/claude/auth-terminal-store", () => ({
  createOrReuseAuthTerminalSession: vi.fn(() => ({
    session: {
      terminalSessionId: "term-1",
      pid: 321,
      status: "active"
    },
    recovered: false
  })),
  writeAuthTerminalInput: vi.fn(() => true),
  getAuthTerminalDebugState: vi.fn(() => undefined),
  getMostRecentAuthTerminalSessionId: vi.fn(() => "term-1")
}));

vi.mock("@/lib/claude/auth-resolver", () => ({
  probeClaudeCliLoginDetailed: vi.fn(),
  runClaudeCliCommandDetailed: vi.fn()
}));

import { getSessionUser } from "@/lib/auth";
import { hasProjectAccess, getProjectById } from "@/lib/mock-db";
import { writeAuthTerminalInput } from "@/lib/claude/auth-terminal-store";
import { probeClaudeCliLoginDetailed, runClaudeCliCommandDetailed } from "@/lib/claude/auth-resolver";
import { POST as startSession } from "@/app/api/projects/[projectId]/claude-login/session/route";
import { POST as sendInput } from "@/app/api/projects/[projectId]/claude-login/input/route";
import { POST as verifyLogin } from "@/app/api/projects/[projectId]/claude-login/verify/route";

const ADMIN_USER = {
  id: "u-admin",
  username: "admin",
  email: "admin@recursive.factory",
  passwordHash: "",
  role: "admin",
  active: true,
  createdAt: "",
  updatedAt: ""
} as const;

describe("Claude login API access", () => {
  beforeEach(() => {
    vi.mocked(getProjectById).mockReturnValue({ id: "p-1" } as never);
    vi.mocked(hasProjectAccess).mockReturnValue(true);
    vi.mocked(getSessionUser).mockResolvedValue(ADMIN_USER as never);
    vi.mocked(writeAuthTerminalInput).mockReturnValue(true);
    vi.mocked(probeClaudeCliLoginDetailed).mockResolvedValue({
      authenticated: true,
      reason: "json_loggedIn_true",
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "",
      stderr: ""
    });
    vi.mocked(runClaudeCliCommandDetailed).mockResolvedValue({
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: "claude 1.0.0",
      stderr: ""
    });
  });

  it("returns 401 when unauthenticated", async () => {
    vi.mocked(getSessionUser).mockResolvedValueOnce(null);
    const response = await startSession(new Request("http://localhost"), {
      params: Promise.resolve({ projectId: "p-1" })
    });
    expect(response.status).toBe(401);
  });

  it("returns 403 when user is not a project member", async () => {
    vi.mocked(hasProjectAccess).mockReturnValueOnce(false);
    const response = await startSession(new Request("http://localhost"), {
      params: Promise.resolve({ projectId: "p-1" })
    });
    expect(response.status).toBe(403);
  });

  it("returns 403 for standard role even with project access", async () => {
    vi.mocked(getSessionUser).mockResolvedValueOnce({
      ...ADMIN_USER,
      role: "standard"
    } as never);
    const response = await startSession(new Request("http://localhost"), {
      params: Promise.resolve({ projectId: "p-1" })
    });
    expect(response.status).toBe(403);
  });

  it("returns 404 when terminal input ownership/session lookup fails", async () => {
    vi.mocked(writeAuthTerminalInput).mockReturnValueOnce(false);
    const response = await sendInput(
      new Request("http://localhost", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ terminalSessionId: "term-missing", data: "hello" })
      }),
      {
        params: Promise.resolve({ projectId: "p-1" })
      }
    );
    expect(response.status).toBe(404);
  });

  it("verify endpoint returns 409 until project user is authenticated", async () => {
    vi.mocked(probeClaudeCliLoginDetailed).mockResolvedValueOnce({
      authenticated: false,
      reason: "json_loggedIn_false",
      exitCode: 1,
      signal: null,
      timedOut: false,
      stdout: '{"loggedIn":false}',
      stderr: ""
    });
    const response = await verifyLogin(new Request("http://localhost", { method: "POST" }), {
      params: Promise.resolve({ projectId: "p-1" })
    });
    expect(response.status).toBe(409);
  });

  it("verify endpoint returns 200 once project user auth is active", async () => {
    vi.mocked(probeClaudeCliLoginDetailed).mockResolvedValueOnce({
      authenticated: true,
      reason: "json_loggedIn_true",
      exitCode: 0,
      signal: null,
      timedOut: false,
      stdout: '{"loggedIn":true}',
      stderr: ""
    });
    const response = await verifyLogin(new Request("http://localhost", { method: "POST" }), {
      params: Promise.resolve({ projectId: "p-1" })
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      authenticated: true,
      debug: {
        probe: {
          reason: "json_loggedIn_true",
          exitCode: 0
        }
      }
    });
  });
});
