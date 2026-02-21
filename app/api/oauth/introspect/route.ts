import { NextResponse } from "next/server";

import { introspectAccessToken } from "@/lib/oauth";

export async function POST(request: Request) {
  const formData = await request.formData();
  const token = String(formData.get("token") || "");
  if (!token) {
    return NextResponse.json(
      {
        error: "invalid_request",
        error_description: "token is required."
      },
      { status: 400 }
    );
  }

  return NextResponse.json(introspectAccessToken(token), {
    headers: {
      "cache-control": "no-store",
      pragma: "no-cache"
    }
  });
}
