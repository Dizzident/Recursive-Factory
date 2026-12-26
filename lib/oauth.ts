import { createHash, randomBytes } from "node:crypto";

import { getDb } from "@/lib/db/connection";
import { isNonPersonAccount, listUsers } from "@/lib/mock-db";

export type OAuthErrorCode =
  | "invalid_request"
  | "invalid_client"
  | "invalid_grant"
  | "unauthorized_client"
  | "unsupported_grant_type"
  | "unsupported_response_type"
  | "invalid_scope";

export interface OAuthClient {
  id: string;
  name: string;
  publicClient: boolean;
  clientSecret?: string;
  redirectUris: string[];
  allowedScopes: string[];
  defaultScopes: string[];
}

interface AuthorizationCodeRecord {
  code: string;
  clientId: string;
  userId: string;
  redirectUri: string;
  scopes: string[];
  codeChallenge?: string;
  codeChallengeMethod?: "plain" | "S256";
  expiresAt: number;
  consumed: boolean;
}

interface AccessTokenRecord {
  token: string;
  clientId: string;
  userId: string;
  scopes: string[];
  expiresAt: number;
}

interface RefreshTokenRecord {
  token: string;
  clientId: string;
  userId: string;
  scopes: string[];
  expiresAt: number;
  revoked: boolean;
}

interface OAuthOk<T> {
  ok: true;
  value: T;
}

interface OAuthError {
  ok: false;
  error: OAuthErrorCode;
  errorDescription: string;
  status: number;
}

type OAuthResult<T> = OAuthOk<T> | OAuthError;

export interface OAuthTokenPayload {
  accessToken: string;
  tokenType: "Bearer";
  expiresIn: number;
  refreshToken: string;
  scope: string;
}

const AUTH_CODE_TTL_MS = 1000 * 60 * 5;
const ACCESS_TOKEN_TTL_MS = 1000 * 60 * 60;
const REFRESH_TOKEN_TTL_MS = 1000 * 60 * 60 * 24 * 30;

const oauthClients: OAuthClient[] = [
  {
    id: "recursive-factory-web",
    name: "Recursive Factory Web",
    publicClient: true,
    redirectUris: ["http://localhost:3000/auth/callback", "http://127.0.0.1:3000/auth/callback"],
    allowedScopes: [
      "projects:read",
      "projects:write",
      "sessions:read",
      "sessions:write",
      "admin:read",
      "admin:write",
      "repos:read",
      "repos:write"
    ],
    defaultScopes: ["projects:read", "sessions:read", "repos:read"]
  },
  {
    id: "recursive-factory-cli",
    name: "Recursive Factory CLI",
    publicClient: false,
    clientSecret: "rf-cli-secret",
    redirectUris: ["http://localhost:8787/callback"],
    allowedScopes: ["projects:read", "sessions:read", "sessions:write", "repos:read", "repos:write"],
    defaultScopes: ["projects:read", "sessions:read", "repos:read"]
  }
];

function db() {
  return getDb();
}

function initOAuthSchema(): void {
  db().exec(`
    CREATE TABLE IF NOT EXISTS oauth_records (
      type TEXT NOT NULL,
      id TEXT NOT NULL,
      json TEXT NOT NULL,
      PRIMARY KEY (type, id)
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_records_type ON oauth_records(type);
  `);
}

function putOAuthRecord(type: string, id: string, value: unknown): void {
  db()
    .prepare(`INSERT INTO oauth_records (type, id, json) VALUES (?, ?, ?) ON CONFLICT(type, id) DO UPDATE SET json = excluded.json`)
    .run(type, id, JSON.stringify(value));
}

function getOAuthRecord<T>(type: string, id: string): T | undefined {
  const row = db().prepare("SELECT json FROM oauth_records WHERE type = ? AND id = ?").get(type, id) as { json: string } | undefined;
  return row ? (JSON.parse(row.json) as T) : undefined;
}

function deleteOAuthRecord(type: string, id: string): void {
  db().prepare("DELETE FROM oauth_records WHERE type = ? AND id = ?").run(type, id);
}

function ok<T>(value: T): OAuthOk<T> {
  return { ok: true, value };
}

function err(error: OAuthErrorCode, errorDescription: string, status = 400): OAuthError {
  return {
    ok: false,
    error,
    errorDescription,
    status
  };
}

