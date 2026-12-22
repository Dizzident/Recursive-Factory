import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { afterEach, describe, expect, it, vi } from "vitest";

const logged = vi.hoisted(() => [] as Array<{ level: string; message: string; meta?: Record<string, unknown> }>);
vi.mock("@/lib/logging/logger", async (importOriginal) => {
  const record = (level: string) => (message: string, meta?: Record<string, unknown>) => logged.push({ level, message, meta });
  return {
    ...(await importOriginal<typeof import("@/lib/logging/logger")>()),
    getLogger: () => ({ debug: record("debug"), info: record("info"), warn: record("warn"), error: record("error") })
  };
});

import {
  countEventLines,
  parseEventLine,
  readEventLines,
  resetEventLogIndexCacheForTests
} from "@/lib/claude/event-log-index";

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
    appendRuntimeEvent(snapshotDir, { type: "heartbeat", at: new Date().toISOString() }, { sessionId: "s-1201", runtimeSessionId: "runtime-1" });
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

const ids = { sessionId: "s-1201", runtimeSessionId: "runtime-1" };

function folder(name = "runtime-1"): string {
  const root = mkdtempSync(join(tmpdir(), "rf-event-index-"));
  tempDirs.push(root);
  const dir = join(root, name);
  ensureRuntimeSnapshotDir(dir);
  return dir;
}

function append(dir: string, ...texts: string[]): void {
  for (const text of texts) {
    appendRuntimeEvent(dir, { type: "assistant_text", text }, ids);
  }
}

function texts(dir: string, from = 0, limit = 100): string[] {
  return readEventLines(dir, from, limit, ids).map((line) => (JSON.parse(line) as { event: { text: string } }).event.text);
}

/** The offsets the index holds. */
function entries(dir: string): number[] {
  const bytes = readFileSync(join(dir, "events.idx"));
  return Array.from({ length: bytes.length / 8 }, (_, index) => Number(bytes.readBigUInt64LE(index * 8)));
}

function writeEntries(dir: string, values: number[]): void {
  const bytes = Buffer.alloc(values.length * 8);
  values.forEach((value, index) => bytes.writeBigUInt64LE(BigInt(value), index * 8));
  writeFileSync(join(dir, "events.idx"), bytes);
}

const lineStarts = (dir: string) => {
  let position = 0;
  const starts: number[] = [];
  for (const line of readFileSync(join(dir, "events.ndjson"), "utf8").split("\n")) {
    if (line) {
      starts.push(position);
    }
    position += Buffer.byteLength(line) + 1;
  }
  return starts;
};

const mode = (path: string) => statSync(path).mode & 0o777;

