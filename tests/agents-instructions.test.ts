import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const HEADING = "## Working in a Recursive Factory session";

function sessionSection(): string {
  const document = readFileSync(join(process.cwd(), "AGENTS.md"), "utf8");
  const start = document.indexOf(`${HEADING}\n`);
  expect(start).toBeGreaterThanOrEqual(0);
  return document.slice(start + HEADING.length).split("\n## ")[0];
}

describe("AGENTS.md session rules", () => {
  it("asks for typecheck and tests before committing, without leftover files", () => {
    const section = sessionSection();
    expect(section).toContain("Run `npm run typecheck` and `npm test` before committing.");
    expect(section).toContain("Tests must not leave files outside their own temp dir");
  });
});
