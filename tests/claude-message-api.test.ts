import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  getSessionUser: vi.fn()
}));

vi.mock("@/lib/claude/runtime-session-repo", () => ({
  getRuntimeSessionById: vi.fn()
}));

vi.mock("@/lib/claude/runtime-session-service", () => ({
  getRuntimeSessionForMessage: vi.fn(),
  touchRuntimeSessionActivity: vi.fn(),
  clearPermissionRequestForRuntime: vi.fn()
}));

vi.mock("@/lib/mock-db", () => ({
  hasProjectAccess: vi.fn(),
  transitionSessionStatus: vi.fn()
}));

import { POST } from "@/app/api/claude/message/route";
import { getSessionUser } from "@/lib/auth";
import { getRuntimeSessionForMessage, clearPermissionRequestForRuntime } from "@/lib/claude/runtime-session-service";
import { hasProjectAccess } from "@/lib/mock-db";

describe("POST /api/claude/message", () => {
  it("returns 401 for unauthenticated callers", async () => {
    vi.mocked(getSessionUser).mockResolvedValueOnce(null);

    const response = await POST(
      new Request("http://localhost/api/claude/message", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runtimeSessionId: "x", action: "message", text: "hello" })
      })
    );

    expect(response.status).toBe(401);
  });

  it("enforces runtime-session ownership", async () => {
    vi.mocked(getSessionUser).mockResolvedValueOnce({
      id: "u-admin",
      username: "admin",
      email: "admin@recursive.factory",
      passwordHash: "",
      role: "admin",
      active: true,
      createdAt: "",
      updatedAt: ""
    });

    vi.mocked(getRuntimeSessionForMessage).mockReturnValueOnce({
      runtimeSessionId: "runtime-1",
      userId: "u-other",
      projectId: "p-recursive-core",
      appSessionId: "s-1",
      manager: {
        isRunning: vi.fn(() => true),
        sendMessage: vi.fn(),
        respondToPermission: vi.fn()
      }
    } as never);

    vi.mocked(hasProjectAccess).mockReturnValueOnce(true);

    const response = await POST(
      new Request("http://localhost/api/claude/message", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ runtimeSessionId: "runtime-1", action: "message", text: "hello" })
      })
    );

    expect(response.status).toBe(403);
  });

  it("routes permission responses to the manager", async () => {
    const respondToPermission = vi.fn();

    vi.mocked(getSessionUser).mockResolvedValueOnce({
      id: "u-admin",
      username: "admin",
      email: "admin@recursive.factory",
      passwordHash: "",
      role: "admin",
      active: true,
      createdAt: "",
      updatedAt: ""
    });

    vi.mocked(getRuntimeSessionForMessage).mockReturnValueOnce({
      runtimeSessionId: "runtime-2",
      userId: "u-admin",
      projectId: "p-recursive-core",
      appSessionId: "s-1",
      manager: {
        isRunning: vi.fn(() => true),
        sendMessage: vi.fn(),
        respondToPermission
      }
    } as never);

    vi.mocked(hasProjectAccess).mockReturnValueOnce(true);

    const response = await POST(
      new Request("http://localhost/api/claude/message", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          runtimeSessionId: "runtime-2",
          action: "permission_response",
          toolUseId: "toolu_1",
          granted: false,
          message: "Denied"
        })
      })
    );

    expect(response.status).toBe(200);
    expect(respondToPermission).toHaveBeenCalledWith("toolu_1", false, "Denied");
    expect(clearPermissionRequestForRuntime).toHaveBeenCalledWith("runtime-2", "toolu_1");
  });
});
