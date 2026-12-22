import { writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runAllowlistedCommand } from "@/lib/scheduler";
import { makeTempDir } from "./temp";

// Made-up values. None of these may reach npm or claude.
const WITHHELD = {
  SESSION_SECRET: "fake-session",
  APP_ENCRYPTION_KEY: "fake-encryption",
  GITHUB_CLIENT_SECRET: "fake-client",
  GITHUB_TOKEN: "fake-github",
  CLAUDE_CODE_OAUTH_TOKEN: "fake-oauth",
  ANTHROPIC_API_KEY: "fake-api-key",
  RF_DATA_DIR: "/fake/data",
  npm_config_registry: "https://registry.invalid",
  SOMETHING_UNRECOGNISED: "fake-other"
};

describe("maintenance command environment", () => {
  let saved: NodeJS.ProcessEnv;

  beforeEach(() => {
    saved = { ...process.env };
    const bin = makeTempDir("rf-fake-bin-");
    for (const name of ["npm", "claude"]) {
      writeFileSync(join(bin, name), `#!${process.execPath}\nprocess.stdout.write(JSON.stringify(process.env));\n`, { mode: 0o700 });
    }
    process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
    process.env.HTTPS_PROXY = "http://proxy.invalid:3128";
  });

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in saved)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, saved);
  });

  async function childEnv(command: string, env?: NodeJS.ProcessEnv): Promise<Record<string, string>> {
    const result = await runAllowlistedCommand({ command, args: [], env, timeoutMs: 30_000 });
    expect(result.code).toBe(0);
    return JSON.parse(result.stdout) as Record<string, string>;
  }

  for (const command of ["npm", "claude"]) {
    it(`gives ${command} only allowlisted variables`, async () => {
      Object.assign(process.env, WITHHELD);
      const env = await childEnv(command);
      for (const key of Object.keys(WITHHELD)) {
        expect(env).not.toHaveProperty(key);
      }
      expect(env.PATH).toBe(process.env.PATH);
      expect(env.HOME).toBe(process.env.HOME);
      expect(env.HTTPS_PROXY).toBe("http://proxy.invalid:3128");
    });

    it(`filters the caller's env for ${command} too`, async () => {
      const env = await childEnv(command, { ...WITHHELD, NO_PROXY: "localhost" } as unknown as NodeJS.ProcessEnv);
      for (const key of Object.keys(WITHHELD)) {
        expect(env).not.toHaveProperty(key);
      }
      expect(env.NO_PROXY).toBe("localhost");
    });
  }

  it("refuses a command that is not on the list", async () => {
    await expect(runAllowlistedCommand({ command: "sh", args: [] })).rejects.toThrow("Disallowed command: sh");
  });
});
