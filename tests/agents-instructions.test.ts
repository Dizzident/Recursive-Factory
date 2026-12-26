import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { DEFAULT_DISALLOWED_TOOLS, resolveDisallowedTools } from "@/lib/claude/claude-session";

const HEADING = "## Working in a Recursive Factory session";

function sessionSection(): string {
  const document = readFileSync(join(process.cwd(), "AGENTS.md"), "utf8");
  const start = document.indexOf(`${HEADING}\n`);
  expect(start).toBeGreaterThanOrEqual(0);
  return document.slice(start + HEADING.length).split("\n## ")[0];
}

describe("AGENTS.md session rules", () => {
  it("says a session may lack a Claude login and leaves real CLI calls to a person", () => {
    const section = sessionSection();
    for (const rule of [
      "may or may not have a Claude login",
      "The checks the app runs itself",
      "Not logged in",
      "Do not run `claude` to find out",
      "step a person runs",
    ]) {
      expect(section).toContain(rule);
    }
    expect(section).not.toContain("holds only `HOME`, `PATH` and the Claude login");
    expect(section).not.toContain("typecheck and test runs never get one");
  });

  it("asks for typecheck and tests before committing, without leftover files", () => {
    const section = sessionSection();
    expect(section).toContain("Run `npm run lint`, `npm run typecheck` and `npm test` before committing.");
    expect(section).toContain("Tests must not leave files outside their own temp dir");
  });

  it("says to check for test leftovers in a private TMPDIR, not the shared /tmp", () => {
    const section = sessionSection();
    for (const rule of [
      "run `npm run test:leftovers`",
      "Do not list /tmp, which other sessions share.",
      "report the full path it prints",
      "hard-coded paths outside TMPDIR",
      "If you save the test output, write it to a file in a second `mktemp -d` directory, never to a path such as `\"$t.log\"` beside the scratch directory, since `rm` is denied and the file will stay.",
      "The second directory keeps the leftover count clean; report its full path, because the log remains in it.",
    ]) {
      expect(section).toContain(rule);
    }
    expect(section).not.toContain('TMPDIR="$t"');
  });

  it("says to print only the tail of saved test output and check the test command's own status", () => {
    expect(sessionSection()).toContain(
      "Send test output to a file in this way and print only its tail, and check the test command's own exit status, not that of a pipe or `tail`, because a short tail can hide a failure.",
    );
  });

  it("asks for no change-log line, and for the loosenings in the plan and the final report instead", () => {
    const section = sessionSection();
    expect(section).toContain("- Write no change-log line. The app writes its own change log (`docs/records/change-log.md`, decision 0060) after each merge, from its records");
    expect(section).toContain("Name every loosening in your plan (`loosenings`) and under `Loosenings:` in your final report, and list what you built under `Built:`");
    // The rule it replaces is gone, so no session writes into the frozen log and has its merge refused.
    expect(section).not.toContain("adds one line at the top of the list in `docs/security/change-log.md`");
    expect(section).not.toContain("the same commit adds a line to `docs/security/change-log.md`");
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

  it("warns against commands that wait on stdin and loops without a per-step timeout", () => {
    const section = sessionSection();
    for (const rule of [
      "Do not run a command that reads stdin when nothing feeds it (for example a bare `cat >` or `cat > /dev/null`): it waits until the tool times out.",
      "Run multi-step scripts with `< /dev/null`, except where the command takes its input from a heredoc or pipe, which that redirect would replace.",
      "Give each step of a long loop its own `timeout`, and treat a timed-out step (exit status 124) as a failure.",
    ]) {
      expect(section).toContain(rule);
    }
  });

  it("asks to typecheck after each file of a multi-file edit", () => {
    expect(sessionSection()).toContain(
      "For edits spanning several files, run `npx tsc --noEmit` after editing each file, not after a batch of scripted (for example Python) replacements.",
    );
  });

  it("asks for adversarial tests and an unanchored review when a safety check is loosened", () => {
    const section = sessionSection();
    for (const rule of [
      "When a change makes a safety gate, hard stop, redaction, access or authorization check ask, refuse or redact less often",
      "first write tests for sentences or inputs that try to slip through it",
      "including ones that remove a protection",
      "negated safeguards such as `will not require a password`, and double negations",
      "showing what must still be caught.",
      "Before finishing, have an unanchored review pass (given the rule and the diff, not your reasoning) try to get past it.",
    ]) {
      expect(section).toContain(rule);
    }
  });

  it("asks to decide from the full new input and stored values before text is cut or replaced", () => {
    const section = sessionSection();
    for (const rule of [
      "When code decides something from text (Security relevance, a hard stop, redaction, which rule applies) and also shortens, cleans or overwrites that text, decide on the full new input and the stored values first, and keep the verdict.",
      "Before finishing, list every input the decision reads and every place that cuts or replaces one, including records written by older code, and add a test for each where the deciding word is in the part cut or replaced.",
    ]) {
      expect(section).toContain(rule);
    }
  });

  it("asks for bypass tests on any change to authorization, approval or review gating", () => {
    const section = sessionSection();
    for (const rule of [
      "authorization, approval or review gating",
      "who can approve",
      "self-approval",
      "edits to the graph or to flags",
      "stale approvals",
      "Before finishing, add a test for each that fails while the bypass is open",
    ]) {
      expect(section).toContain(rule);
    }
  });

  it("asks for a test that reaches each new refusal, failing with only that check removed", () => {
    const section = sessionSection();
    for (const rule of [
      "Before reporting work done, for every refusal or check your change adds",
      "including each layer of a defence in depth",
      "name the test that gets past all earlier checks and is stopped by this one.",
      "fails in a throwaway copy with only that check removed",
      "never remove or disable a check in the working tree.",
      "list the check as untested in your report and do not claim a test covers it.",
      "a directory from `mktemp -d`, not a git worktree",
      "no secret or env files",
      "report the copy's full path",
    ]) {
      expect(section).toContain(rule);
    }
  });

  it("asks to check security claims against the code, assuming agent-writable paths can change", () => {
    const section = sessionSection();
    for (const rule of [
      "When app code that runs as root reads a path an agent can write (such as a session worktree or the shared checkout), assume the agent can change it between the check and the use.",
      "Before finishing, verify against the code each absolute security claim your change adds or affects",
      "code comments, your final report and owner documents",
      "including under such a change.",
      "State any remaining race or exception where the claim is made, and record it as a known gap (`docs/security/known-gaps/`).",
    ]) {
      expect(section).toContain(rule);
    }
  });

  it("asks to search the sources behind citations and 'all', 'only', 'none' or 'except' claims", () => {
    const section = sessionSection();
    for (const rule of [
      "When a document cites a file or mockup for a rule, or says all, only, none or except, search the cited files and the whole set (for example `screens/*.tsx`) for the quoted text or class before committing.",
      "Name the exceptions you find, or say the rule has no source behind it.",
      "Checking that a cited file exists is not enough.",
    ]) {
      expect(section).toContain(rule);
    }
  });

  it("asks to read the code before documenting what the app does or does not do", () => {
    const section = sessionSection();
    for (const rule of [
      "Before committing a document line you add or change that says what app code does, reads or checks, or does not do, search for every code path that uses that input or data and read it.",
      "This includes `Enforced by` cells in `docs/architecture/conventions.md`.",
      "A negative claim (`does not read`, `nothing checks`) needs that search too.",
    ]) {
      expect(section).toContain(rule);
    }
  });

  it("keeps plan edits to the session's own task and leaves the status part to the app", () => {
    expect(sessionSection()).toContain(
      "In `IMPLEMENTATION_PLAN.md`, never edit the status part between the app's markers: the app writes it from its task records at each merge, and refuses a branch that changes it. Change only your own task's lines and record new work as new lines;",
    );
    expect(sessionSection()).not.toContain("The file is union-merged");
  });

  it("asks for a known gap or a decision as a file of its own, and leaves the indexes to the app", () => {
    const section = sessionSection();
    expect(section).toContain("A known gap is a file of its own in `docs/security/known-gaps/`: add a new one as `<your session id>-<n>.md`");
    expect(section).toContain("a new decision record is `docs/decisions/<your session id>-<n>-<short-name>.md`. The app writes both indexes; never edit them.");
    expect(section).toContain("Edit an existing gap only when your task changes that risk.");
    expect(section).not.toContain("with the next free number");
    expect(section).not.toContain("Add the gap as a new last item");
  });

  it("asks to merge rf/integration before the first change to the dispatcher", () => {
    const section = sessionSection();
    for (const rule of [
      "Before the first change to `lib/autonomy/dispatcher.ts`",
      "if `rf/integration` exists",
      "commit any work so far",
      "`git merge rf/integration`",
      "never rebase",
    ]) {
      expect(section).toContain(rule);
    }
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

  it("says how to seed test data and render pages in tests", () => {
    const section = sessionSection();
    for (const rule of [
      "`tests/setup.ts` resets the database in `beforeEach`, so seed in `beforeEach` or inside the test, not in `beforeAll`.",
      "When a rendered page can include `AutoRefresh` (directly or through a shared component), mock `@/components/auto-refresh`, and mock `next/link` as the existing page tests do.",
      "After changing a shared page or component, search `tests/` for its import and run those files; this does not replace the full `npm test` before committing.",
    ]) {
      expect(section).toContain(rule);
    }
  });

  it("says test files run side by side, each with its own paths, and a flaky-test fix must be shown to take effect", () => {
    const section = sessionSection();
    for (const rule of [
      "`npm test` runs up to 4 test files at the same time (`vitest.config.ts`), each in its own process with its own database, RF_* paths and TMPDIR",
      "`RF_SOURCE_CODE_ROOT`, `RF_RUNTIME_DATA_ROOT` and `RF_USER_HOME_ROOT` override the matching stored system settings, so changing the setting does nothing while the variable is set.",
      '`vi.stubEnv("RF_SOURCE_CODE_ROOT", dir)`',
      "call `vi.unstubAllEnvs()` in `afterEach` or `finally`, so it runs even when the test fails.",
      "Never point the root at a real host path for file work, and delete only inside your own directory.",
      "assert that the isolation took effect",
      "or run the colliding test files together several times. One passing run is not evidence.",
    ]) {
      expect(section).toContain(rule);
    }
  });

  it("keeps cleanup out of command chains that commit", () => {
    const section = sessionSection();
    for (const rule of [
      "Never put `rm` or other cleanup in a command chain that commits (for example after `git commit`): a denial can block the whole chain.",
      "Chain only the checks and the commit; leave temp files that the code did not remove and report their full paths.",
    ]) {
      expect(section).toContain(rule);
    }
  });

  it("asks to never report work done with uncommitted changes, without committing sensitive files", () => {
    const section = sessionSection();
    for (const rule of [
      "Never report work done with uncommitted changes.",
      "Commit them after the checks.",
      "Do not revert or discard changes to meet this rule: if you cannot commit them, do not report the work done; leave them, name them in your report and say why.",
      "If nothing needed changing, say so and make no edits.",
      "Never commit scratch output, leftovers or anything that may hold sensitive data to meet this rule: leave it, name it in your report and say a person must handle it.",
    ]) {
      expect(section).toContain(rule);
    }
    // Discarding uncommitted work was offered once and not accepted by a person (it-894).
    for (const offer of [/revert your own changes/, /or revert/, /revert (your|it)\b/]) {
      expect(section).not.toMatch(offer);
    }
  });

  it("asks for file:line on every unchanged, kept or not-built claim", () => {
    expect(sessionSection()).toContain(
      "Every claim that something is unchanged, kept or not built, in a change-log line, a document or a report, cites `file:line` on the final commit.",
    );
  });

  it("asks planners to split off person-only steps without clearing any hard stop", () => {
    const section = sessionSection();
    for (const rule of [
      "Planners: put any step that needs a person's acceptance in its own task, or in its own plan step with a fail-closed option, so the other steps can be built without waiting for it.",
      "Splitting a plan changes only how work is split: it does not clear, defer or skip any hard stop.",
      "A split task or step that needs a person, or that touches a credential, deletion, access or policy, still goes to a person as its own plan would.",
      "Splitting does not let owners accept the other steps while a person's step is pending.",
    ]) {
      expect(section).toContain(rule);
    }
    // The request's "and accepted" was left out (it-894): splitting must not promise acceptance.
    expect(section).not.toMatch(/(built|be) and accepted/);
  });

  it("names every command that sessions deny by default", () => {
    const denied = sessionSection()
      .split("\n")
      .find((line) => line.includes(" are denied;"));
    // A new default rule fails here until AGENTS.md names what it denies.
    const names: Record<string, string> = {
      "Bash(rm *)": "rm",
      "Bash(sudo *)": "sudo",
      "Bash(npm run smoke:reviewer-schemas *)": "npm run smoke:reviewer-schemas",
      "Bash(node *smoke-reviewer-schemas.mjs*)": "scripts/smoke-reviewer-schemas.mjs"
    };

    for (const rule of DEFAULT_DISALLOWED_TOOLS) {
      expect(names[rule], rule).toBeDefined();
      expect(denied).toContain(`\`${names[rule]}\``);
    }
    expect(denied).toContain("never run the smoke check by any route");
  });

  it("denies the paid smoke check in every session, whatever custom list is given", () => {
    for (const rules of [resolveDisallowedTools(), resolveDisallowedTools([]), resolveDisallowedTools(["Bash(curl *)"])]) {
      expect(rules).toContain("Bash(npm run smoke:reviewer-schemas *)");
      expect(rules).toContain("Bash(node *smoke-reviewer-schemas.mjs*)");
    }
  });

  it("asks to re-take line citations to a file whose lines the change moved", () => {
    const section = sessionSection();
    for (const rule of [
      "When your change adds or removes lines in a file, then after the final merge of `rf/integration` and before the final commit, search the tracked files (`docs/`, `IMPLEMENTATION_PLAN.md` and code comments included) for line citations of that file.",
      "Search by the bare file name, which also matches the full path; check that each hit means your file, since names repeat across folders, and read the ranges (`:N-M`) and short `:N` references that follow it.",
      "Re-take the numbers of each moved citation in a current rule, description or code comment, including decision records and Known gaps that describe today's code, changing the numbers only.",
      "Leave earlier dated change-log lines as they are, although their numbers go stale and nothing checks them; the line your own change adds is not one of them.",
      "In `IMPLEMENTATION_PLAN.md`, change only your own task's lines and report other stale citations.",
    ]) {
      expect(section).toContain(rule);
    }
  });
});
