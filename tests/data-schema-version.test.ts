import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { CURRENT_DATA_SCHEMA_VERSION } from "@/lib/mock-db";

describe("data schema version", () => {
  it("is the same in the app and in the container's startup check", () => {
    // scripts/run-data-upgrades.mjs refuses to start on a database newer than it knows. When the app's version
    // was bumped alone, the first deploy upgraded the database and every later restart crash-looped.
    const script = readFileSync(join(process.cwd(), "scripts/run-data-upgrades.mjs"), "utf8");
    const scriptVersion = script.match(/RF_CURRENT_DATA_SCHEMA_VERSION \|\| "(\d+)"/)?.[1];
    expect(scriptVersion).toBe(CURRENT_DATA_SCHEMA_VERSION);
  });
});
