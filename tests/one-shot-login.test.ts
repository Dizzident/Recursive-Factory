/** Which login an app-made one-shot call runs on, when agents of the project can write the token file. All values are made up. */
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveProjectClaudeOAuthTokenPath, writeProjectClaudeOAuthToken } from "@/lib/claude/oauth-token-store";
import { runClaudeOneShot } from "@/lib/claude/one-shot";
import { LOGIN_VARIABLES } from "@/lib/claude/one-shot-isolation";
import { forgetProjectLogin, LOGIN_MISSING, loginNotUsed, projectLoginKey, recordProjectLogin, resolveOneShotLogin, STORED_LOGIN_KEY } from "@/lib/claude/one-shot-login";
import { runNoticeChecks } from "@/lib/notices/checks";
import { userActionOf } from "@/lib/notices/user-list";
import { createAttentionItem, getAttentionItem, listAttentionItems, readMetadataValue, resolveAttentionItem, writeMetadataValue } from "@/lib/mock-db";
import { ensureProjectUnixIdentity } from "@/lib/project-user-runtime";
import { makePassableTempDir } from "./temp";

const PROJECT = "p-recursive-core";
const token = (name: string) => `sk-ant-oat01-${name.padEnd(30, "0")}`;
const [SAVED, PLANTED, DEPLOYMENT] = ["saved", "planted", "deployment"].map(token);

const store = (value: string, projectId = PROJECT) => writeProjectClaudeOAuthToken({ ...ensureProjectUnixIdentity(projectId), token: value });
const tokenFile = () => resolveProjectClaudeOAuthTokenPath(ensureProjectUnixIdentity(PROJECT).homeDir);
const resolve = (projectId = PROJECT) => resolveOneShotLogin(projectId, ensureProjectUnixIdentity(projectId));

