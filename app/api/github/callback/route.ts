import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import { consumeGithubConnectState, exchangeGithubCodeForToken, fetchGithubOrganizations } from "@/lib/github";
import { connectGithubForUser } from "@/lib/mock-db";

function redirectWithError(requestUrl: string, nextPath: string, error: string): NextResponse {
  const url = new URL(nextPath, requestUrl);
  url.searchParams.set("error", error);
  url.searchParams.set("modal", "createProjectModal");
  return NextResponse.redirect(url);
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const state = url.searchParams.get("state") || "";
  const code = url.searchParams.get("code") || "";
  const oauthError = url.searchParams.get("error");

  if (!state) {
    return redirectWithError(request.url, "/projects", "github_state_missing");
  }
  const pending = consumeGithubConnectState(state);
  if (!pending) {
    return redirectWithError(request.url, "/projects", "github_state_invalid");
  }
  if (oauthError) {
    return redirectWithError(request.url, pending.nextPath, "github_authorization_denied");
  }
  if (!code) {
    return redirectWithError(request.url, pending.nextPath, "github_code_missing");
  }

  const user = await getSessionUser();
  if (!user || user.id !== pending.userId) {
    return redirectWithError(request.url, pending.nextPath, "github_session_mismatch");
  }

  const tokenResult = await exchangeGithubCodeForToken({ code });
  if (!tokenResult.ok) {
    return redirectWithError(request.url, pending.nextPath, "github_token_exchange_failed");
  }

  const organizations = await fetchGithubOrganizations(tokenResult.accessToken);
  if (organizations.length === 0) {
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
  return NextResponse.redirect(nextUrl);
}
