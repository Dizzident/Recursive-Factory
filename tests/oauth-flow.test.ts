import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";

import { listUsers } from "@/lib/mock-db";
import {
  createAuthorizationCode,
  exchangeAuthorizationCode,
  refreshAccessToken,
  resetOAuthStateForTests,
  validateAuthorizeRequest
} from "@/lib/oauth";

function toS256(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

describe("internal oauth flow", () => {
  afterEach(() => {
    resetOAuthStateForTests();
  });

  it("issues tokens for authorization code flow with PKCE", () => {
    const validation = validateAuthorizeRequest({
      responseType: "code",
      clientId: "recursive-factory-web",
      redirectUri: "http://localhost:3000/auth/callback",
      scope: "projects:read sessions:read",
      codeChallenge: toS256("pkce-verifier"),
      codeChallengeMethod: "S256"
    });
    expect(validation.ok).toBe(true);
    if (!validation.ok) {
      return;
    }

    const admin = listUsers().find((user) => user.username === "admin");
    expect(admin).toBeTruthy();
    if (!admin) {
      return;
    }

    const code = createAuthorizationCode({
      clientId: validation.value.client.id,
      userId: admin.id,
      redirectUri: validation.value.redirectUri,
      scopes: validation.value.scopes,
      codeChallenge: toS256("pkce-verifier"),
      codeChallengeMethod: "S256"
    });

    const tokenResult = exchangeAuthorizationCode({
      clientId: "recursive-factory-web",
      code,
      redirectUri: "http://localhost:3000/auth/callback",
      codeVerifier: "pkce-verifier"
    });

    expect(tokenResult.ok).toBe(true);
    if (!tokenResult.ok) {
      return;
    }

    expect(tokenResult.value.tokenType).toBe("Bearer");
    expect(tokenResult.value.accessToken).toBeTruthy();
    expect(tokenResult.value.refreshToken).toBeTruthy();

    const reusedCode = exchangeAuthorizationCode({
      clientId: "recursive-factory-web",
      code,
      redirectUri: "http://localhost:3000/auth/callback",
      codeVerifier: "pkce-verifier"
    });
    expect(reusedCode.ok).toBe(false);
  });

  it("rotates refresh token and rejects invalid PKCE verifier", () => {
    const admin = listUsers().find((user) => user.username === "admin");
    expect(admin).toBeTruthy();
    if (!admin) {
      return;
    }

    const code = createAuthorizationCode({
      clientId: "recursive-factory-web",
      userId: admin.id,
      redirectUri: "http://localhost:3000/auth/callback",
      scopes: ["projects:read"],
      codeChallenge: toS256("correct-verifier"),
      codeChallengeMethod: "S256"
    });

    const badVerifier = exchangeAuthorizationCode({
      clientId: "recursive-factory-web",
      code,
      redirectUri: "http://localhost:3000/auth/callback",
      codeVerifier: "wrong-verifier"
    });
    expect(badVerifier.ok).toBe(false);

    const freshCode = createAuthorizationCode({
      clientId: "recursive-factory-web",
      userId: admin.id,
      redirectUri: "http://localhost:3000/auth/callback",
      scopes: ["projects:read"],
      codeChallenge: toS256("correct-verifier"),
      codeChallengeMethod: "S256"
    });
    const tokenResult = exchangeAuthorizationCode({
      clientId: "recursive-factory-web",
      code: freshCode,
      redirectUri: "http://localhost:3000/auth/callback",
      codeVerifier: "correct-verifier"
    });
    expect(tokenResult.ok).toBe(true);
    if (!tokenResult.ok) {
      return;
    }

    const refreshResult = refreshAccessToken({
      clientId: "recursive-factory-web",
      refreshToken: tokenResult.value.refreshToken
    });
    expect(refreshResult.ok).toBe(true);
    if (!refreshResult.ok) {
      return;
    }
    expect(refreshResult.value.refreshToken).not.toBe(tokenResult.value.refreshToken);

    const reuseOldRefresh = refreshAccessToken({
      clientId: "recursive-factory-web",
      refreshToken: tokenResult.value.refreshToken
    });
    expect(reuseOldRefresh.ok).toBe(false);
  });
});
