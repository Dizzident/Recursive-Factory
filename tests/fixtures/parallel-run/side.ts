// Two test files run this at the same time (see vitest.config.mts beside this file). Each leaves a mark in its
// database, code root and TMPDIR, waits until the other has done the same, and then reports every mark it can see.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { it } from "vitest";

import { getDb } from "@/lib/db/connection";
import { getSystemSettings } from "@/lib/mock-db";
import { HERMETIC_DEFAULTS } from "../../env-setup-lib";
import { makeTempDir } from "../../temp";

const SIDES = ["one", "two"] as const;

export function runSide(side: (typeof SIDES)[number]): void {
  const meet = process.env.PARALLEL_RUN_MEET_DIR!;

  /** Waits until both files have reached this step; fails when they do not run at the same time. */
  async function together(step: string): Promise<void> {
    writeFileSync(join(meet, `${step}-${side}`), "");
    for (const deadline = Date.now() + 30_000; !SIDES.every((name) => existsSync(join(meet, `${step}-${name}`))); ) {
      if (Date.now() > deadline) throw new Error(`The other test file did not reach "${step}".`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it("shares nothing with the other file", async () => {
    // After the other file's beforeEach, which empties the database it uses.
    await together("ready");
    const codeRoot = getSystemSettings().sourceCodeRoot;
    mkdirSync(codeRoot, { recursive: true });
    writeFileSync(join(codeRoot, `mark-${side}`), "");
    makeTempDir(`mark-${side}-`);
    getDb().prepare("INSERT INTO metadata (key, value) VALUES (?, '')").run(`mark-${side}`);

    await together("marked");
    const seen = {
      database: (getDb().prepare("SELECT key FROM metadata WHERE key LIKE 'mark-%'").all() as { key: string }[]).map((row) => row.key),
      codeRoot: readdirSync(codeRoot),
      tmpdir: readdirSync(tmpdir()).filter((name) => name.startsWith("mark-")).map((name) => name.replace(/-[^-]*$/, ""))
    };
    const paths = Object.fromEntries(["TMPDIR", ...Object.keys(HERMETIC_DEFAULTS)].map((name) => [name, process.env[name]]));
    writeFileSync(join(meet, `report-${side}.json`), JSON.stringify({ seen, paths, codeRoot }));

    // Its marks stay until the other file has looked.
    await together("reported");
  }, 60_000);
}
