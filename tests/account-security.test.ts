import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

import { loginAction } from "@/app/(auth)/login/actions";
import { changePasswordAction } from "@/app/(workspace)/account/actions";
import { controlFlowOutcome } from "@/lib/actions/run-action";
import { loginWithInternalOAuth, safeNextPath, shouldShowSeededAccounts } from "@/lib/auth";
import {
  authenticateInternalUser,
  changeUserPassword,
  listUsers,
  inviteUser,
  listActiveUsersWithDefaultPasswords,
  userHasDefaultPassword
} from "@/lib/mock-db";

function form(fields: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) data.append(key, value);
  return data;
}

async function redirectOf(promise: Promise<unknown>): Promise<string | undefined> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught
  );
  return controlFlowOutcome(error)?.redirectTo;
}

const STRONG = "correct-horse-battery";

beforeEach(() => {
  cookieStore.clear();
  process.env.SESSION_SECRET = "test-session-secret";
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("safeNextPath", () => {
  it.each([
    ["/projects", "/projects"],
    ["/projects/p-1?tab=sessions", "/projects/p-1?tab=sessions"]
  ])("keeps same-site path %s", (value, expected) => {
    expect(safeNextPath(value)).toBe(expected);
  });

  it.each(["//evil.example", "/\\evil.example", "https://evil.example", "evil", "", "/ok\nLocation: x"])("rejects %j", (value) => {
    expect(safeNextPath(value)).toBeUndefined();
  });
});

describe("seeded accounts on the login page", () => {
  it("are hidden in production unless explicitly enabled", () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("RF_SHOW_SEEDED_ACCOUNTS", "");
    expect(shouldShowSeededAccounts()).toBe(false);
    vi.stubEnv("RF_SHOW_SEEDED_ACCOUNTS", "1");
    expect(shouldShowSeededAccounts()).toBe(true);
  });

  it("are shown outside production", () => {
    vi.stubEnv("NODE_ENV", "development");
    expect(shouldShowSeededAccounts()).toBe(true);
  });
});

describe("default passwords", () => {
  it("detects seeded and invite defaults until the password is changed", () => {
    expect(listActiveUsersWithDefaultPasswords().map((user) => user.username).sort()).toEqual(["admin", "dev", "power"]);
    const invited = inviteUser("new.person@example.com", "standard");
    expect(userHasDefaultPassword(invited)).toBe(true);

    expect(changeUserPassword({ userId: "u-admin", currentPassword: "admin", newPassword: STRONG })).toEqual({ ok: true });
    expect(userHasDefaultPassword(listUsers().find((user) => user.id === "u-admin")!)).toBe(false);
    expect(listActiveUsersWithDefaultPasswords().map((user) => user.username)).not.toContain("admin");
  });
});

describe("changeUserPassword", () => {
  it("requires the current password, a long enough new one, and not a published default", () => {
    expect(changeUserPassword({ userId: "u-admin", currentPassword: "wrong", newPassword: STRONG })).toEqual({
      ok: false,
      error: "invalid_current_password"
    });
    expect(changeUserPassword({ userId: "u-admin", currentPassword: "admin", newPassword: "short" })).toEqual({
      ok: false,
      error: "password_too_short"
    });
    expect(changeUserPassword({ userId: "u-standard", currentPassword: "dev", newPassword: "dev" })).toEqual({
      ok: false,
      error: "password_too_short"
    });
    expect(authenticateInternalUser("admin", "admin")).toBeTruthy();

    expect(changeUserPassword({ userId: "u-admin", currentPassword: "admin", newPassword: STRONG })).toEqual({ ok: true });
    expect(authenticateInternalUser("admin", "admin")).toBeUndefined();
    expect(authenticateInternalUser("admin", STRONG)).toBeTruthy();
    expect(changeUserPassword({ userId: "u-admin", currentPassword: STRONG, newPassword: STRONG })).toEqual({
      ok: false,
      error: "password_unchanged"
    });
  });
});

describe("changePasswordAction", () => {
  it("sends signed-out callers to login", async () => {
    expect(await redirectOf(changePasswordAction(form({ currentPassword: "admin", newPassword: STRONG, confirmPassword: STRONG })))).toBe(
      "/login"
    );
    expect(authenticateInternalUser("admin", "admin")).toBeTruthy();
  });

  it("changes only the signed-in user's password, ignoring any userId in the form", async () => {
    await loginWithInternalOAuth("dev", "dev");
    const redirect = await redirectOf(
      changePasswordAction(form({ userId: "u-admin", currentPassword: "dev", newPassword: STRONG, confirmPassword: STRONG }))
    );
    expect(redirect).toBe("/account");
    expect(authenticateInternalUser("dev", STRONG)).toBeTruthy();
    expect(authenticateInternalUser("admin", "admin")).toBeTruthy();
  });

  it("rejects mismatched confirmation without changing anything", async () => {
    await loginWithInternalOAuth("dev", "dev");
    await redirectOf(changePasswordAction(form({ currentPassword: "dev", newPassword: STRONG, confirmPassword: `${STRONG}x` })));
    expect(authenticateInternalUser("dev", "dev")).toBeTruthy();
  });
});

describe("loginAction", () => {
  it("never redirects off-site after login", async () => {
    expect(await redirectOf(loginAction(form({ identifier: "admin", password: "admin", next: "//evil.example/steal" })))).toBe("/dashboard");
    cookieStore.clear();
    expect(await redirectOf(loginAction(form({ identifier: "admin", password: "admin", next: "/projects" })))).toBe("/projects");
  });

  it("rejects wrong passwords without setting a session", async () => {
    expect(await redirectOf(loginAction(form({ identifier: "admin", password: "nope" })))).toBe("/login");
    expect(cookieStore.size).toBe(0);
  });
});
