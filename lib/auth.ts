import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { randomUUID } from "node:crypto";

import { authenticateInternalUser, findUserByUsernameOrEmail, listUsers } from "@/lib/mock-db";
import type { User, UserRole } from "@/lib/types";

const SESSION_COOKIE = "rf_session_token";
const SESSION_TTL_MS = 1000 * 60 * 60 * 12;
const sessionStore = new Map<string, { userId: string; expiresAt: number }>();

function createSession(userId: string): string {
  const token = randomUUID();
  sessionStore.set(token, {
    userId,
    expiresAt: Date.now() + SESSION_TTL_MS
  });
  return token;
}

export async function getSessionUser(): Promise<User | null> {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;

  if (!token) {
    return null;
  }

  const session = sessionStore.get(token);
  if (!session) {
    return null;
  }
  if (session.expiresAt <= Date.now()) {
    sessionStore.delete(token);
    return null;
  }

  return listUsers().find((u) => u.id === session.userId && u.active) ?? null;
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
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token) {
    sessionStore.delete(token);
  }
  jar.delete(SESSION_COOKIE);
}

export async function loginWithInternalOAuth(identifier: string, password: string): Promise<User | null> {
  const user = authenticateInternalUser(identifier, password);
  if (!user) {
    return null;
  }

  const jar = await cookies();
  const token = createSession(user.id);
  jar.set(SESSION_COOKIE, token, {
    path: "/",
    httpOnly: true,
    sameSite: "lax",
    maxAge: SESSION_TTL_MS / 1000
  });

  return user;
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
