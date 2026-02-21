import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import { getGithubAppSettingsSummary, upsertGithubAppCredentials } from "@/lib/mock-db";

interface GithubSettingsBody {
  clientId?: unknown;
  clientSecret?: unknown;
  callbackUrl?: unknown;
}

export async function GET() {
  const user = await getSessionUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized", error_description: "Login is required." }, { status: 401 });
  }

  return NextResponse.json(getGithubAppSettingsSummary());
}

export async function PUT(request: Request) {
  const user = await getSessionUser();
  if (!user) {
    return NextResponse.json({ error: "unauthorized", error_description: "Login is required." }, { status: 401 });
  }
  if (user.role !== "admin" && user.role !== "power_user") {
    return NextResponse.json({ error: "forbidden", error_description: "Insufficient role." }, { status: 403 });
  }

  let body: GithubSettingsBody;
  try {
    body = (await request.json()) as GithubSettingsBody;
  } catch {
    return NextResponse.json({ error: "invalid_json", error_description: "Request body must be valid JSON." }, { status: 400 });
  }

  const clientId = typeof body.clientId === "string" ? body.clientId.trim() : "";
  const clientSecret = typeof body.clientSecret === "string" ? body.clientSecret.trim() : "";
  const callbackUrl = typeof body.callbackUrl === "string" ? body.callbackUrl.trim() : "";

  if (!clientId || !clientSecret || !callbackUrl) {
    return NextResponse.json({ error: "invalid_request", error_description: "clientId, clientSecret, and callbackUrl are required." }, { status: 400 });
  }

  try {
    const callback = new URL(callbackUrl);
    if (!["http:", "https:"].includes(callback.protocol)) {
      throw new Error("invalid protocol");
    }
  } catch {
    return NextResponse.json({ error: "invalid_request", error_description: "callbackUrl must be a valid http(s) URL." }, { status: 400 });
  }

  upsertGithubAppCredentials({ clientId, clientSecret, callbackUrl });
  return NextResponse.json(getGithubAppSettingsSummary());
}
