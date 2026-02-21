import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const cookieStore = new Map<string, string>();

vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get(name: string) {
      const value = cookieStore.get(name);
      return value ? { name, value } : undefined;
    },
    set(name: string, value: string) {
      cookieStore.set(name, value);
    },
    delete(name: string) {
      cookieStore.delete(name);
    }
  }))
}));

import { getSessionUser, loginWithInternalOAuth, signOut } from "@/lib/auth";

const SESSION_COOKIE = "rf_session";
const SESSION_VERSION = 1;

function encodeSessionCookie(payload: { userId: string; exp: number; v?: number }, secret: string): string {
  const encodedPayload = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = createHmac("sha256", secret).update(encodedPayload).digest("base64url");
  return `${encodedPayload}.${signature}`;
}

describe("signed auth session cookies", () => {
  beforeEach(() => {
    cookieStore.clear();
    process.env.SESSION_SECRET = "test-session-secret";
  });

  it("returns the logged-in user when cookie signature is valid", async () => {
    const loggedIn = await loginWithInternalOAuth("admin", "admin");
    expect(loggedIn?.username).toBe("admin");
    expect(cookieStore.get(SESSION_COOKIE)).toBeTruthy();

    const user = await getSessionUser();
    expect(user?.id).toBe(loggedIn?.id);
  });

  it("rejects tampered session payloads", async () => {
    await loginWithInternalOAuth("admin", "admin");
    const original = cookieStore.get(SESSION_COOKIE);
    expect(original).toBeTruthy();
    if (!original) {
      return;
    }

    const [payload, signature] = original.split(".");
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { userId: string; exp: number; v?: number };
    const tamperedPayload = Buffer.from(JSON.stringify({ ...parsed, userId: "u-dev" }), "utf8").toString("base64url");
    cookieStore.set(SESSION_COOKIE, `${tamperedPayload}.${signature}`);

    const user = await getSessionUser();
    expect(user).toBeNull();
  });

  it("returns null for expired signed cookies", async () => {
    const expiredCookie = encodeSessionCookie(
      {
        userId: "u-admin",
        exp: Date.now() - 60_000,
        v: SESSION_VERSION
      },
      "test-session-secret"
    );
    cookieStore.set(SESSION_COOKIE, expiredCookie);

    const user = await getSessionUser();
    expect(user).toBeNull();
  });

  it("clears the session cookie on sign out", async () => {
    await loginWithInternalOAuth("admin", "admin");
    expect(cookieStore.get(SESSION_COOKIE)).toBeTruthy();

    await signOut();
    expect(cookieStore.get(SESSION_COOKIE)).toBeUndefined();
    expect(await getSessionUser()).toBeNull();
  });
});
