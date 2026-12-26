// Which Claude login an app-made one-shot call runs on. A login decides whose account pays and which organisation's
// managed settings the CLI applies, so no agent may choose it. The deployment's own login comes first. A project's
// stored token is a file its agents can write: it is used only when it is the one the app saved itself, which the app
// recognises by a keyed fingerprint in its database.
import { timingSafeEqual } from "node:crypto";

import { hasEnvironmentLogin } from "@/lib/claude/one-shot-isolation";
import { readProjectClaudeOAuthToken } from "@/lib/claude/oauth-token-store";
import type { ClaudeRuntimeAuthInfo } from "@/lib/claude/types";
import { getLogger } from "@/lib/logging/logger";
import { readMetadataValue, writeMetadataValue } from "@/lib/mock-db";
import { withProjectEnv } from "@/lib/project-user-runtime";
import type { ProjectUnixIdentity } from "@/lib/project-user-runtime";
import { keyedFingerprint } from "@/lib/security/secrets";

const logger = getLogger("claude.one-shot-login");

const HOW_TO_FIX = "Sign in again on the project's Claude Login page, or set CLAUDE_CODE_OAUTH_TOKEN for the app.";
export const LOGIN_MISSING = `The app has no Claude login for its own calls in this project. ${HOW_TO_FIX}`;
export const LOGIN_NOT_OURS = `The Claude login stored in this project's home is not one the app can show it saved itself: it was stored before the app kept a record, or changed since. An agent can write that file, so it is not used. ${HOW_TO_FIX}`;

export const projectLoginKey = (projectId: string) => `claude_login:${projectId}`;

/** Bound to the project, so a token saved for one project is not accepted in the home of another. */
const fingerprint = (projectId: string, token: string) => keyedFingerprint("project-claude-login", `${projectId}\0${token}`);

/** Called when the login page has saved a token. Only its fingerprint is kept, which is no use without the app's key. */
export function recordProjectLogin(projectId: string, token: string): void {
  writeMetadataValue(projectLoginKey(projectId), fingerprint(projectId, token.trim()));
}

export function forgetProjectLogin(projectId: string): void {
  writeMetadataValue(projectLoginKey(projectId), "");
}

/** The environment and login of one call. The CLI is not asked: its answer would not change what happens. */
export function resolveOneShotLogin(projectId: string, identity: ProjectUnixIdentity): { env: NodeJS.ProcessEnv; auth: ClaudeRuntimeAuthInfo } {
  const env = withProjectEnv(projectId, undefined, { storedLogin: false });
  if (hasEnvironmentLogin(env)) {
    return { env, auth: { mode: env.CLAUDE_CODE_OAUTH_TOKEN ? "cli_login" : "api_key" } };
  }
  // Read once: what is compared is what is used, whatever happens to the file afterwards.
  const token = readProjectClaudeOAuthToken(identity);
  if (!token) {
    return { env, auth: { mode: "unavailable", reason: LOGIN_MISSING } };
  }
  const saved = Buffer.from(readMetadataValue(projectLoginKey(projectId)) ?? "");
  const found = Buffer.from(fingerprint(projectId, token));
  if (saved.length !== found.length || !timingSafeEqual(saved, found)) {
    logger.warn("stored Claude login refused", { projectId, reason: saved.length ? "not the one saved" : "no record of saving it" });
    return { env, auth: { mode: "unavailable", reason: LOGIN_NOT_OURS } };
  }
  return { env: { ...env, CLAUDE_CODE_OAUTH_TOKEN: token }, auth: { mode: "cli_login" } };
}
