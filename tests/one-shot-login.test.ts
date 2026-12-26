/** Which login an app-made one-shot call runs on, when agents of the project can write the token file. All values are made up. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { writeProjectClaudeOAuthToken } from "@/lib/claude/oauth-token-store";
import { runClaudeOneShot } from "@/lib/claude/one-shot";
import { LOGIN_VARIABLES } from "@/lib/claude/one-shot-isolation";
import { forgetProjectLogin, LOGIN_MISSING, LOGIN_NOT_OURS, projectLoginKey, recordProjectLogin, resolveOneShotLogin } from "@/lib/claude/one-shot-login";
import { readMetadataValue, writeMetadataValue } from "@/lib/mock-db";
import { ensureProjectUnixIdentity } from "@/lib/project-user-runtime";
import { makePassableTempDir } from "./temp";

const PROJECT = "p-recursive-core";
const token = (name: string) => `sk-ant-oat01-${name.padEnd(30, "0")}`;
const [SAVED, PLANTED, DEPLOYMENT] = ["saved", "planted", "deployment"].map(token);

const store = (value: string, projectId = PROJECT) => writeProjectClaudeOAuthToken({ ...ensureProjectUnixIdentity(projectId), token: value });
const resolve = (projectId = PROJECT) => resolveOneShotLogin(projectId, ensureProjectUnixIdentity(projectId));

/** What the real path of a one-shot starts the CLI with, if anything. */
async function call() {
  const started: Array<{ command: string; env: NodeJS.ProcessEnv }> = [];
  const spawnImpl = (command: string, _args: readonly string[], { env }: { env: NodeJS.ProcessEnv }) => {
    started.push({ command, env });
    throw new Error("enough");
  };
  const result = await runClaudeOneShot({ projectId: PROJECT, prompt: "x" }, { spawnImpl: spawnImpl as never });
  return { started, result };
}

beforeEach(() => {
  for (const name of LOGIN_VARIABLES) vi.stubEnv(name, undefined);
  vi.stubEnv("RF_USER_HOME_ROOT", makePassableTempDir("rf-login-homes-"));
  vi.stubEnv("RF_SOURCE_CODE_ROOT", makePassableTempDir("rf-login-code-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("the login of a one-shot call", () => {
  it("is the deployment's, whatever is stored in the project's home, recorded or not", async () => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", DEPLOYMENT);
    store(PLANTED);
    expect(resolve().env.CLAUDE_CODE_OAUTH_TOKEN).toBe(DEPLOYMENT);
    recordProjectLogin(PROJECT, PLANTED);
    const { started } = await call();
    // The CLI is started once, for the call itself: it is not asked about the login first.
    expect(started.map(({ command, env }) => [command, env.CLAUDE_CODE_OAUTH_TOKEN])).toEqual([["claude", DEPLOYMENT]]);
  });

  it("is the deployment's API key without the stored token beside it", () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "made-up-key");
    store(SAVED);
    recordProjectLogin(PROJECT, SAVED);
    const { env, auth } = resolve();
    expect([env.ANTHROPIC_API_KEY, env.CLAUDE_CODE_OAUTH_TOKEN, auth.mode]).toEqual(["made-up-key", undefined, "api_key"]);
  });

  it("is the stored token when the app saved it itself", async () => {
    store(SAVED);
    recordProjectLogin(PROJECT, `${SAVED}\n`);
    expect((await call()).started[0].env.CLAUDE_CODE_OAUTH_TOKEN).toBe(SAVED);
  });

  it.each([
    ["one without a record", () => {}],
    ["another one than the app saved", () => recordProjectLogin(PROJECT, SAVED)],
    ["one saved for another project", () => writeMetadataValue(projectLoginKey(PROJECT), (recordProjectLogin("p-other", PLANTED), readMetadataValue(projectLoginKey("p-other"))!))],
    ["one the app has forgotten", () => (recordProjectLogin(PROJECT, PLANTED), forgetProjectLogin(PROJECT))],
    ["a record made with another key", () => (vi.stubEnv("APP_ENCRYPTION_KEY", "other"), recordProjectLogin(PROJECT, PLANTED), vi.stubEnv("APP_ENCRYPTION_KEY", "this"))]
  ])("is refused for %s, and no process starts", async (_what, prepare) => {
    store(PLANTED);
    prepare();
    const { started, result } = await call();
    expect(result).toEqual({ ok: false, code: "auth_unavailable", reason: LOGIN_NOT_OURS });
    expect(started).toEqual([]);
  });

  it("is missing when nothing is stored", async () => {
    const { started, result } = await call();
    expect(result).toEqual({ ok: false, code: "auth_unavailable", reason: LOGIN_MISSING });
    expect(started).toEqual([]);
  });

  it("is recorded without the token, and the record alone does not let anyone test a guess", () => {
    recordProjectLogin(PROJECT, SAVED);
    const record = readMetadataValue(projectLoginKey(PROJECT))!;
    expect(record).toMatch(/^[A-Za-z0-9+/]{43}=$/);
    vi.stubEnv("APP_ENCRYPTION_KEY", "other");
    recordProjectLogin(PROJECT, SAVED);
    expect(readMetadataValue(projectLoginKey(PROJECT))).not.toBe(record);
  });
});
