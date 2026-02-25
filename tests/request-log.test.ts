import { describe, expect, it, vi } from "vitest";

import { logRequestEnd, logRequestError, logRequestStart } from "@/lib/logging/request-log";
import type { AppLogger } from "@/lib/logging/logger";

function createMockLogger() {
  const calls: Array<{ level: "info" | "error"; message: string; meta: Record<string, unknown> | undefined }> = [];

  const logger: AppLogger = {
    debug: () => undefined,
    warn: () => undefined,
    withRequestContext: () => logger,
    info: (message, meta) => calls.push({ level: "info", message, meta }),
    error: (message, meta) => calls.push({ level: "error", message, meta })
  };

  return { logger, calls };
}

describe("request-log helper", () => {
  it("logs request start and end with duration + status", () => {
    vi.useFakeTimers();
    const { logger, calls } = createMockLogger();

    const context = logRequestStart(logger, {
      route: "/api/projects",
      method: "POST",
      requestId: "req-abc",
      userId: "u-1"
    });

    vi.advanceTimersByTime(35);
    logRequestEnd(logger, context, 201, { projectId: "p-1" });

    expect(calls[0]?.message).toBe("request.start");
    expect(calls[0]?.meta?.requestId).toBe("req-abc");
    expect(calls[1]?.message).toBe("request.end");
    expect(calls[1]?.meta?.status).toBe(201);
    expect(calls[1]?.meta?.durationMs).toBe(35);
    expect(calls[1]?.meta?.projectId).toBe("p-1");
    vi.useRealTimers();
  });

  it("logs request errors with serialized payload", () => {
    const { logger, calls } = createMockLogger();

    const context = logRequestStart(logger, {
      route: "/api/claude/stream",
      method: "GET"
    });

    logRequestError(logger, context, new Error("stream failed"), { runtimeSessionId: "rt-1" });

    const errorCall = calls.find((entry) => entry.message === "request.error");
    expect(errorCall).toBeDefined();
    expect(errorCall?.meta?.runtimeSessionId).toBe("rt-1");
    expect((errorCall?.meta?.error as Record<string, unknown>).message).toBe("stream failed");
  });
});
