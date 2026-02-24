import { describe, expect, it } from "vitest";

import { enforceProjectPath, resolveProjectUnixIdentity, withProjectEnv } from "@/lib/project-user-runtime";

describe("project user runtime", () => {
  it("resolves deterministic identities for the same project", () => {
    const first = resolveProjectUnixIdentity("p-recursive-core");
    const second = resolveProjectUnixIdentity("p-recursive-core");
    expect(first.username).toBe(second.username);
    expect(first.uid).toBe(second.uid);
    expect(first.gid).toBe(second.gid);
  });

  it("returns user-scoped HOME env values", () => {
    const env = withProjectEnv("p-recursive-core", { ...process.env, FOO: "bar" });
    expect(env.FOO).toBe("bar");
    expect(env.HOME).toBeTruthy();
    expect(env.USER).toBeTruthy();
    expect(env.LOGNAME).toBeTruthy();
  });

  it("rejects escaped project paths", () => {
    const prev = process.env.RF_SOURCE_CODE_ROOT;
    process.env.RF_SOURCE_CODE_ROOT = "/tmp/recursive-factory/code";
    try {
      expect(() => enforceProjectPath("p-safe", "/tmp/recursive-factory/code/p-safe/repo")).not.toThrow();
      expect(() => enforceProjectPath("p-safe", "/tmp/recursive-factory/code/other/repo")).toThrow();
    } finally {
      if (prev === undefined) {
        delete process.env.RF_SOURCE_CODE_ROOT;
      } else {
        process.env.RF_SOURCE_CODE_ROOT = prev;
      }
    }
  });
});
