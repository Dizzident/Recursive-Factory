import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { ensureRuntimeSession } from "@/lib/claude/runtime-session-service";
import { resetClaudeSessionStoreForTests } from "@/lib/claude/session-store";
import { getRuntimeSessionById, upsertRuntimeSessionByComposite } from "@/lib/claude/runtime-session-repo";

describe("runtime session service", () => {
  it("recovers detached runtime from persisted active state after process restart", () => {
    upsertRuntimeSessionByComposite({
      runtimeSessionId: "runtime-recover-1",
      userId: "u-admin",
      projectId: "p-recursive-core",
      appSessionId: "s-1201",
      tabId: "tab-recover",
      cwd: "/tmp/workspace",
      snapshotDir: "/tmp/runtime-sessions/runtime-recover-1",
      status: "active",
      started: true,
      claudeSessionId: "claude-old-1"
    });

    resetClaudeSessionStoreForTests();

    const manager = {
      on: vi.fn(),
      off: vi.fn(),
      start: vi.fn(),
      destroy: vi.fn(),
      isRunning: vi.fn(() => false)
    };

    const hydrated = ensureRuntimeSession({
      userId: "u-admin",
      projectId: "p-recursive-core",
      appSessionId: "s-1201",
      tabId: "tab-recover",
      storagePath: join(tmpdir(), "recursive-factory"),
      cwd: "/tmp/workspace",
      auth: { mode: "api_key" },
      createManager: () => manager as never
    });

    expect(hydrated.runtimeSessionId).toBe("runtime-recover-1");
    expect(hydrated.recovered).toBe(true);
    expect(hydrated.claudeSessionId).toBe("claude-old-1");

    const row = getRuntimeSessionById("runtime-recover-1");
    expect(row?.status).toBe("detached");
  });
});
