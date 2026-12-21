import { describe, expect, it, vi } from "vitest";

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

  it("probes and returns exactly the env it was given, never the app's own environment", async () => {
    vi.stubEnv("SESSION_SECRET", "app-secret");
    try {
      let probedEnv: NodeJS.ProcessEnv | undefined;
      const resolved = await resolveClaudeRuntimeAuth({
        env: { PATH: "/usr/bin" } as unknown as NodeJS.ProcessEnv,
        probeCliLogin: async (options) => {
          probedEnv = options?.env;
          return true;
        }
      });
      expect(probedEnv).toEqual({ PATH: "/usr/bin" });
      expect(resolved.env).toEqual({ PATH: "/usr/bin" });
    } finally {
      vi.unstubAllEnvs();
    }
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

  it("forwards uid, gid, and cwd to the CLI auth probe", async () => {
    let probeInput: Record<string, unknown> | undefined;
    await resolveClaudeRuntimeAuth({
      env: { ...process.env },
      uid: 1001,
      gid: 1002,
      cwd: "/tmp/project-cwd",
      probeCliLogin: async (options) => {
        probeInput = options as unknown as Record<string, unknown>;
        return true;
      }
    });

    expect(probeInput?.uid).toBe(1001);
    expect(probeInput?.gid).toBe(1002);
    expect(probeInput?.cwd).toBe("/tmp/project-cwd");
  });

  it("detects CLI login from JSON auth status output", async () => {
    const resolved = await resolveClaudeRuntimeAuth({
      env: { ...process.env },
      probeCliLogin: async () => {
        return JSON.parse('{ "loggedIn": true }').loggedIn === true;
      }
    });

    expect(resolved.mode).toBe("cli_login");
    expect(resolved.info.mode).toBe("cli_login");
  });
});
