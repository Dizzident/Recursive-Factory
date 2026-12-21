import { describe, expect, it, vi } from "vitest";

describe("agent host errors across module copies", () => {
  it("recognises an error made by another copy of the client module", async () => {
    const first = await import("@/lib/agent-host/client");
    vi.resetModules();
    const second = await import("@/lib/agent-host/client");
    expect(second.HostRequestError).not.toBe(first.HostRequestError);

    // The autopilot (boot-time copy) checks errors thrown by a route bundle's copy, and the other way round.
    const notFound = new first.HostRequestError("not_found", "The host has no conversation with this id.");
    expect(notFound instanceof second.HostRequestError).toBe(true);
    expect(new first.HostUnreachable("down") instanceof second.HostUnreachable).toBe(true);
    expect(new first.ProtocolMismatch("v2", 2) instanceof second.ProtocolMismatch).toBe(true);
  });

  it("does not confuse the three kinds or plain errors", async () => {
    const { HostRequestError, HostUnreachable, ProtocolMismatch } = await import("@/lib/agent-host/client");
    expect(new HostUnreachable("down") instanceof HostRequestError).toBe(false);
    expect(new HostRequestError("not_found", "x") instanceof HostUnreachable).toBe(false);
    expect(new ProtocolMismatch("v2") instanceof HostUnreachable).toBe(false);
    expect(new Error("plain") instanceof HostRequestError).toBe(false);
  });
});
