import { NextResponse } from "next/server";

import { getLogger } from "@/lib/logging/logger";
import { logRequestEnd, logRequestStart } from "@/lib/logging/request-log";
import { introspectAccessToken } from "@/lib/oauth";

const logger = getLogger("api.oauth.introspect");

export async function POST(request: Request) {
  const requestLog = logRequestStart(logger, { route: "/api/oauth/introspect", method: "POST" });
  const formData = await request.formData();
  const token = String(formData.get("token") || "");
  if (!token) {
    logRequestEnd(logger, requestLog, 400, { reason: "missing_token" });
    return NextResponse.json(
      {
        error: "invalid_request",
        error_description: "token is required."
      },
      { status: 400 }
    );
  }

  logRequestEnd(logger, requestLog, 200);
  return NextResponse.json(introspectAccessToken(token), {
    headers: {
      "cache-control": "no-store",
      pragma: "no-cache"
    }
  });
}
