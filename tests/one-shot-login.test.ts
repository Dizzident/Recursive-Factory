/** Which login an app-made one-shot call runs on, when agents of the project can write the token file. All values are made up. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { writeProjectClaudeOAuthToken } from "@/lib/claude/oauth-token-store";
import { runClaudeOneShot } from "@/lib/claude/one-shot";
import { LOGIN_VARIABLES } from "@/lib/claude/one-shot-isolation";
import { forgetProjectLogin, LOGIN_MISSING, loginNotUsed, projectLoginKey, recordProjectLogin, resolveOneShotLogin } from "@/lib/claude/one-shot-login";
import { listAttentionItems, readMetadataValue, resolveAttentionItem, writeMetadataValue } from "@/lib/mock-db";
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

const notices = () => listAttentionItems({ projectIds: [PROJECT] }).filter((item) => item.title.startsWith("The project's own Claude login"));

describe("the login of a one-shot call", () => {
  it("is the project's own when the app saved it itself, and the deployment's stays out of the call", async () => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", DEPLOYMENT);
    vi.stubEnv("ANTHROPIC_API_KEY", "made-up-key");
    vi.stubEnv("CLAUDE_CODE_USE_BEDROCK", "1");
    store(SAVED);
    recordProjectLogin(PROJECT, `${SAVED}\n`);
    const { started } = await call();
    // The CLI is started once, for the call itself: it is not asked about the login first.
    expect(started.map(({ command }) => command)).toEqual(["claude"]);
    const { env } = started[0];
    expect(LOGIN_VARIABLES.filter((name) => name in env)).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]);
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(SAVED);
    expect(JSON.stringify(env)).not.toContain(DEPLOYMENT);
    expect(notices()).toEqual([]);
  });

  it.each([
    ["CLAUDE_CODE_OAUTH_TOKEN", DEPLOYMENT, "cli_login"],
    ["ANTHROPIC_API_KEY", "made-up-key", "api_key"]
  ])("is the deployment's %s in a project that never stored one, without a notice", (name, value, mode) => {
    vi.stubEnv(name, value);
    const { env, auth } = resolve();
    expect([env[name], auth.mode, notices()]).toEqual([value, mode, []]);
  });

  const REFUSED: Array<[string, Parameters<typeof loginNotUsed>[0], () => unknown]> = [
    ["one without a record", "no_record", () => {}],
    ["another one than the app saved", "changed", () => recordProjectLogin(PROJECT, SAVED)],
    ["one saved for another project", "changed", () => writeMetadataValue(projectLoginKey(PROJECT), (recordProjectLogin("p-other", PLANTED), readMetadataValue(projectLoginKey("p-other"))!))],
    ["one the app has forgotten", "no_record", () => (recordProjectLogin(PROJECT, PLANTED), forgetProjectLogin(PROJECT))],
    ["a record made with another key", "changed", () => (vi.stubEnv("APP_ENCRYPTION_KEY", "other"), recordProjectLogin(PROJECT, PLANTED), vi.stubEnv("APP_ENCRYPTION_KEY", "this"))]
  ];
  it.each(REFUSED)("is never %s: the deployment's is used, and the project gets one notice", async (_what, why, prepare) => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", DEPLOYMENT);
    store(PLANTED);
    prepare();
    for (let round = 0; round < 2; round += 1) expect((await call()).started[0].env.CLAUDE_CODE_OAUTH_TOKEN).toBe(DEPLOYMENT);
    expect(notices()).toHaveLength(1);
    // The first sentence of the refusal names the same reason.
    expect(notices()[0].detail).toContain(loginNotUsed(why).split(" An agent can")[0]);
    expect(notices()[0].detail).toContain("now run on the deployment's Claude login");
    expect(JSON.stringify(notices())).not.toContain("oat01");
  });
  it.each(REFUSED)("is never %s: without the deployment's no process starts", async (_what, why, prepare) => {
    store(PLANTED);
    prepare();
    const { started, result } = await call();
    expect(result).toEqual({ ok: false, code: "auth_unavailable", reason: loginNotUsed(why) });
    expect(started).toEqual([]);
    expect(notices()[0].detail).toContain("cannot run");
  });

  it("tells when the saved login is gone, and tells again only after a new sign-in", () => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", DEPLOYMENT);
    recordProjectLogin(PROJECT, SAVED);
    expect(resolve().env.CLAUDE_CODE_OAUTH_TOKEN).toBe(DEPLOYMENT);
    expect(notices().map((item) => item.detail)).toEqual([expect.stringContaining("no longer in the project's home")]);
    resolveAttentionItem(notices()[0].id, "dismissed", "u-admin");
    resolve();
    expect(notices().filter((item) => item.status === "open")).toEqual([]);
    recordProjectLogin(PROJECT, SAVED);
    resolve();
    expect(notices().filter((item) => item.status === "open")).toHaveLength(1);
  });

  it("keeps to one notice when the reason changes, and names the new one", () => {
    store(PLANTED);
    resolve();
    // Not through a sign-in, which starts the notices afresh.
    writeMetadataValue(projectLoginKey(PROJECT), "another-record");
    resolve();
    expect(notices().map((item) => item.detail)).toEqual([expect.stringContaining("is not the one the app saved")]);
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
