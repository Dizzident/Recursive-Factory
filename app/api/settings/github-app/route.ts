import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import { getLogger } from "@/lib/logging/logger";
import { logRequestEnd, logRequestStart } from "@/lib/logging/request-log";
import { getGithubAppSettingsSummary, upsertGithubAppCredentials } from "@/lib/mock-db";

interface GithubSettingsBody {
  clientId?: unknown;
  clientSecret?: unknown;
  callbackUrl?: unknown;
}
const logger = getLogger("api.settings.github-app");

export async function GET() {
  const requestLog = logRequestStart(logger, { route: "/api/settings/github-app", method: "GET" });
  const user = await getSessionUser();
  if (!user) {
    logRequestEnd(logger, requestLog, 401);
    return NextResponse.json({ error: "unauthorized", error_description: "Login is required." }, { status: 401 });
  }

  logRequestEnd(logger, requestLog, 200, { userId: user.id });
  return NextResponse.json(getGithubAppSettingsSummary());
}

export async function PUT(request: Request) {
  const requestLog = logRequestStart(logger, { route: "/api/settings/github-app", method: "PUT" });
  const user = await getSessionUser();
  if (!user) {
    logRequestEnd(logger, requestLog, 401);
    return NextResponse.json({ error: "unauthorized", error_description: "Login is required." }, { status: 401 });
  }
  if (user.role !== "admin" && user.role !== "power_user") {
    logRequestEnd(logger, requestLog, 403, { userId: user.id });
    return NextResponse.json({ error: "forbidden", error_description: "Insufficient role." }, { status: 403 });
  }

  let body: GithubSettingsBody;
  try {
    body = (await request.json()) as GithubSettingsBody;
  } catch {
    logRequestEnd(logger, requestLog, 400, { userId: user.id, reason: "invalid_json" });
    return NextResponse.json({ error: "invalid_json", error_description: "Request body must be valid JSON." }, { status: 400 });
  }

  const clientId = typeof body.clientId === "string" ? body.clientId.trim() : "";
  const clientSecret = typeof body.clientSecret === "string" ? body.clientSecret.trim() : "";
  const callbackUrl = typeof body.callbackUrl === "string" ? body.callbackUrl.trim() : "";

  if (!clientId || !clientSecret || !callbackUrl) {
    logRequestEnd(logger, requestLog, 400, { userId: user.id, reason: "invalid_request" });
    return NextResponse.json({ error: "invalid_request", error_description: "clientId, clientSecret, and callbackUrl are required." }, { status: 400 });
  }

  try {
    const callback = new URL(callbackUrl);
    if (!["http:", "https:"].includes(callback.protocol)) {
      throw new Error("invalid protocol");
    }
  } catch {
    logRequestEnd(logger, requestLog, 400, { userId: user.id, reason: "invalid_callback_url" });
    return NextResponse.json({ error: "invalid_request", error_description: "callbackUrl must be a valid http(s) URL." }, { status: 400 });
  }

  upsertGithubAppCredentials({ clientId, clientSecret, callbackUrl });
  logRequestEnd(logger, requestLog, 200, { userId: user.id });
  return NextResponse.json(getGithubAppSettingsSummary());
}
