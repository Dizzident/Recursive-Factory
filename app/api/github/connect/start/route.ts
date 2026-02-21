import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import { createGithubConnectStart } from "@/lib/github";

export async function GET(request: Request) {
  const user = await getSessionUser();
  const url = new URL(request.url);
  const nextPath = url.searchParams.get("next") || "/projects?modal=createProjectModal";

  if (!user) {
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("next", `/api/github/connect/start?next=${encodeURIComponent(nextPath)}`);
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
    return NextResponse.redirect(nextUrl);
  }

  return NextResponse.redirect(start.authorizeUrl);
}
