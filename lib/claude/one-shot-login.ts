// Which Claude login an app-made one-shot call runs on. A login decides whose account pays and which organisation's
// managed settings the CLI applies, so no agent may choose it. Two exceptions are left (docs/security/threat-model.md, gap
// 95 (c)): a login stored before there were records can be deleted, and a sign-in can be interfered with. A project's own stored login comes before the
// deployment's, as it does for sessions. It is a file the project's agents can write, so it counts only when it is the
// one the app saved itself, which the app recognises by a keyed fingerprint in its database. Where one is stored that the
// app does not recognise, or the one it saved is gone, the call is refused and the project gets a notice: moving to the
// deployment's login would let an agent choose who pays, and bring that login into a process of the project's user. The
// deployment's is used only in a project without a stored login and without a record of one.
import { timingSafeEqual } from "node:crypto";

import { hasEnvironmentLogin, withoutLogins } from "@/lib/claude/one-shot-isolation";
import { hasStoredClaudeOAuthToken, readProjectClaudeOAuthToken } from "@/lib/claude/oauth-token-store";
import type { ClaudeRuntimeAuthInfo } from "@/lib/claude/types";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { closeKeyedAlert, createAttentionItem, readMetadataValue, writeMetadataValue } from "@/lib/mock-db";
import { withProjectEnv } from "@/lib/project-user-runtime";
import type { ProjectUnixIdentity } from "@/lib/project-user-runtime";
import { keyedFingerprint } from "@/lib/security/secrets";

const logger = getLogger("claude.one-shot-login");

const HOW_TO_FIX = "Sign in again on the project's Claude Login page";
const NOT_USED = {
  no_record: "Something is stored as the Claude login in this project's home that the app has no record of saving: a login from before the app kept such records, or one that something else put there.",
  changed: "The Claude login stored in this project's home is not the one the app saved.",
  gone: "The Claude login the app saved for this project is no longer in the project's home, or cannot be read there."
};
type NotUsed = keyof typeof NOT_USED;
export const LOGIN_MISSING = `The app has no Claude login for its own calls in this project. ${HOW_TO_FIX}, or set CLAUDE_CODE_OAUTH_TOKEN for the app.`;
export const loginNotUsed = (why: NotUsed) => `${NOT_USED[why]} An agent can change that file, so the app's own calls do not run until somebody has signed in again. ${HOW_TO_FIX}.`;

export const projectLoginKey = (projectId: string) => `claude_login:${projectId}`;
/** The reason the project was last told about, so that it is told once. */
const noticeKey = (projectId: string) => `claude_login_notice:${projectId}`;
/** In place of a reason: somebody signed in, and no call has run on that login yet. */
const SIGNED_IN = "signed_in";
/**
 * Not the notices' `claude/login` (lib/notices/checks.ts), which the app closes once a Claude call of the project worked:
 * this one stays for a person until somebody has signed in. The user's list still gives it the advice for `claude/login`.
 */
export const STORED_LOGIN_KEY = "claude/login/stored";
const ALERT_KEY = STORED_LOGIN_KEY;

/** Bound to the project, so a token saved for one project is not accepted in the home of another. */
const fingerprint = (projectId: string, token: string) => keyedFingerprint("project-claude-login", `${projectId}\0${token}`);

/** Called when the login page has saved a token. Only its fingerprint is kept, which is no use without the app's key. */
export function recordProjectLogin(projectId: string, token: string): void {
  writeMetadataValue(projectLoginKey(projectId), fingerprint(projectId, token.trim()));
  writeMetadataValue(noticeKey(projectId), SIGNED_IN);
}

export function forgetProjectLogin(projectId: string): void {
  writeMetadataValue(projectLoginKey(projectId), "");
  writeMetadataValue(noticeKey(projectId), "");
}

/** The stored token when it is the one the app saved; otherwise why the call is refused, or no reason when there is neither a file nor a record. */
function storedLogin(projectId: string, identity: ProjectUnixIdentity): { token: string } | { why?: NotUsed } {
  // Read once: what is compared is what is used, whatever happens to the file afterwards.
  const token = readProjectClaudeOAuthToken(identity);
  const saved = Buffer.from(readMetadataValue(projectLoginKey(projectId)) ?? "");
  if (!token) return saved.length ? { why: "gone" } : hasStoredClaudeOAuthToken(identity.homeDir) ? { why: "no_record" } : {};
  if (!saved.length) return { why: "no_record" };
  const found = Buffer.from(fingerprint(projectId, token));
  return saved.length === found.length && timingSafeEqual(saved, found) ? { token } : { why: "changed" };
}

/**
 * One notice a project while its calls are refused, told again only for another reason or once a call could run in between.
 * It is closed when somebody has signed in and that login is the one in use. When only the file is as it was again, it
 * stays for a person: something else changed it.
 */
function tellOnce(projectId: string, why: NotUsed | undefined): void {
  try {
    const told = readMetadataValue(noticeKey(projectId)) ?? "";
    if (!why) {
      if (told === SIGNED_IN) closeKeyedAlert(projectId, ALERT_KEY);
      if (told) writeMetadataValue(noticeKey(projectId), "");
      return;
    }
    logger.warn("one-shot call refused: the stored Claude login is not the one the app saved", { projectId, reason: why });
    if (told === why) return;
    createAttentionItem({
      projectId,
      severity: "critical",
      key: ALERT_KEY,
      personOnly: true,
      title: "Plans, reviews and playbook runs are stopped: the project's Claude login is not the one the app saved",
      detail: `${NOT_USED[why]} An agent can change that file, so the app does not use it, and it does not move the calls to the deployment's login either. Plans, reviews and playbook runs of this project do not run until this is fixed.`,
      recommendation: `${HOW_TO_FIX}.${why === "no_record" ? " If the project never had a login of its own, have the file .claude/.claude_code_oauth_token removed from its home instead: its calls then run on the deployment's login again." : ""} Signing in does not help while the app is set to another sign-in command (RF_CLAUDE_LOGIN_COMMAND). If nobody expected this, look at what the project's agents did in its home.`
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
  const { why, ...login } = chooseLogin(projectId, identity);
  tellOnce(projectId, why);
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

function chooseLogin(projectId: string, identity: ProjectUnixIdentity): CallLogin & { why?: NotUsed } {
  const env = withProjectEnv(projectId, undefined, { storedLogin: false });
  const stored = storedLogin(projectId, identity);
  if ("token" in stored) {
    // A process of the project's user can read the environment of a call, so the deployment's login stays out of one
    // that does not use it.
    return { env: { ...withoutLogins(env), CLAUDE_CODE_OAUTH_TOKEN: stored.token }, auth: { mode: "cli_login" } };
  }
  if (stored.why) return { env: withoutLogins(env), why: stored.why, auth: { mode: "unavailable", reason: loginNotUsed(stored.why) } };
  if (hasEnvironmentLogin(env)) return { env, auth: { mode: env.CLAUDE_CODE_OAUTH_TOKEN ? "cli_login" : "api_key" } };
  return { env, auth: { mode: "unavailable", reason: LOGIN_MISSING } };
}
