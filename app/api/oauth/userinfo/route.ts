import { NextResponse } from "next/server";

import { getLogger } from "@/lib/logging/logger";
import { logRequestEnd, logRequestStart } from "@/lib/logging/request-log";
import { getUserFromAccessToken } from "@/lib/oauth";

function extractBearerToken(authHeader: string | null): string | null {
  if (!authHeader) {
    return null;
  }
  const [scheme, token] = authHeader.split(" ");
  if (scheme?.toLowerCase() !== "bearer" || !token) {
    return null;
  }
  return token;
}
const logger = getLogger("api.oauth.userinfo");

export async function GET(request: Request) {
  const requestLog = logRequestStart(logger, { route: "/api/oauth/userinfo", method: "GET" });
  const token = extractBearerToken(request.headers.get("authorization"));
  if (!token) {
    logRequestEnd(logger, requestLog, 401, { reason: "missing_bearer_token" });
    return NextResponse.json(
      {
        error: "invalid_token",
        error_description: "Bearer token is required."
      },
      { status: 401 }
    );
  }

  const user = getUserFromAccessToken(token);
  if (!user) {
    logRequestEnd(logger, requestLog, 401, { reason: "invalid_token" });
    return NextResponse.json(
      {
        error: "invalid_token",
        error_description: "Token is invalid or expired."
      },
      { status: 401 }
    );
  }

  logRequestEnd(logger, requestLog, 200, { userId: user.id });
  return NextResponse.json({
    sub: user.id,
    username: user.username,
    email: user.email,
    role: user.role,
    scope: user.scopes.join(" ")
  });
}
