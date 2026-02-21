import { NextResponse } from "next/server";

import { getSessionUser } from "@/lib/auth";
import { createAuthorizationCode, validateAuthorizeRequest } from "@/lib/oauth";

function appendQuery(url: URL, key: string, value: string | null): void {
  if (value) {
    url.searchParams.set(key, value);
  }
}

export async function GET(request: Request) {
  const url = new URL(request.url);
  const responseType = url.searchParams.get("response_type");
  const clientId = url.searchParams.get("client_id");
  const redirectUri = url.searchParams.get("redirect_uri");
  const scope = url.searchParams.get("scope");
  const state = url.searchParams.get("state");
  const codeChallenge = url.searchParams.get("code_challenge");
  const codeChallengeMethod = url.searchParams.get("code_challenge_method");

  const validation = validateAuthorizeRequest({
    responseType,
    clientId,
    redirectUri,
    scope,
    codeChallenge,
    codeChallengeMethod
  });

  if (!validation.ok) {
    return NextResponse.json(
      {
        error: validation.error,
        error_description: validation.errorDescription
      },
      { status: validation.status }
    );
  }

  const user = await getSessionUser();
  if (!user) {
    const nextPath = `${url.pathname}${url.search}`;
    const loginUrl = new URL(`/login?next=${encodeURIComponent(nextPath)}`, url.origin);
    return NextResponse.redirect(loginUrl);
  }

  const code = createAuthorizationCode({
    clientId: validation.value.client.id,
    userId: user.id,
    redirectUri: validation.value.redirectUri,
    scopes: validation.value.scopes,
    codeChallenge: codeChallenge ?? undefined,
    codeChallengeMethod: codeChallengeMethod === "S256" ? "S256" : codeChallengeMethod === "plain" ? "plain" : undefined
  });

  const redirectTarget = new URL(validation.value.redirectUri);
  appendQuery(redirectTarget, "code", code);
  appendQuery(redirectTarget, "state", state);
  return NextResponse.redirect(redirectTarget);
}
