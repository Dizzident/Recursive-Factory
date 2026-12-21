import { describe, expect, it, vi } from "vitest";

import { getDefaultDbPath, getDefaultTestDbPath, resolveDatabasePath } from "@/lib/db/connection";
import { getDb } from "@/lib/db/connection";
import {
  connectGithubForUserOrg,
  getAnyGithubAuthorizationForUser,
  getGithubAppCredentials,
  getGithubAppSettingsSummary,
  getGithubAuthorization,
  runDataUpgrades,
  upsertGithubAppCredentials
} from "@/lib/mock-db";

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

  describe("GitHub access tokens", () => {
    const token = "gho_plaintextTokenThatMustNotBeStored0001";
    const rawJson = (userId: string, org: string) =>
      (getDb().prepare("SELECT json FROM records WHERE type = 'github_authorization' AND id = ?").get(`${userId}:${org}`) as
        | { json: string }
        | undefined)?.json;

    it("are stored encrypted and read back decrypted", () => {
      connectGithubForUserOrg({ userId: "u-enc", githubOrg: "EncOrg", accessToken: token });
      const stored = rawJson("u-enc", "EncOrg");
      expect(stored).toBeDefined();
      expect(stored).not.toContain(token);
      expect(JSON.parse(stored!).accessToken).toBeUndefined();
      expect(getGithubAuthorization("u-enc", "EncOrg")?.accessToken).toBe(token);
      expect(getAnyGithubAuthorizationForUser("u-enc")?.accessToken).toBe(token);
    });

    it("stored in plain text before v5 are encrypted by the upgrade", () => {
      getDb()
        .prepare("INSERT OR REPLACE INTO records (type, id, json, created_at, updated_at) VALUES ('github_authorization', ?, ?, ?, ?)")
        .run(
          "u-legacy:LegacyOrg",
          JSON.stringify({ userId: "u-legacy", githubOrg: "LegacyOrg", accessToken: token, scopes: ["repo"], connectedAt: "2026-01-01T00:00:00.000Z" }),
          "2026-01-01T00:00:00.000Z",
          "2026-01-01T00:00:00.000Z"
        );
      expect(getGithubAuthorization("u-legacy", "LegacyOrg")?.accessToken).toBe(token);

      getDb().prepare("UPDATE metadata SET value = '4' WHERE key = 'data_schema_version'").run();
      runDataUpgrades();

      expect(rawJson("u-legacy", "LegacyOrg")).not.toContain(token);
      const upgraded = getGithubAuthorization("u-legacy", "LegacyOrg");
      expect(upgraded?.accessToken).toBe(token);
      expect(upgraded?.scopes).toEqual(["repo"]);
      expect(upgraded?.connectedAt).toBe("2026-01-01T00:00:00.000Z");
    });

    it("encrypted with a previous APP_ENCRYPTION_KEY count as not connected", () => {
      vi.stubEnv("APP_ENCRYPTION_KEY", "old-key");
      try {
        connectGithubForUserOrg({ userId: "u-rot", githubOrg: "RotOrg", accessToken: token });
        vi.stubEnv("APP_ENCRYPTION_KEY", "rotated-key");
        expect(getGithubAuthorization("u-rot", "RotOrg")).toBeUndefined();
        expect(getAnyGithubAuthorizationForUser("u-rot")).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });
});
