import { NextResponse } from "next/server";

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

export async function GET(request: Request) {
  const token = extractBearerToken(request.headers.get("authorization"));
  if (!token) {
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
    return NextResponse.json(
      {
        error: "invalid_token",
        error_description: "Token is invalid or expired."
      },
      { status: 401 }
    );
  }

  return NextResponse.json({
    sub: user.id,
    username: user.username,
    email: user.email,
    role: user.role,
    scope: user.scopes.join(" ")
  });
}