describe("event log index", () => {
  afterEach(() => {
    logged.length = 0;
    resetEventLogIndexCacheForTests();
  });

  const all = ["one", "tw\u00f6 \u2713", "three", "four", "five"];

  it("keeps one offset per event and reads from any offset, a page at a time", () => {
    const dir = folder();
    append(dir, ...all);
    expect(entries(dir)).toEqual(lineStarts(dir));
    expect(countEventLines(dir, ids)).toBe(5);
    expect(texts(dir)).toEqual(all);
    expect(texts(dir, 3)).toEqual(all.slice(3));
    expect(texts(dir, 1, 2)).toEqual(all.slice(1, 3));
    expect(texts(dir, 5)).toEqual([]);
    expect(texts(dir, 99)).toEqual([]);
  });

  it("is empty for a folder without a log, and drops an index left there", () => {
    const dir = folder();
    writeEntries(dir, [0, 40]);
    expect(countEventLines(dir, ids)).toBe(0);
    expect(texts(dir)).toEqual([]);
    expect(existsSync(join(dir, "events.idx"))).toBe(false);
  });

  it("builds the index of a log written before there was one, skipping empty lines", () => {
    const dir = folder();
    writeFileSync(join(dir, "events.ndjson"), '\n{"at":"a","event":{"text":"one"}}\n\n\n{"at":"b","event":{"text":"two"}}\n\n', { mode: 0o600 });
    expect(countEventLines(dir, ids)).toBe(2);
    expect(entries(dir)).toEqual(lineStarts(dir));
    expect(texts(dir)).toEqual(["one", "two"]);
    expect(texts(dir, 1)).toEqual(["two"]);
    append(dir, "three");
    expect(texts(dir)).toEqual(["one", "two", "three"]);
    expect(entries(dir)).toEqual(lineStarts(dir));
  });

  const broken: Array<[string, (dir: string, good: number[]) => void]> = [
    ["stale (short)", (dir, good) => writeEntries(dir, good.slice(0, 2))],
    ["longer than the log", (dir, good) => writeEntries(dir, [...good, good[4]! + 500])],
    ["holed", (dir, good) => writeEntries(dir, good.filter((_, index) => index !== 1))],
    ["off by some bytes", (dir, good) => writeEntries(dir, good.map((start, index) => (index === 3 ? start + 4 : start)))],
    ["garbage", (dir) => writeFileSync(join(dir, "events.idx"), "not an index at all")],
    [
      "copied from another session",
      (dir) => {
        const other = folder("runtime-other");
        append(other, "secret of another session", "x", "y", "z");
        copyFileSync(join(other, "events.idx"), join(dir, "events.idx"));
      }
    ]
  ];

  for (const [name, damage] of broken) {
    for (const restarted of [false, true]) {
      it(`returns only the right events when the index is ${name}${restarted ? " at a restart" : ""}`, () => {
        const dir = folder();
        append(dir, ...all);
        const good = entries(dir);
        damage(dir, good);
        if (restarted) {
          resetEventLogIndexCacheForTests();
        }
        expect(texts(dir, 2, 2)).toEqual(all.slice(2, 4));
        expect(texts(dir)).toEqual(all);
        expect(countEventLines(dir, ids)).toBe(5);
        expect(entries(dir)).toEqual(good);
        expect(logged.some((entry) => entry.message === "event index rebuilt")).toBe(true);
      });
    }
  }

  it("repairs a damaged index before appending to it", () => {
    const dir = folder();
    append(dir, "one", "two");
    writeEntries(dir, [0]);
    append(dir, "three");
    expect(entries(dir)).toEqual(lineStarts(dir));
    expect(texts(dir)).toEqual(["one", "two", "three"]);
  });

  it("recovers from a crash between writing the log and the index", () => {
    const dir = folder();
    append(dir, "one");
    appendFileSync(join(dir, "events.ndjson"), '{"at":"b","event":{"type":"assistant_text","text":"two"}}\n');
    resetEventLogIndexCacheForTests();
    expect(countEventLines(dir, ids)).toBe(2);
    append(dir, "three");
    expect(texts(dir)).toEqual(["one", "two", "three"]);
  });

  it("ends a torn last line so the next event is not glued onto it", () => {
    const dir = folder();
    append(dir, "one");
    appendFileSync(join(dir, "events.ndjson"), '{"at":"b","event":{"text":"hidden-con');
    append(dir, "three");
    const lines = readEventLines(dir, 0, 10, ids);
    expect(lines).toHaveLength(3);
    expect(parseEventLine(lines[1]!, 1, ids)).toBeNull();
    expect(parseEventLine(lines[2]!, 2, ids)?.event).toMatchObject({ text: "three" });
    expect(entries(dir)).toEqual(lineStarts(dir));
    expect(logged.find((entry) => entry.message === "unreadable line in the event log")?.meta).toEqual({ ...ids, offset: 1 });
    expect(JSON.stringify(logged)).not.toContain("hidden-con");
  });

  it("keeps the files private after creation, append and rebuild", () => {
    const dir = folder();
    const check = () => {
      expect(mode(dir)).toBe(0o700);
      expect(mode(join(dir, "events.idx"))).toBe(0o600);
      expect(mode(join(dir, "events.ndjson"))).toBe(0o600);
    };
    append(dir, "one");
    check();
    append(dir, "two");
    check();
    writeFileSync(join(dir, "events.idx"), "broken");
    countEventLines(dir, ids);
    check();
    expect(readdirSync(dir).sort()).toEqual(["events.idx", "events.ndjson"]);
  });

  it("keeps every event and reads by scanning when the index cannot be written, logging ids and no content", () => {
    const dir = folder();
    // A folder in the index's place: it can be neither replaced nor removed.
    mkdirSync(join(dir, "events.idx"));
    append(dir, "private words", "more private words");
    expect(countEventLines(dir, ids)).toBe(2);
    expect(texts(dir, 1)).toEqual(["more private words"]);
    expect(readdirSync(dir).sort()).toEqual(["events.idx", "events.ndjson"]);
    const failures = logged.filter((entry) => entry.level === "error");
    expect(failures.length).toBeGreaterThan(0);
    for (const failure of failures) {
      expect(failure.meta).toMatchObject(ids);
    }
    expect(JSON.stringify(logged)).not.toContain("private words");
  });
});
