// Which Claude login an app-made one-shot call runs on. A login decides whose account pays and which organisation's
// managed settings the CLI applies, so no agent may choose it. A project's own stored login comes before the
// deployment's, as it does for sessions. It is a file the project's agents can write, so it counts only when it is the
// one the app saved itself, which the app recognises by a keyed fingerprint in its database. Any other one is never
// used: the call runs on the deployment's login, or not at all, and the project gets a notice.
import { timingSafeEqual } from "node:crypto";

import { hasEnvironmentLogin, withoutLogins } from "@/lib/claude/one-shot-isolation";
import { readProjectClaudeOAuthToken } from "@/lib/claude/oauth-token-store";
import type { ClaudeRuntimeAuthInfo } from "@/lib/claude/types";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { createAttentionItem, readMetadataValue, writeMetadataValue } from "@/lib/mock-db";
import { withProjectEnv } from "@/lib/project-user-runtime";
import type { ProjectUnixIdentity } from "@/lib/project-user-runtime";
import { keyedFingerprint } from "@/lib/security/secrets";

const logger = getLogger("claude.one-shot-login");

const HOW_TO_FIX = "Sign in again on the project's Claude Login page";
const NOT_USED = {
  no_record: "The Claude login stored in this project's home was saved before the app kept a record of the logins it saves, or was not saved by the app.",
  changed: "The Claude login stored in this project's home is not the one the app saved.",
  gone: "The Claude login the app saved for this project is no longer in the project's home, or cannot be read there."
};
type NotUsed = keyof typeof NOT_USED;
export const LOGIN_MISSING = `The app has no Claude login for its own calls in this project. ${HOW_TO_FIX}, or set CLAUDE_CODE_OAUTH_TOKEN for the app.`;
export const loginNotUsed = (why: NotUsed) => `${NOT_USED[why]} An agent can write that file, so it is not used for the app's own calls. ${HOW_TO_FIX}, or set CLAUDE_CODE_OAUTH_TOKEN for the app.`;

export const projectLoginKey = (projectId: string) => `claude_login:${projectId}`;
/** The reason the project was last told about, so that it is told once. */
const noticeKey = (projectId: string) => `claude_login_notice:${projectId}`;

/** Bound to the project, so a token saved for one project is not accepted in the home of another. */
const fingerprint = (projectId: string, token: string) => keyedFingerprint("project-claude-login", `${projectId}\0${token}`);

/** Called when the login page has saved a token. Only its fingerprint is kept, which is no use without the app's key. */
export function recordProjectLogin(projectId: string, token: string): void {
  writeMetadataValue(projectLoginKey(projectId), fingerprint(projectId, token.trim()));
  writeMetadataValue(noticeKey(projectId), "");
}

export function forgetProjectLogin(projectId: string): void {
  writeMetadataValue(projectLoginKey(projectId), "");
  writeMetadataValue(noticeKey(projectId), "");
}

/** The stored token when it is the one the app saved; otherwise why it is not used, or undefined when there never was one. */
function storedLogin(projectId: string, identity: ProjectUnixIdentity): { token: string } | { why?: NotUsed } {
  // Read once: what is compared is what is used, whatever happens to the file afterwards.
  const token = readProjectClaudeOAuthToken(identity);
  const saved = Buffer.from(readMetadataValue(projectLoginKey(projectId)) ?? "");
  if (!token) return saved.length ? { why: "gone" } : {};
  if (!saved.length) return { why: "no_record" };
  const found = Buffer.from(fingerprint(projectId, token));
  return saved.length === found.length && timingSafeEqual(saved, found) ? { token } : { why: "changed" };
}

/** One notice a project, told again only for another reason or after a new sign-in. It never stops the call. */
function tellOnce(projectId: string, why: NotUsed, deployment: boolean): void {
  logger.warn("stored Claude login not used", { projectId, reason: why, deploymentLogin: deployment });
  try {
    if (readMetadataValue(noticeKey(projectId)) === why) return;
    createAttentionItem({
      projectId,
      severity: "warning",
      key: "claude-login",
      title: "The project's own Claude login is not used for the app's calls",
      detail: `${NOT_USED[why]} An agent can write that file. ${
        deployment ? "Plans, reviews and playbook runs of this project now run on the deployment's Claude login, and its account pays for them." : "Plans, reviews and playbook runs of this project cannot run, because the deployment has no Claude login either."
      }`,
      recommendation: `${HOW_TO_FIX}. If nobody expected this, look at what the project's agents did in its home.`
    });
    writeMetadataValue(noticeKey(projectId), why);
  } catch (error) {
    logger.error("the notice about the stored Claude login was not raised", { projectId, error: serializeError(error) });
  }
}

interface CallLogin {
  env: NodeJS.ProcessEnv;
  auth: ClaudeRuntimeAuthInfo;
}

/** The environment and login of one call. The CLI is not asked: its answer would not change what happens. */
export function resolveOneShotLogin(projectId: string, identity: ProjectUnixIdentity): CallLogin {
  const { why, deployment, ...login } = chooseLogin(projectId, identity);
  if (why) tellOnce(projectId, why, deployment);
  return login;
}

/**
 * Tells whether a call made now would run on the same login and with the same environment as another one; its private home
 * and the variables that isolate every call are left out. The login is one of the variables. Undefined when it could not run. Keyed, so it gives no secret away.
 */
export function oneShotCallFingerprint(projectId: string, identity: ProjectUnixIdentity): string | undefined {
  const { env, auth } = chooseLogin(projectId, identity);
  if (auth.mode === "unavailable") return undefined;
  return keyedFingerprint("one-shot-call", JSON.stringify(Object.entries(env).sort(([a], [b]) => (a < b ? -1 : 1))));
}

function chooseLogin(projectId: string, identity: ProjectUnixIdentity): CallLogin & { why?: NotUsed; deployment: boolean } {
  const env = withProjectEnv(projectId, undefined, { storedLogin: false });
  const deployment = hasEnvironmentLogin(env);
  const stored = storedLogin(projectId, identity);
  if ("token" in stored) {
    // A process of the project's user can read the environment of a call, so the deployment's login stays out of one
    // that does not use it.
    return { env: { ...withoutLogins(env), CLAUDE_CODE_OAUTH_TOKEN: stored.token }, auth: { mode: "cli_login" }, deployment };
  }
  const { why } = stored;
  if (deployment) return { env, auth: { mode: env.CLAUDE_CODE_OAUTH_TOKEN ? "cli_login" : "api_key" }, why, deployment };
  return { env, why, deployment, auth: { mode: "unavailable", reason: stored.why ? loginNotUsed(stored.why) : LOGIN_MISSING } };
}
