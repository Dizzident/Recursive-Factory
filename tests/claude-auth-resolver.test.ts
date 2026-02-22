import { describe, expect, it } from "vitest";

import { resolveClaudeRuntimeAuth } from "@/lib/claude/auth-resolver";

describe("resolveClaudeRuntimeAuth", () => {
  it("prefers cli_login when CLI auth probe succeeds", async () => {
    const resolved = await resolveClaudeRuntimeAuth({
      env: { ...process.env },
      probeCliLogin: async () => true
    });

    expect(resolved.mode).toBe("cli_login");
    expect(resolved.info.mode).toBe("cli_login");
  });

  it("falls back to api_key when CLI auth is unavailable", async () => {
    const resolved = await resolveClaudeRuntimeAuth({
      env: { ...process.env, ANTHROPIC_API_KEY: "test-key" },
      probeCliLogin: async () => false
    });

    expect(resolved.mode).toBe("api_key");
    expect(resolved.info.mode).toBe("api_key");
  });

  it("returns unavailable when neither CLI auth nor API key exists", async () => {
    const resolved = await resolveClaudeRuntimeAuth({
      env: { ...process.env, ANTHROPIC_API_KEY: undefined },
      probeCliLogin: async () => false
    });

    expect(resolved.mode).toBe("unavailable");
    expect(resolved.info.reason).toContain("ANTHROPIC_API_KEY");
  });
});
