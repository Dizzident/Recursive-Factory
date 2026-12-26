import { describe, expect, it } from "vitest";

import { backoffDelayMs } from "@/lib/agent-host/client";
import {
  FrameSplitter,
  HOST_OPS,
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  buildError,
  buildOk,
  buildRequest,
  decodeFrame,
  encodeFrame,
  isLiveState
} from "@/lib/agent-host/protocol";

describe("agent host protocol", () => {
  it("encodes one frame per line, carrying the protocol version and the request id", () => {
    const line = buildRequest("r-1", { op: "send", runtimeSessionId: "rt-1", text: "hello\nworld" });
    expect(line.endsWith("\n")).toBe(true);
    expect(line.trim().includes("\n")).toBe(false);
    expect(JSON.parse(line)).toEqual({ v: PROTOCOL_VERSION, id: "r-1", op: "send", runtimeSessionId: "rt-1", text: "hello\nworld" });
  });

  it("round-trips requests, responses and pushes", () => {
    const request = decodeFrame(buildRequest("r-2", { op: "subscribe", runtimeSessionId: "rt", fromOffset: 7 }).trim());
    expect(request).toMatchObject({ ok: true, frame: { op: "subscribe", fromOffset: 7, id: "r-2" } });
    const ok = decodeFrame(buildOk("r-2", { fine: true }).trim());
    expect(ok).toMatchObject({ ok: true, frame: { ok: true, result: { fine: true } } });
    const failure = decodeFrame(buildError("r-2", "not_found", "nope").trim());
    expect(failure).toMatchObject({ ok: true, frame: { ok: false, error: { code: "not_found", hostProtocol: PROTOCOL_VERSION } } });
    const push = decodeFrame(encodeFrame({ v: PROTOCOL_VERSION, id: "r-2", push: "event", offset: 3, at: "now", event: { type: "heartbeat", at: "now" } }).trim());
    expect(push).toMatchObject({ ok: true, frame: { push: "event", offset: 3 } });
  });

  it("knows every operation the app uses", () => {
    expect([...HOST_OPS].sort()).toEqual(["drain", "hello", "interrupt", "pause", "permission", "remove_temp", "resume", "send", "start", "status", "stop", "subscribe", "undrain", "unsubscribe"]);
  });

  it("rejects a frame of another protocol version and says which", () => {
    const decoded = decodeFrame(JSON.stringify({ v: PROTOCOL_VERSION + 1, id: "x", op: "hello" }));
    expect(decoded).toMatchObject({ ok: false, code: "protocol_mismatch", version: PROTOCOL_VERSION + 1, id: "x" });
  });

  it("rejects malformed input without throwing", () => {
    for (const line of ["not json", "[]", "42", "null", JSON.stringify({ id: "a", op: "hello" }), JSON.stringify({ v: 1, op: "hello" }), JSON.stringify({ v: 1, id: "a" }), JSON.stringify({ v: 1, id: "a", op: "format_disk" }), JSON.stringify({ v: 1, id: "a", push: "weird" })]) {
      const decoded = decodeFrame(line);
      expect(decoded.ok).toBe(false);
    }
  });

  it("refuses frames over the size limit when encoding and decoding", () => {
    const big = "x".repeat(MAX_FRAME_BYTES + 10);
    expect(() => encodeFrame({ v: PROTOCOL_VERSION, id: "a", ok: true, result: big })).toThrow(/limit/);
    expect(decodeFrame(`{"v":1,"id":"a","ok":true,"result":"${big}"}`)).toMatchObject({ ok: false, code: "malformed_frame" });
  });

  it("classifies live states", () => {
    expect(["starting", "running", "idle"].every(isLiveState)).toBe(true);
    expect(["paused", "exited", undefined].some((state) => isLiveState(state))).toBe(false);
  });
});

describe("frame splitter", () => {
  it("joins a frame split over several chunks", () => {
    const splitter = new FrameSplitter();
    expect(splitter.push('{"v":1,"id"')).toEqual({ lines: [], oversized: 0 });
    expect(splitter.push(':"a","op":"hello"}\n').lines).toEqual(['{"v":1,"id":"a","op":"hello"}']);
  });

  it("splits several frames in one chunk and keeps the unfinished tail", () => {
    const splitter = new FrameSplitter();
    expect(splitter.push('{"a":1}\n{"b":2}\n{"c"').lines).toEqual(['{"a":1}', '{"b":2}']);
    expect(splitter.push(":3}\n").lines).toEqual(['{"c":3}']);
  });

  it("ignores blank lines", () => {
    expect(new FrameSplitter().push("\n\n{}\n\n").lines).toEqual(["{}"]);
  });

  it("drops an oversized line once, including its tail, without buffering it", () => {
    const splitter = new FrameSplitter(20);
    const first = splitter.push("x".repeat(50));
    expect(first).toEqual({ lines: [], oversized: 1 });
    expect(splitter.push("y".repeat(10) + "\n" + '{"ok":1}\n').lines).toEqual(['{"ok":1}']);
  });

  it("drops a complete oversized line and goes on with the next", () => {
    const splitter = new FrameSplitter(10);
    expect(splitter.push(`${"z".repeat(30)}\n{"a":1}\n`)).toEqual({ lines: ['{"a":1}'], oversized: 1 });
  });
});

describe("reconnect backoff", () => {
  it("doubles from the base and stops at the cap", () => {
    expect([0, 1, 2, 3, 4, 5, 6, 7].map((attempt) => backoffDelayMs(attempt))).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    expect(backoffDelayMs(3, 60_000, 900_000)).toBe(480_000);
    expect(backoffDelayMs(10, 60_000, 900_000)).toBe(900_000);
  });
});
