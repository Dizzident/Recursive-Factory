import { describe, expect, it } from "vitest";

import {
  clearPermissionRequests,
  getRuntimeSessionById,
  listPermissionRequests,
  touchRuntimeSession,
  updateRuntimeSession,
  upsertPermissionRequest,
  upsertRuntimeSessionByComposite
} from "@/lib/claude/runtime-session-repo";

describe("claude runtime session repo", () => {
  it("upserts runtime sessions by composite key and preserves runtime id", () => {
    const first = upsertRuntimeSessionByComposite({
      runtimeSessionId: "runtime-1",
      userId: "u-admin",
      projectId: "p-recursive-core",
      appSessionId: "s-1201",
      tabId: "tab-1",
      cwd: "/tmp/workspace",
      snapshotDir: "/tmp/runtime-sessions/runtime-1",
      status: "detached",
      started: false
    });

    const second = upsertRuntimeSessionByComposite({
      runtimeSessionId: "runtime-2",
      userId: "u-admin",
      projectId: "p-recursive-core",
      appSessionId: "s-1201",
      tabId: "tab-1",
      cwd: "/tmp/workspace",
      snapshotDir: "/tmp/runtime-sessions/runtime-2",
      status: "active",
      started: true
    });

    expect(first.runtimeSessionId).toBe("runtime-1");
    expect(second.runtimeSessionId).toBe("runtime-1");
    expect(second.status).toBe("active");
    expect(second.started).toBe(true);
  });

  it("stores and clears permission requests", () => {
    const session = upsertRuntimeSessionByComposite({
      runtimeSessionId: "runtime-perm-1",
      userId: "u-admin",
      projectId: "p-recursive-core",
      appSessionId: "s-1201",
      tabId: "tab-2",
      cwd: "/tmp/workspace",
      snapshotDir: "/tmp/runtime-sessions/runtime-perm-1",
      status: "active",
      started: true
    });

    upsertPermissionRequest({
      runtimeSessionId: session.runtimeSessionId,
      toolUseId: "toolu_1",
      toolName: "Bash",
      input: { command: "ls -la" }
    });

    const rows = listPermissionRequests(session.runtimeSessionId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.toolName).toBe("Bash");

    clearPermissionRequests(session.runtimeSessionId);
    expect(listPermissionRequests(session.runtimeSessionId)).toHaveLength(0);
  });

  it("updates status and activity timestamps", () => {
    const session = upsertRuntimeSessionByComposite({
      runtimeSessionId: "runtime-activity-1",
      userId: "u-admin",
      projectId: "p-recursive-core",
      appSessionId: "s-1201",
      tabId: "tab-3",
      cwd: "/tmp/workspace",
      snapshotDir: "/tmp/runtime-sessions/runtime-activity-1",
      status: "detached",
      started: false
    });

    const touchedAt = new Date().toISOString();
    touchRuntimeSession(session.runtimeSessionId, touchedAt);
    const touched = getRuntimeSessionById(session.runtimeSessionId);
    expect(touched?.lastActivityAt).toBe(touchedAt);

    updateRuntimeSession(session.runtimeSessionId, { status: "expired" });
    const updated = getRuntimeSessionById(session.runtimeSessionId);
    expect(updated?.status).toBe("expired");
  });
});
