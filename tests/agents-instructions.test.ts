import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { DEFAULT_DISALLOWED_TOOLS } from "@/lib/claude/claude-session";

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
    expect(section).toContain("Run `npm run lint`, `npm run typecheck` and `npm test` before committing.");
    expect(section).toContain("Tests must not leave files outside their own temp dir");
  });

  it("asks to reuse mock-db helpers without dropping their secret handling", () => {
    const section = sessionSection();
    expect(section).toContain(
      "Before adding an exported helper to `lib/mock-db.ts`, grep `lib/mock-db.ts` for the name and for similar existing functions, and reuse what is there.",
    );
    expect(section).toContain(
      "A reused helper must keep its existing password hashing, encryption and redaction; never add a parallel helper that skips them.",
    );
  });

  it("asks to prefer the file tools and to verify scripted edits", () => {
    const section = sessionSection();
    expect(section).toContain("Prefer the Write and Edit tools for creating and changing files.");
    expect(section).toContain(
      "After any bulk scripted edit or heredoc file creation, verify with `git status` and `ls` that every expected file exists, and with `git diff` that every intended change was applied",
    );
  });

  it("names every command that sessions deny by default", () => {
    const denied = sessionSection()
      .split("\n")
      .find((line) => line.includes(" are denied;"));
    const commands = DEFAULT_DISALLOWED_TOOLS.map((rule) => /^Bash\((\S+) \*\)$/.exec(rule)?.[1]);

    expect(commands).not.toContain(undefined);
    for (const command of commands) {
      expect(denied).toContain(`\`${command}\``);
    }
  });
});
