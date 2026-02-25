import { NextResponse } from "next/server";

import { getLogger } from "@/lib/logging/logger";
import { logRequestEnd, logRequestStart } from "@/lib/logging/request-log";
import { exchangeAuthorizationCode, refreshAccessToken } from "@/lib/oauth";

function oauthJson(body: Record<string, string | number>, status = 200) {
  return NextResponse.json(body, {
    status,
    headers: {
      "cache-control": "no-store",
      pragma: "no-cache"
    }
  });
}
const logger = getLogger("api.oauth.token");

export async function POST(request: Request) {
  const requestLog = logRequestStart(logger, { route: "/api/oauth/token", method: "POST" });
  const formData = await request.formData();
  const grantType = String(formData.get("grant_type") || "");
  const clientId = String(formData.get("client_id") || "");
  const clientSecretRaw = String(formData.get("client_secret") || "");
  const clientSecret = clientSecretRaw || undefined;

  if (!grantType || !clientId) {
    logRequestEnd(logger, requestLog, 400, { reason: "missing_grant_or_client" });
    return oauthJson(
      {
        error: "invalid_request",
        error_description: "grant_type and client_id are required."
      },
      400
    );
  }

  if (grantType === "authorization_code") {
    const code = String(formData.get("code") || "");
    const redirectUri = String(formData.get("redirect_uri") || "");
    const codeVerifierRaw = String(formData.get("code_verifier") || "");

    if (!code || !redirectUri) {
      logRequestEnd(logger, requestLog, 400, { clientId, grantType, reason: "missing_code_or_redirect_uri" });
      return oauthJson(
        {
          error: "invalid_request",
          error_description: "code and redirect_uri are required for authorization_code grant."
        },
        400
      );
    }

    const result = exchangeAuthorizationCode({
      clientId,
      clientSecret,
      code,
      redirectUri,
      codeVerifier: codeVerifierRaw || undefined
    });

    if (!result.ok) {
      logRequestEnd(logger, requestLog, result.status, { clientId, grantType, error: result.error });
      return oauthJson(
        {
          error: result.error,
          error_description: result.errorDescription
        },
        result.status
      );
    }

    logRequestEnd(logger, requestLog, 200, { clientId, grantType });
    return oauthJson({
      access_token: result.value.accessToken,
      token_type: result.value.tokenType,
      expires_in: result.value.expiresIn,
      refresh_token: result.value.refreshToken,
      scope: result.value.scope
    });
  }

  if (grantType === "refresh_token") {
    const refreshToken = String(formData.get("refresh_token") || "");
    if (!refreshToken) {
      logRequestEnd(logger, requestLog, 400, { clientId, grantType, reason: "missing_refresh_token" });
      return oauthJson(
        {
          error: "invalid_request",
          error_description: "refresh_token is required for refresh_token grant."
        },
        400
      );
    }

    const result = refreshAccessToken({
      clientId,
      clientSecret,
      refreshToken
    });

    if (!result.ok) {
      logRequestEnd(logger, requestLog, result.status, { clientId, grantType, error: result.error });
      return oauthJson(
        {
          error: result.error,
          error_description: result.errorDescription
        },
        result.status
      );
    }

    logRequestEnd(logger, requestLog, 200, { clientId, grantType });
    return oauthJson({
      access_token: result.value.accessToken,
      token_type: result.value.tokenType,
      expires_in: result.value.expiresIn,
      refresh_token: result.value.refreshToken,
      scope: result.value.scope
    });
  }

  logRequestEnd(logger, requestLog, 400, { clientId, grantType, reason: "unsupported_grant_type" });
  return oauthJson(
    {
      error: "unsupported_grant_type",
      error_description: "Supported grants: authorization_code, refresh_token."
    },
    400
  );
}
