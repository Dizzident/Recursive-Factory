import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createHmac, timingSafeEqual } from "node:crypto";

import { getLogger } from "@/lib/logging/logger";
import { authenticateInternalUser, findUserByUsernameOrEmail, isNonPersonAccount, listUsers } from "@/lib/mock-db";
import type { User, UserRole } from "@/lib/types";

const SESSION_COOKIE = "rf_session";
const SESSION_TTL_MS = 1000 * 60 * 60 * 12;
const SESSION_VERSION = 1;
const DEV_SESSION_SECRET = "recursive-factory-dev-session-secret";
let warnedAboutDevSecret = false;
const logger = getLogger("auth");

type SessionPayload = {
  userId: string;
  exp: number;
  v?: number;
};

function getSessionSecret(): string {
  const configuredSecret = process.env.SESSION_SECRET?.trim();
  if (configuredSecret) {
    return configuredSecret;
  }

  if (process.env.NODE_ENV === "production") {
    throw new Error("SESSION_SECRET is required in production.");
  }

  if (!warnedAboutDevSecret) {
    // Local-only fallback so dev sessions remain stable across route recompiles.
    logger.warn("SESSION_SECRET is not set. Falling back to an insecure development secret.");
    warnedAboutDevSecret = true;
  }
  return DEV_SESSION_SECRET;
}

function signEncodedPayload(encodedPayload: string): string {
  return createHmac("sha256", getSessionSecret()).update(encodedPayload).digest("base64url");
}

/** Makes no cookie for the operator's or a delegate's account, whoever asks. */
export function signSessionPayload(payload: SessionPayload): string {
  if (isNonPersonAccount(payload.userId)) {
    throw new Error("Only a person's account can sign in.");
  }
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = signEncodedPayload(encodedPayload);
  return `${encodedPayload}.${signature}`;
}

function safeVerifySignature(expectedSignature: string, providedSignature: string): boolean {
  const expected = Buffer.from(expectedSignature, "base64url");
  const provided = Buffer.from(providedSignature, "base64url");
  if (expected.length !== provided.length) {
    return false;
  }
  return timingSafeEqual(expected, provided);
}

export function verifyAndParseSessionCookie(rawCookie: string): SessionPayload | null {
  const parts = rawCookie.split(".");
  if (parts.length !== 2) {
    return null;
  }

  const [encodedPayload, signature] = parts;
  if (!encodedPayload || !signature) {
    return null;
  }

  const expectedSignature = signEncodedPayload(encodedPayload);
  if (!safeVerifySignature(expectedSignature, signature)) {
    return null;
  }

  let parsed: unknown;
  try {
    const json = Buffer.from(encodedPayload, "base64url").toString("utf8");
    parsed = JSON.parse(json);
  } catch {
    return null;
  }

  if (!parsed || typeof parsed !== "object") {
    return null;
  }

  const payload = parsed as Partial<SessionPayload>;
  if (typeof payload.userId !== "string" || payload.userId.length === 0) {
    return null;
  }
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
    return null;
  }
  if (payload.v !== undefined && payload.v !== SESSION_VERSION) {
    return null;
  }

  return {
    userId: payload.userId,
    exp: payload.exp,
    v: payload.v
  };
}

export async function getSessionUser(): Promise<User | null> {
  const jar = await cookies();
  const rawCookie = jar.get(SESSION_COOKIE)?.value;

  if (!rawCookie) {
    return null;
  }

  const session = verifyAndParseSessionCookie(rawCookie);
  if (!session) {
    return null;
  }
  if (session.exp <= Date.now()) {
    return null;
  }

  return listUsers().find((u) => u.id === session.userId && u.active && u.kind === "person") ?? null;
}

export async function requireSessionUser(): Promise<User> {
  const user = await getSessionUser();
  if (!user) {
    redirect("/login");
  }
  return user;
}

export async function requireRole(allowed: UserRole[]): Promise<User> {
  const user = await requireSessionUser();
  if (!allowed.includes(user.role)) {
    redirect("/dashboard?error=access_denied");
  }
  return user;
}

export async function signOut(): Promise<void> {
  const jar = await cookies();
  jar.delete(SESSION_COOKIE);
}

export async function loginWithInternalOAuth(identifier: string, password: string): Promise<User | null> {
  const user = authenticateInternalUser(identifier, password);
  if (!user) {
    return null;
  }

  const jar = await cookies();
  const sessionToken = signSessionPayload({
    userId: user.id,
    exp: Date.now() + SESSION_TTL_MS,
    v: SESSION_VERSION
  });
  jar.set(SESSION_COOKIE, sessionToken, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    maxAge: SESSION_TTL_MS / 1000
  });

  return user;
}

/** Only same-site paths: "//host" and "/\\host" are protocol-relative redirects to other sites. */
export function safeNextPath(value: string | undefined | null): string | undefined {
  const next = (value ?? "").trim();
  if (!next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\") || /[\u0000-\u001f]/.test(next)) {
    return undefined;
  }
  return next;
}

/** Seeded credentials are shown on the login page only outside production, or when explicitly enabled. */
export function shouldShowSeededAccounts(): boolean {
  return process.env.RF_SHOW_SEEDED_ACCOUNTS === "1" || process.env.NODE_ENV !== "production";
}

export function getSeededAccounts(): Array<{ username: string; password: string; role: UserRole }> {
  return [
    { username: "admin", password: "admin", role: "admin" },
    { username: "power", password: "power", role: "power_user" },
    { username: "dev", password: "dev", role: "standard" }
  ];
}

export async function validateInternalUserExists(identifier: string): Promise<boolean> {
  return Boolean(findUserByUsernameOrEmail(identifier));
}
