import { describe, expect, it, vi } from "vitest";

import { getDefaultDbPath, getDefaultTestDbPath, resolveDatabasePath } from "@/lib/db/connection";
import { getDb } from "@/lib/db/connection";
import { getGithubAppCredentials, getGithubAppSettingsSummary, upsertGithubAppCredentials } from "@/lib/mock-db";

describe("sqlite path isolation and secure settings", () => {
  it("uses different default paths for app and tests", () => {
    expect(getDefaultDbPath()).not.toBe(getDefaultTestDbPath());
    expect(resolveDatabasePath()).toBe(getDefaultTestDbPath());
  });

  it("rejects overlapping db paths in test mode", () => {
    const previousDbPath = process.env.RF_DB_PATH;
    const previous = process.env.RF_TEST_DB_PATH;
    process.env.RF_DB_PATH = "/tmp/recursive-factory/overlap.sqlite";
    process.env.RF_TEST_DB_PATH = "/tmp/recursive-factory/overlap.sqlite";

    expect(() => resolveDatabasePath()).toThrow(/overlaps/i);

    if (previousDbPath === undefined) {
      delete process.env.RF_DB_PATH;
    } else {
      process.env.RF_DB_PATH = previousDbPath;
    }
    if (previous === undefined) {
      delete process.env.RF_TEST_DB_PATH;
    } else {
      process.env.RF_TEST_DB_PATH = previous;
    }
  });

  it("stores github app credentials encrypted at rest", () => {
    upsertGithubAppCredentials({
      clientId: "abc-client-id",
      clientSecret: "top-secret-value",
      callbackUrl: "http://localhost:3000/api/github/callback"
    });

    const stored = getGithubAppCredentials();
    expect(stored?.clientId).toBe("abc-client-id");
    expect(stored?.clientSecret).toBe("top-secret-value");

    const rows = getDb()
      .prepare("SELECT setting_key, ciphertext FROM secure_settings WHERE setting_key = 'github_client_secret'")
      .all() as Array<{ setting_key: string; ciphertext: string }>;
    expect(rows.length).toBe(1);
    expect(rows[0]?.ciphertext).not.toContain("top-secret-value");

    const summary = getGithubAppSettingsSummary();
    expect(summary.hasClientSecret).toBe(true);
    expect(summary.clientIdMasked).not.toBe("abc-client-id");
  });

  it("treats credentials encrypted with a previous APP_ENCRYPTION_KEY as not configured", () => {
    vi.stubEnv("APP_ENCRYPTION_KEY", "old-key");
    try {
      upsertGithubAppCredentials({ clientId: "id", clientSecret: "secret", callbackUrl: "http://localhost/cb" });
      vi.stubEnv("APP_ENCRYPTION_KEY", "rotated-key");
      expect(getGithubAppCredentials()).toBeUndefined();
      expect(getGithubAppSettingsSummary().hasClientSecret).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
