import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import { consumeGithubConnectState, exchangeGithubCodeForToken, fetchGithubAccounts } from "@/lib/github";
import { getLogger } from "@/lib/logging/logger";
import { logRequestEnd, logRequestStart } from "@/lib/logging/request-log";
import { connectGithubForUser } from "@/lib/mock-db";

function redirectWithError(requestUrl: string, nextPath: string, error: string): NextResponse {
  const url = new URL(nextPath, requestUrl);
  url.searchParams.set("error", error);
  url.searchParams.set("modal", "createProjectModal");
  return NextResponse.redirect(url);
}
const logger = getLogger("api.github.callback");

export async function GET(request: Request) {
  const requestLog = logRequestStart(logger, { route: "/api/github/callback", method: "GET" });
  const url = new URL(request.url);
  const state = url.searchParams.get("state") || "";
  const code = url.searchParams.get("code") || "";
  const oauthError = url.searchParams.get("error");

  if (!state) {
    logRequestEnd(logger, requestLog, 302, { reason: "github_state_missing" });
    return redirectWithError(request.url, "/projects", "github_state_missing");
  }
  const pending = consumeGithubConnectState(state);
  if (!pending) {
    logRequestEnd(logger, requestLog, 302, { reason: "github_state_invalid" });
    return redirectWithError(request.url, "/projects", "github_state_invalid");
  }
  if (oauthError) {
    logRequestEnd(logger, requestLog, 302, { userId: pending.userId, reason: "github_authorization_denied" });
    return redirectWithError(request.url, pending.nextPath, "github_authorization_denied");
  }
  if (!code) {
    logRequestEnd(logger, requestLog, 302, { userId: pending.userId, reason: "github_code_missing" });
    return redirectWithError(request.url, pending.nextPath, "github_code_missing");
  }

  const user = await getSessionUser();
  if (!user || user.id !== pending.userId) {
    logRequestEnd(logger, requestLog, 302, { reason: "github_session_mismatch", expectedUserId: pending.userId, userId: user?.id });
    return redirectWithError(request.url, pending.nextPath, "github_session_mismatch");
  }

  const tokenResult = await exchangeGithubCodeForToken({ code });
  if (!tokenResult.ok) {
    logRequestEnd(logger, requestLog, 302, { userId: user.id, reason: "github_token_exchange_failed" });
    return redirectWithError(request.url, pending.nextPath, "github_token_exchange_failed");
  }

  // The personal account is listed first so users without organizations can still create and import projects.
  const organizations = await fetchGithubAccounts(tokenResult.accessToken);
  if (organizations.length === 0) {
    logRequestEnd(logger, requestLog, 302, { userId: user.id, reason: "github_no_orgs" });
    return redirectWithError(request.url, pending.nextPath, "github_no_orgs");
  }
  connectGithubForUser({
    userId: pending.userId,
    accessToken: tokenResult.accessToken,
    scopes: tokenResult.scopes,
    organizations
  });

  const nextUrl = new URL(pending.nextPath, request.url);
  nextUrl.searchParams.set("githubConnected", "1");
  if (organizations[0]) {
    nextUrl.searchParams.set("githubOrg", organizations[0]);
  }
  logRequestEnd(logger, requestLog, 302, { userId: user.id, organizations: organizations.length });
  return NextResponse.redirect(nextUrl);
}