/** What the real path of a one-shot starts the CLI with, if anything. */
async function call() {
  const started: Array<{ command: string; env: NodeJS.ProcessEnv; user: Array<number | undefined> }> = [];
  const spawnImpl = (command: string, _args: readonly string[], { env, uid, gid }: { env: NodeJS.ProcessEnv; uid?: number; gid?: number }) => {
    started.push({ command, env, user: [uid, gid] });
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

const notices = () => listAttentionItems({ projectIds: [PROJECT] }).filter((item) => item.title.startsWith("Plans, reviews and playbook runs are stopped"));

describe("the login of a one-shot call", () => {
  it("is used by a process that runs as the project's user, never as the app's", async () => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", DEPLOYMENT);
    const { uid, gid } = ensureProjectUnixIdentity(PROJECT);
    expect((await call()).started.map((process) => process.user)).toEqual([[uid, gid]]);
  });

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

  it("is alone in the call: nothing by which the deployment may hold another one stays", async () => {
    // From the names in the CLI's binary (2.1.358): Anthropic's, each cloud's, and the CLI's own.
    const held = [
      ...["API_KEY", "AUTH_TOKEN", "BASE_URL", "CUSTOM_HEADERS", "PROFILE", "CONFIG_DIR", "IDENTITY_TOKEN", "IDENTITY_TOKEN_FILE", "FEDERATION_RULE_ID", "UNIX_SOCKET", "FOUNDRY_API_KEY", "FOUNDRY_AUTH_TOKEN", "BEDROCK_BASE_URL", "AWS_WORKSPACE_ID", "VERTEX_PROJECT_ID"].map((name) => `ANTHROPIC_${name}`),
      ...["ACCESS_KEY_ID", "SECRET_ACCESS_KEY", "SESSION_TOKEN", "PROFILE", "BEARER_TOKEN_BEDROCK", "SHARED_CREDENTIALS_FILE", "CONTAINER_CREDENTIALS_FULL_URI"].map((name) => `AWS_${name}`),
      ...["AZURE_CLIENT_ID", "AZURE_FEDERATED_TOKEN_FILE", "GOOGLE_APPLICATION_CREDENTIALS", "GCLOUD_PROJECT", "CLOUDSDK_CONFIG", "CLOUD_ML_REGION", "VERTEX_REGION_CLAUDE_4_0_OPUS", "IDENTITY_ENDPOINT", "IDENTITY_HEADER", "MSI_SECRET"],
      ...["USE_BEDROCK", "USE_VERTEX", "USE_FOUNDRY", "USE_ANTHROPIC_AWS", "USE_GATEWAY", "SKIP_BEDROCK_AUTH", "OAUTH_REFRESH_TOKEN", "OAUTH_TOKEN_FILE_DESCRIPTOR", "API_KEY_FILE_DESCRIPTOR", "SESSION_ACCESS_TOKEN", "CLIENT_CERT", "CLIENT_KEY"].map((name) => `CLAUDE_CODE_${name}`)
    ];
    const kept = ["HTTPS_PROXY", "NODE_EXTRA_CA_CERTS", "CLAUDE_CODE_CERT_STORE", "CLAUDE_CODE_MAX_OUTPUT_TOKENS", "TZ"];
    for (const name of [...held, ...kept]) vi.stubEnv(name, `made-up-${name}`);
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", DEPLOYMENT);
    store(SAVED);
    recordProjectLogin(PROJECT, SAVED);
    const { env } = (await call()).started[0];
    expect(held.filter((name) => name in env)).toEqual([]);
    expect(kept.filter((name) => !(name in env))).toEqual([]);
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(SAVED);
    // A call on the deployment's login keeps what that login needs.
    forgetProjectLogin(PROJECT);
    rmSync(tokenFile());
    expect((await call()).started[0].env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: DEPLOYMENT, AWS_PROFILE: "made-up-AWS_PROFILE" });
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
  it.each(REFUSED.flatMap((one) => [DEPLOYMENT, undefined].map((deployment) => [...one, deployment] as const)))("is never %s: no process starts, and the project gets one notice", async (_what, why, prepare, deployment) => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", deployment);
    store(PLANTED);
    prepare();
    for (let round = 0; round < 2; round += 1) {
      const { started, result } = await call();
      expect(result).toEqual({ ok: false, code: "auth_unavailable", reason: loginNotUsed(why) });
      expect(started).toEqual([]);
    }
    expect(resolve().env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(notices()).toHaveLength(1);
    // The first sentence of the refusal names the same reason.
    expect(notices()[0].detail).toContain(loginNotUsed(why).split(" An agent can")[0]);
    expect(notices()[0]).toMatchObject({ severity: "critical", detail: expect.stringContaining("do not run until this is fixed") });
    expect(notices()[0].recommendation!.includes("removed from its home")).toBe(why === "no_record");
    expect(JSON.stringify(notices())).not.toContain("oat01");
  });

  it.each<[string, () => void]>([
    ["is empty", () => writeFileSync(tokenFile(), "")],
    ["holds no login", () => writeFileSync(tokenFile(), "nothing\n")],
    ["is a link to nothing", () => symlinkSync("/nonexistent/file", tokenFile())],
    ["is a folder", () => mkdirSync(tokenFile())]
  ])("does not become the deployment's when the stored file %s, with or without a record", (_what, plant) => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", DEPLOYMENT);
    mkdirSync(dirname(tokenFile()), { recursive: true });
    plant();
    expect(resolve().auth).toEqual({ mode: "unavailable", reason: loginNotUsed("no_record") });
    recordProjectLogin(PROJECT, SAVED);
    expect(resolve().auth).toEqual({ mode: "unavailable", reason: loginNotUsed("gone") });
  });

  it("is told of again when it happens again after calls could run", () => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", DEPLOYMENT);
    const open = () => notices().filter((item) => item.status === "open");
    store(PLANTED);
    resolve();
    resolveAttentionItem(notices()[0].id, "dismissed", "u-admin");
    rmSync(tokenFile());
    expect(resolve().env.CLAUDE_CODE_OAUTH_TOKEN).toBe(DEPLOYMENT);
    expect(open()).toEqual([]);
    store(PLANTED);
    resolve();
    expect(open()).toHaveLength(1);
  });

  it("tells when the saved login is gone, does not use the deployment's, and tells again only after a new sign-in", () => {
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", DEPLOYMENT);
    recordProjectLogin(PROJECT, SAVED);
    expect(resolve()).toMatchObject({ auth: { mode: "unavailable", reason: loginNotUsed("gone") } });
    expect(notices().map((item) => item.detail)).toEqual([expect.stringContaining("no longer in the project's home")]);
    resolveAttentionItem(notices()[0].id, "dismissed", "u-admin");
    resolve();
    expect(notices().filter((item) => item.status === "open")).toEqual([]);
    recordProjectLogin(PROJECT, SAVED);
    resolve();
    expect(notices().filter((item) => item.status === "open")).toHaveLength(1);
  });

  describe("the notice", () => {
    const only = () => (expect(notices()).toHaveLength(1), notices()[0]);

    it("is a person's to put away, and one alert of the app's also under another title", () => {
      store(PLANTED);
      resolve();
      expect(only()).toMatchObject({ personOnly: true, key: STORED_LOGIN_KEY });
      expect(resolveAttentionItem(only().id, "dismissed", "u-operator")).toBeUndefined();
      expect(only().status).toBe("open");
    });

    it("is not closed by the notices' check that a Claude call of the project worked, and is on the user's list", async () => {
      store(PLANTED);
      resolve();
      const run = { id: "pr-worked" } as never;
      await runNoticeChecks({ claudeAnswered: () => run, secrets: () => [], hostHealth: async () => ({ ok: true }) as never });
      expect(only().status).toBe("open");
      expect(userActionOf(only())).toContain("sign it in to Claude again");
    });

    it("is closed by the app once somebody has signed in and a call uses that login, and not before", () => {
      store(PLANTED);
      resolve();
      recordProjectLogin(PROJECT, SAVED);
      expect(only().status).toBe("open");
      store(SAVED);
      const other = createAttentionItem({ projectId: PROJECT, severity: "info", title: "Another", detail: "d", key: "other/alert" }).item;
      resolve();
      expect(only()).toMatchObject({ status: "acknowledged" });
      expect(only().acknowledgedByUserId).toBeUndefined();
      expect(getAttentionItem(other.id)!.status).toBe("open");
    });

    it("stays for a person when the file is only as it was again, or gone: something else changed it", () => {
      store(SAVED);
      recordProjectLogin(PROJECT, SAVED);
      resolve();
      store(PLANTED);
      resolve();
      store(SAVED);
      expect(resolve().auth.mode).toBe("cli_login");
      expect(resolve().auth.mode).toBe("cli_login");
      expect(only().status).toBe("open");
    });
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
