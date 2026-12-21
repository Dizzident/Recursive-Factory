import { beforeAll, describe, expect, it } from "vitest";

import { shouldApplyGenericDisconnectError } from "@/app/hooks/use-claude";

describe("useClaude stream error handling", () => {
  beforeAll(() => {
    if (typeof EventSource === "undefined") {
      (globalThis as { EventSource?: { CONNECTING: number; CLOSED: number } }).EventSource = {
        CONNECTING: 0,
        CLOSED: 2
      };
    }
  });

  it("preserves fatal backend error text when EventSource.onerror fires afterwards", () => {
    const backendError =
      "Claude CLI login is unavailable and ANTHROPIC_API_KEY is not configured. Sign the project in to Claude, or give the deployment a CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`).";
    let visibleError = backendError;

    const shouldOverwrite = shouldApplyGenericDisconnectError({
      terminalEventReceived: true,
      readyState: EventSource.CLOSED
    });

    if (shouldOverwrite) {
      visibleError = "Claude stream disconnected. Restart the runtime session.";
    }

    expect(visibleError).toBe(backendError);
  });

  it("ignores transient onerror while EventSource is reconnecting", () => {
    const shouldOverwrite = shouldApplyGenericDisconnectError({
      terminalEventReceived: false,
      readyState: EventSource.CONNECTING
    });

    expect(shouldOverwrite).toBe(false);
  });

  it("shows generic disconnect for non-terminal stream drop", () => {
    const shouldOverwrite = shouldApplyGenericDisconnectError({
      terminalEventReceived: false,
      readyState: EventSource.CLOSED
    });

    expect(shouldOverwrite).toBe(true);
  });
});