function randomToken(size = 32): string {
  return randomBytes(size).toString("base64url");
}

function hashCodeVerifier(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

function sanitizeScopes(client: OAuthClient, scopeRaw?: string): OAuthResult<string[]> {
  if (!scopeRaw || !scopeRaw.trim()) {
    return ok(client.defaultScopes);
  }

  const requested = Array.from(new Set(scopeRaw.trim().split(/\s+/)));
  if (requested.length === 0) {
    return ok(client.defaultScopes);
  }

  const invalid = requested.find((scope) => !client.allowedScopes.includes(scope));
  if (invalid) {
    return err("invalid_scope", `Scope not allowed: ${invalid}`);
  }

  return ok(requested);
}

initOAuthSchema();

export function getOAuthClient(clientId: string): OAuthClient | undefined {
  return oauthClients.find((client) => client.id === clientId);
}

export function authenticateOAuthClient(clientId: string, clientSecret?: string): OAuthResult<OAuthClient> {
  const client = getOAuthClient(clientId);
  if (!client) {
    return err("invalid_client", "Unknown client_id.", 401);
  }
  if (!client.publicClient && client.clientSecret !== clientSecret) {
    return err("invalid_client", "Invalid client credentials.", 401);
  }
  return ok(client);
}

export function validateAuthorizeRequest(input: {
  responseType: string | null;
  clientId: string | null;
  redirectUri: string | null;
  scope?: string | null;
  codeChallenge?: string | null;
  codeChallengeMethod?: string | null;
}): OAuthResult<{ client: OAuthClient; redirectUri: string; scopes: string[] }> {
  if (input.responseType !== "code") {
    return err("unsupported_response_type", "Only response_type=code is supported.");
  }
  if (!input.clientId || !input.redirectUri) {
    return err("invalid_request", "Missing client_id or redirect_uri.");
  }

  const client = getOAuthClient(input.clientId);
  if (!client) {
    return err("invalid_client", "Unknown client_id.", 401);
  }
  if (!client.redirectUris.includes(input.redirectUri)) {
    return err("invalid_request", "redirect_uri does not match registered client.");
  }

  if (input.codeChallengeMethod && !["plain", "S256"].includes(input.codeChallengeMethod)) {
    return err("invalid_request", "Unsupported code_challenge_method.");
  }
  if (input.codeChallengeMethod && !input.codeChallenge) {
    return err("invalid_request", "code_challenge is required when code_challenge_method is set.");
  }

  const scopeResult = sanitizeScopes(client, input.scope ?? undefined);
  if (!scopeResult.ok) {
    return scopeResult;
  }

  return ok({
    client,
    redirectUri: input.redirectUri,
    scopes: scopeResult.value
  });
}

export function createAuthorizationCode(input: {
  clientId: string;
  userId: string;
  redirectUri: string;
  scopes: string[];
  codeChallenge?: string;
  codeChallengeMethod?: "plain" | "S256";
}): string {
  const code = randomToken(24);
  putOAuthRecord("authorization_code", code, {
    code,
    clientId: input.clientId,
    userId: input.userId,
    redirectUri: input.redirectUri,
    scopes: input.scopes,
    codeChallenge: input.codeChallenge,
    codeChallengeMethod: input.codeChallengeMethod,
    expiresAt: Date.now() + AUTH_CODE_TTL_MS,
    consumed: false
  } satisfies AuthorizationCodeRecord);
  return code;
}

function mintTokenPair(input: { clientId: string; userId: string; scopes: string[] }): OAuthResult<OAuthTokenPayload> {
  if (isNonPersonAccount(input.userId)) {
    return err("invalid_grant", "Only a person's account can sign in.");
  }
  const accessToken = randomToken();
  const refreshToken = randomToken();

  putOAuthRecord("access_token", accessToken, {
    token: accessToken,
    clientId: input.clientId,
    userId: input.userId,
    scopes: input.scopes,
    expiresAt: Date.now() + ACCESS_TOKEN_TTL_MS
  } satisfies AccessTokenRecord);

  putOAuthRecord("refresh_token", refreshToken, {
    token: refreshToken,
    clientId: input.clientId,
    userId: input.userId,
    scopes: input.scopes,
    expiresAt: Date.now() + REFRESH_TOKEN_TTL_MS,
    revoked: false
  } satisfies RefreshTokenRecord);

  return ok({
    accessToken,
    tokenType: "Bearer",
    expiresIn: Math.floor(ACCESS_TOKEN_TTL_MS / 1000),
    refreshToken,
    scope: input.scopes.join(" ")
  });
}

export function exchangeAuthorizationCode(input: {
  clientId: string;
  clientSecret?: string;
  code: string;
  redirectUri: string;
  codeVerifier?: string;
}): OAuthResult<OAuthTokenPayload> {
  const clientResult = authenticateOAuthClient(input.clientId, input.clientSecret);
  if (!clientResult.ok) {
    return clientResult;
  }

  const codeRecord = getOAuthRecord<AuthorizationCodeRecord>("authorization_code", input.code);
  if (!codeRecord) {
    return err("invalid_grant", "Authorization code not found.");
  }
  if (codeRecord.consumed || codeRecord.expiresAt <= Date.now()) {
    return err("invalid_grant", "Authorization code is expired or already used.");
  }
  if (codeRecord.clientId !== input.clientId) {
    return err("invalid_grant", "Authorization code was not issued for this client.");
  }
  if (codeRecord.redirectUri !== input.redirectUri) {
    return err("invalid_grant", "redirect_uri mismatch.");
  }

  if (codeRecord.codeChallenge) {
    if (!input.codeVerifier) {
      return err("invalid_grant", "code_verifier is required for this code.");
    }
    const method = codeRecord.codeChallengeMethod ?? "plain";
    const computed = method === "S256" ? hashCodeVerifier(input.codeVerifier) : input.codeVerifier;
    if (computed !== codeRecord.codeChallenge) {
      return err("invalid_grant", "Invalid code_verifier.");
    }
  }

  putOAuthRecord("authorization_code", input.code, {
    ...codeRecord,
    consumed: true
  } satisfies AuthorizationCodeRecord);

  return mintTokenPair({
    clientId: input.clientId,
    userId: codeRecord.userId,
    scopes: codeRecord.scopes
  });
}

export function refreshAccessToken(input: {
  clientId: string;
  clientSecret?: string;
  refreshToken: string;
}): OAuthResult<OAuthTokenPayload> {
  const clientResult = authenticateOAuthClient(input.clientId, input.clientSecret);
  if (!clientResult.ok) {
    return clientResult;
  }

  const tokenRecord = getOAuthRecord<RefreshTokenRecord>("refresh_token", input.refreshToken);
  if (!tokenRecord) {
    return err("invalid_grant", "Refresh token not found.");
  }
  if (tokenRecord.revoked || tokenRecord.expiresAt <= Date.now()) {
    return err("invalid_grant", "Refresh token is expired or revoked.");
  }
  if (tokenRecord.clientId !== input.clientId) {
    return err("invalid_grant", "Refresh token was not issued for this client.");
  }

  putOAuthRecord("refresh_token", input.refreshToken, {
    ...tokenRecord,
    revoked: true
  } satisfies RefreshTokenRecord);

  return mintTokenPair({
    clientId: tokenRecord.clientId,
    userId: tokenRecord.userId,
    scopes: tokenRecord.scopes
  });
}

export function introspectAccessToken(token: string): {
  active: boolean;
  sub?: string;
  client_id?: string;
  scope?: string;
  exp?: number;
} {
  const record = getOAuthRecord<AccessTokenRecord>("access_token", token);
  if (!record || record.expiresAt <= Date.now() || isNonPersonAccount(record.userId)) {
    return { active: false };
  }

  return {
    active: true,
    sub: record.userId,
    client_id: record.clientId,
    scope: record.scopes.join(" "),
    exp: Math.floor(record.expiresAt / 1000)
  };
}

export function getUserFromAccessToken(token: string):
  | {
      id: string;
      username: string;
      email: string;
      role: string;
      scopes: string[];
    }
  | undefined {
  const introspection = introspectAccessToken(token);
  if (!introspection.active || !introspection.sub) {
    return undefined;
  }

  const user = listUsers().find((candidate) => candidate.id === introspection.sub && candidate.active);
  if (!user) {
    return undefined;
  }

  return {
    id: user.id,
    username: user.username,
    email: user.email,
    role: user.role,
    scopes: introspection.scope?.split(" ") ?? []
  };
}

export function resetOAuthStateForTests(): void {
  db().prepare("DELETE FROM oauth_records WHERE type IN ('authorization_code', 'access_token', 'refresh_token')").run();
}
