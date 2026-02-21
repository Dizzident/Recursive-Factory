import { cookies } from "next/headers";
import { redirect } from "next/navigation";

import { autoOnboardOAuthUser, findUserByEmail, listUsers } from "@/lib/mock-db";
import type { User, UserRole } from "@/lib/types";

const SESSION_COOKIE = "rf_user_email";

export async function getSessionUser(): Promise<User | null> {
  const jar = await cookies();
  const email = jar.get(SESSION_COOKIE)?.value;

  if (!email) {
    return null;
  }

  return findUserByEmail(email) ?? null;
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

export async function loginWithGithubDemo(email: string): Promise<User> {
  const jar = await cookies();
  const known = findUserByEmail(email);
  const user = known ?? autoOnboardOAuthUser(email, `gh_${Date.now()}`);
  jar.set(SESSION_COOKIE, user.email, {
    path: "/",
    httpOnly: true,
    sameSite: "lax"
  });

  return user;
}

export function getDemoAccounts(): string[] {
  return listUsers().map((u) => u.email);
}
