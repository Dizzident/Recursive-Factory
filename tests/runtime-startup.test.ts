import { afterEach, describe, expect, it, vi } from "vitest";

describe("runtime startup at boot", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("starts the runtime from the instrumentation hook on the Node.js server only", async () => {
    const ensure = vi.fn();
    vi.doMock("@/lib/startup", () => ({ ensureApplicationRuntimeStarted: ensure }));
    const { register } = await import("../instrumentation");

    vi.stubEnv("NEXT_RUNTIME", "edge");
    await register();
    expect(ensure).not.toHaveBeenCalled();

    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    await register();
    expect(ensure).toHaveBeenCalledTimes(1);
    vi.doUnmock("@/lib/startup");
  });

  it("shares one scheduler registry between copies of the scheduler module", async () => {
    // Next.js can load lib/scheduler.ts once for the instrumentation hook and again for route bundles.
    const first = await import("@/lib/scheduler");
    first.registerJob({ key: "shared-job", scheduleKind: "daily_midnight", isEnabled: () => false, run: async () => ({ status: "success" as const }) });
    vi.resetModules();
    const second = await import("@/lib/scheduler");
    expect(second).not.toBe(first);
    expect(second.listRegisteredJobKeys()).toContain("shared-job");
    second.unregisterJob("shared-job");
    expect(first.listRegisteredJobKeys()).not.toContain("shared-job");
  });
});
