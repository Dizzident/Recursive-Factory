import { mkdirSync, rmSync, writeFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { resolveProjectClaudeOAuthTokenPath } from "@/lib/claude/oauth-token-store";
import { AGENT_GIT_NAME, enforceProjectPath, resolveProjectUnixIdentity, stripAppSecrets, withoutClaudeLogin, withProjectEnv, writeDefaultGitIdentity } from "@/lib/project-user-runtime";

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

  it("never passes the app's own secrets to project processes, but keeps Claude credentials", () => {
    const env = withProjectEnv("p-recursive-core", {
      ...process.env,
      SESSION_SECRET: "s",
      APP_ENCRYPTION_KEY: "k",
      GITHUB_CLIENT_SECRET: "g",
      GH_TOKEN: "t",
      SOME_DB_PASSWORD: "p",
      ANTHROPIC_API_KEY: "a",
      CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-keep",
      PATH: "/usr/bin"
    });
    for (const name of ["SESSION_SECRET", "APP_ENCRYPTION_KEY", "GITHUB_CLIENT_SECRET", "GH_TOKEN", "SOME_DB_PASSWORD"]) {
      expect(name in env).toBe(false);
    }
    expect(env).toMatchObject({ ANTHROPIC_API_KEY: "a", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-keep", PATH: "/usr/bin" });
    expect(stripAppSecrets({ HOME: "/h", NEXT_RUNTIME: "nodejs" })).toEqual({ HOME: "/h", NEXT_RUNTIME: "nodejs" });
  });

  it("keeps the app's runtime configuration (NODE_ENV, npm_config_*, RF_*) out of project processes", () => {
    const env = withProjectEnv("p-recursive-core", {
      ...process.env,
      NODE_ENV: "production",
      npm_config_cache: "/root/.npm",
      npm_config_userconfig: "/root/.npmrc",
      RF_DB_PATH: "/srv/recursive-factory/data/recursive-factory.sqlite",
      RF_SOURCE_CODE_ROOT: "/srv/recursive-factory/code",
      PATH: "/usr/bin"
    });
    for (const name of ["NODE_ENV", "npm_config_cache", "npm_config_userconfig", "RF_DB_PATH", "RF_SOURCE_CODE_ROOT"]) {
      expect(name in env).toBe(false);
    }
    expect(env.PATH).toBe("/usr/bin");
  });

  it("writes a default agent git identity once, without overwriting an existing one", async () => {
    const { mkdtempSync, readFileSync, writeFileSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const homeDir = mkdtempSync(join(tmpdir(), "rf-git-identity-"));
    try {
      const identity = { homeDir, username: "rf-p-demo-1234", uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0 };
      writeDefaultGitIdentity(identity);
      const written = readFileSync(join(homeDir, ".gitconfig"), "utf8");
      expect(written).toContain(`name = ${AGENT_GIT_NAME}`);
      expect(written).toContain("email = rf-p-demo-1234@recursive-factory.invalid");

      writeFileSync(join(homeDir, ".gitconfig"), "[user]\n\tname = Custom\n");
      writeDefaultGitIdentity(identity);
      expect(readFileSync(join(homeDir, ".gitconfig"), "utf8")).toBe("[user]\n\tname = Custom\n");
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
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

  it("runs check commands without the project's Claude login", () => {
    const env = withoutClaudeLogin({ PATH: "/usr/bin", HOME: "/h", CLAUDE_CODE_OAUTH_TOKEN: "t", ANTHROPIC_API_KEY: "k" } as unknown as NodeJS.ProcessEnv);
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/h" });
  });
});
