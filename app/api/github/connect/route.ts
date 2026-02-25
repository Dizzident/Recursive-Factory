import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import { createGithubConnectStart } from "@/lib/github";
import { getLogger } from "@/lib/logging/logger";
import { logRequestEnd, logRequestStart } from "@/lib/logging/request-log";
import { listGithubOrganizationsForUser } from "@/lib/mock-db";

const logger = getLogger("api.github.connect");

export async function POST(request: Request) {
  const requestLog = logRequestStart(logger, { route: "/api/github/connect", method: "POST" });
  const user = await getSessionUser();
  if (!user) {
    logRequestEnd(logger, requestLog, 401);
    return NextResponse.json({ error: "unauthorized", error_description: "Login is required." }, { status: 401 });
  }

  let nextPath = "/projects?modal=createProjectModal";
  try {
    const body = (await request.json()) as { nextPath?: unknown };
    if (typeof body.nextPath === "string" && body.nextPath.trim()) {
      nextPath = body.nextPath.trim();
    }
  } catch {
    // Optional JSON body.
  }

  const start = createGithubConnectStart({
    userId: user.id,
    nextPath
  });
  if (!start.ok) {
    logRequestEnd(logger, requestLog, 500, { userId: user.id, error: start.error });
    return NextResponse.json(
      {
        error: start.error,
        error_description: start.errorDescription
      },
      { status: 500 }
    );
  }

  logRequestEnd(logger, requestLog, 200, { userId: user.id });
  return NextResponse.json({ authorizeUrl: start.authorizeUrl });
}

export async function GET() {
  const requestLog = logRequestStart(logger, { route: "/api/github/connect", method: "GET" });
  const user = await getSessionUser();
  if (!user) {
    logRequestEnd(logger, requestLog, 401);
    return NextResponse.json({ error: "unauthorized", error_description: "Login is required." }, { status: 401 });
  }

  logRequestEnd(logger, requestLog, 200, { userId: user.id });
  return NextResponse.json({
    organizations: listGithubOrganizationsForUser(user.id)
  });
}
