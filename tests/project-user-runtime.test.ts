import { mkdirSync, rmSync, writeFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { resolveProjectClaudeOAuthTokenPath } from "@/lib/claude/oauth-token-store";
import { enforceProjectPath, resolveProjectUnixIdentity, withProjectEnv } from "@/lib/project-user-runtime";

describe("project user runtime", () => {
  it("resolves deterministic identities for the same project", () => {
    const first = resolveProjectUnixIdentity("p-recursive-core");
    const second = resolveProjectUnixIdentity("p-recursive-core");
    expect(first.username).toBe(second.username);
    expect(first.uid).toBe(second.uid);
    expect(first.gid).toBe(second.gid);
  });

  it("returns user-scoped HOME env values", () => {
    const env = withProjectEnv("p-recursive-core", { ...process.env, FOO: "bar" });
    expect(env.FOO).toBe("bar");
    expect(env.HOME).toBeTruthy();
    expect(env.USER).toBeTruthy();
    expect(env.LOGNAME).toBeTruthy();
  });

  it("injects stored project OAuth token into env", () => {
    const projectId = "p-recursive-oauth";
    const identity = resolveProjectUnixIdentity(projectId);
    const tokenPath = resolveProjectClaudeOAuthTokenPath(identity.homeDir);
    mkdirSync(identity.homeDir, { recursive: true });
    mkdirSync(tokenPath.replace(/\/[^/]+$/, ""), { recursive: true });
    writeFileSync(tokenPath, "sk-ant-oat01-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890_abcd\n");

    try {
      const env = withProjectEnv(projectId, { ...process.env });
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat01-ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890_abcd");
    } finally {
      rmSync(identity.homeDir, { recursive: true, force: true });
    }
  });

  it("lets a project's own login override the deployment-wide token, which is the fallback", () => {
    const projectId = "p-recursive-oauth-precedence";
    const identity = resolveProjectUnixIdentity(projectId);
    const deploymentToken = "sk-ant-oat01-DEPLOYMENT-WIDE-TOKEN-000000000000000000000000";
    try {
      expect(withProjectEnv(projectId, { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: deploymentToken }).CLAUDE_CODE_OAUTH_TOKEN).toBe(deploymentToken);
      expect("CLAUDE_CODE_OAUTH_TOKEN" in withProjectEnv(projectId, { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: "  " })).toBe(false);

      const tokenPath = resolveProjectClaudeOAuthTokenPath(identity.homeDir);
      mkdirSync(tokenPath.replace(/\/[^/]+$/, ""), { recursive: true });
      writeFileSync(tokenPath, "sk-ant-oat01-PROJECT-OWN-LOGIN-TOKEN-0000000000000000000000000\n");
      expect(withProjectEnv(projectId, { ...process.env, CLAUDE_CODE_OAUTH_TOKEN: deploymentToken }).CLAUDE_CODE_OAUTH_TOKEN).toBe(
        "sk-ant-oat01-PROJECT-OWN-LOGIN-TOKEN-0000000000000000000000000"
      );
    } finally {
      rmSync(identity.homeDir, { recursive: true, force: true });
    }
  });

  it("rejects escaped project paths", () => {
    const prev = process.env.RF_SOURCE_CODE_ROOT;
    process.env.RF_SOURCE_CODE_ROOT = "/tmp/recursive-factory/code";
    try {
      expect(() => enforceProjectPath("p-safe", "/tmp/recursive-factory/code/p-safe/repo")).not.toThrow();
      expect(() => enforceProjectPath("p-safe", "/tmp/recursive-factory/code/other/repo")).toThrow();
    } finally {
      if (prev === undefined) {
        delete process.env.RF_SOURCE_CODE_ROOT;
      } else {
        process.env.RF_SOURCE_CODE_ROOT = prev;
      }
    }
  });
});
