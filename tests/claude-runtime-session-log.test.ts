import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { afterEach, describe, expect, it } from "vitest";

import {
  appendRuntimeEvent,
  appendRuntimeStdin,
  appendRuntimeStdout,
  ensureRuntimeSnapshotDir,
  loadRuntimeSnapshotLines,
  writeRuntimeSnapshotMeta
} from "@/lib/claude/runtime-session-log";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("runtime session log", () => {
  it("creates secure snapshot directory and append-only ndjson logs", () => {
    const root = mkdtempSync(join(tmpdir(), "rf-runtime-log-"));
    tempDirs.push(root);
    const snapshotDir = join(root, "runtime-1");
    ensureRuntimeSnapshotDir(snapshotDir);

    appendRuntimeStdin(snapshotDir, { type: "user", message: { role: "user", content: [{ type: "text", text: "hi" }] } });
    appendRuntimeStdout(snapshotDir, '{"type":"assistant","text":"hello"}');
    appendRuntimeEvent(snapshotDir, { type: "heartbeat", at: new Date().toISOString() });
    writeRuntimeSnapshotMeta(snapshotDir, {
      runtimeSessionId: "runtime-1",
      userId: "u-admin",
      projectId: "p-recursive-core",
      appSessionId: "s-1201",
      tabId: "tab-1",
      cwd: "/tmp/workspace",
      status: "active",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    });

    const lines = loadRuntimeSnapshotLines(snapshotDir);
    expect(lines.stdin).toHaveLength(1);
    expect(lines.stdout).toHaveLength(1);
    expect(lines.events).toHaveLength(1);

    const stdinStat = statSync(join(snapshotDir, "stdin.ndjson"));
    const stdoutStat = statSync(join(snapshotDir, "stdout.ndjson"));
    const eventsStat = statSync(join(snapshotDir, "events.ndjson"));
    const metaStat = statSync(join(snapshotDir, "meta.json"));

    expect(stdinStat.mode & 0o777).toBe(0o600);
    expect(stdoutStat.mode & 0o777).toBe(0o600);
    expect(eventsStat.mode & 0o777).toBe(0o600);
    expect(metaStat.mode & 0o777).toBe(0o600);

    const meta = JSON.parse(readFileSync(join(snapshotDir, "meta.json"), "utf8")) as { runtimeSessionId: string };
    expect(meta.runtimeSessionId).toBe("runtime-1");
  });
});
