import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import { createGithubConnectStart } from "@/lib/github";
import { getLogger } from "@/lib/logging/logger";
import { logRequestEnd, logRequestStart } from "@/lib/logging/request-log";

const logger = getLogger("api.github.connect.start");

export async function GET(request: Request) {
  const requestLog = logRequestStart(logger, { route: "/api/github/connect/start", method: "GET" });
  const user = await getSessionUser();
  const url = new URL(request.url);
  const nextPath = url.searchParams.get("next") || "/projects?modal=createProjectModal";

  if (!user) {
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("next", `/api/github/connect/start?next=${encodeURIComponent(nextPath)}`);
    logRequestEnd(logger, requestLog, 302, { reason: "redirect_login" });
    return NextResponse.redirect(loginUrl);
  }

  const start = createGithubConnectStart({
    userId: user.id,
    nextPath
  });
  if (!start.ok) {
    const nextUrl = new URL(nextPath, request.url);
    nextUrl.searchParams.set("error", "github_config_missing");
    nextUrl.searchParams.set("modal", "createProjectModal");
    logRequestEnd(logger, requestLog, 302, { userId: user.id, reason: "github_config_missing" });
    return NextResponse.redirect(nextUrl);
  }

  logRequestEnd(logger, requestLog, 302, { userId: user.id, redirect: "authorize" });
  return NextResponse.redirect(start.authorizeUrl);
}
