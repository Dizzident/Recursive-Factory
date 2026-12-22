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

  it("says to check for test leftovers in a private TMPDIR, not the shared /tmp", () => {
    const section = sessionSection();
    for (const rule of [
      't=$(mktemp -d); NODE_DISABLE_COMPILE_CACHE=1 TMPDIR="$t" npm test',
      "ls -A \"$t\" | sed 's/-[^-]*$//' | sort | uniq -c",
      "count the entries in `$t` by prefix",
      "Do not list /tmp, which other sessions share.",
    ]) {
      expect(section).toContain(rule);
    }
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

  it("keeps debug scratch files private, secret-free and cleaned up", () => {
    const section = sessionSection();
    for (const rule of [
      "Debug scratch files never go in the working tree.",
      "Create a scratch directory only with `mktemp -d` (private, mode 0700) and write inside it;",
      "never use a fixed or guessed path under /tmp, which other users on the host could read or replace.",
      "Never put secret values, tokens, cookies or authorization headers in scratch files.",
      "Write other sensitive debug output only from a script or test that deletes it itself before it exits, so it is gone before the session ends.",
      "`rm` is denied, so have the code that uses a scratch directory remove it when the work is done.",
      "If anything is left behind, do not work around the denial: report its full path to the user so a person can delete it, and say if it may hold sensitive data.",
    ]) {
      expect(section).toContain(rule);
    }
  });

  it("asks to typecheck after each file of a multi-file edit", () => {
    expect(sessionSection()).toContain(
      "For edits spanning several files, run `npx tsc --noEmit` after editing each file, not after a batch of scripted (for example Python) replacements.",
    );
  });

  it("warns about schema-version collisions between parallel sessions", () => {
    const section = sessionSection();
    for (const rule of [
      "In tests that expect the latest version, compare to `CURRENT_DATA_SCHEMA_VERSION`, not a literal number; setting an old number to simulate an old database is still fine.",
      "Keep each upgrade step self-contained and safe to run twice and on an empty database, and bump the number in both `lib/mock-db.ts` and `scripts/run-data-upgrades.mjs`.",
      "After merging `rf/integration`, check that your upgrade step is still exactly one above the version there",
      "two identical bumps can merge without a conflict.",
      "To renumber, update the step's function name, its `applyUpgradeStep` entry, both version numbers, and the version text and table in `docs/architecture/data-model.md`.",
    ]) {
      expect(section).toContain(rule);
    }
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
