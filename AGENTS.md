# AI Agent Instructions

Your task is to implement **Recursive Factory**. This application was specified and
designed by the user in a tool called Mowgli (https://mowgli.ai). This directory
contains the extracted contents of the Mowgli export.

## Package Contents

This package contains:
- `SPEC.md`: Complete application specification including user journeys, data model, and frontend screens
- `screens/*.tsx`: React + Tailwind design mockups for each screen (static,
  non-functional - use this as STRICT design reference as you go, but wire it up
  properly)
- `screens/images/`: Images used in the designs

## How to Proceed

### If IMPLEMENTATION_PLAN.md does not exist:

Before writing any code, interview the user to understand their level of
technical prowess, project context, and technical preferences.

Start off by understanding if the contents of this package are standalone, or
integrate with some existing project or codebase.

If the app is designed in a mobile fashion, understand if the user wants an
ordinary React PWA, an Expo app (very common), or a native mobile app.

Make sure you understand the scope (frontend, backend, database, auth,
deployment) and suggest good options if the user is non-technical (Next.js/Expo,
Supabase, Vercel).

Ask about any specific conventions or patterns they follow.

If you have tools for asking user questions, use them.

After gathering requirements, create `IMPLEMENTATION_PLAN.md` with:
- User context
- Technical stack summary
- Detailed implementation tasks organized vertically, by user journey (from the spec)
- Checkboxes for each task so progress can be tracked
- File structure plan

### If IMPLEMENTATION_PLAN.md exists:

Continue implementation according to the plan:
1. Read the plan and find the next uncompleted task
2. Implement one chunk of work, following the spec and using the screen designs as reference
3. Mark the task as complete with [x]
4. Move to the next task

## Important Notes

- The screen `.tsx` files are **design mockups only** - they render static data and have no real functionality
- The user has signed off on their visual appearance in Mowgli, so use them
  extensively as visual reference + copy styling, but implement real data binding
  and state management
- The `SPEC.md` is the source of truth for behavior and requirements
- When implementing a screen, refer to both the spec (for behavior) and the
  `.tsx` file (for design)
- Use `better-sqlite3` for all database access (application runtime and tests).
- When you run a production build, also build the Docker container and deploy
  the updated app container so the user can verify the running version.

## Logging Style

- Server/runtime logging must use `getLogger(\"<scope>\")` from `lib/logging/logger.ts`; do not use raw `console.*` in server code.
- Client/browser logging must use the thin wrapper in `lib/logging/client-logger.ts`.
- All server logs must emit to both console and file (daily-rotated files under `RF_LOG_DIR`).
- Rotation/retention policy is mandatory: `app-%DATE%.log`, `YYYY-MM-DD`, and 14-day retention (`RF_LOG_RETENTION_DAYS=14`).
- Use structured logs with context metadata for operations: include `requestId`, and when applicable `userId`, `projectId`, `sessionId`, `runtimeSessionId`.
- Route handlers and server actions must emit lifecycle request logs (`request.start`, `request.end`, `request.error`) via `lib/logging/request-log.ts`.
- Error logs must include sanitized error details via `serializeError(error)` and operation context.
- Never log secrets or credentials. Fields containing `token`, `password`, `secret`, `authorization`, `cookie`, or API keys must be redacted.
- Logging changes require tests covering rotation settings, redaction behavior, and stable error serialization.

## Working in a Recursive Factory session

- Sessions run as a per-project Unix user. The environment holds no `RF_*` settings and no app secrets (see `withProjectEnv` in `lib/project-user-runtime.ts`). The app's data and logs under `/srv/recursive-factory` are not readable, on purpose.
- Commands run inside a session, including an `npm test` or `npm run typecheck` you start yourself, may or may not have a Claude login; never assume either. A `claude` command may report Not logged in. The checks the app runs itself on finished and integrated work run without a Claude login (`runAsProjectUserAsync` in `lib/project-user-runtime.ts`). Do not run `claude` to find out, and make no real CLI call from a session: it can cost money outside the cost ledger. Plan any task that needs a real call as a step a person runs; build and test with fakes and report that step as not done. Never write login values to files, logs, commits or messages.
- If `node_modules` is missing, run `npm ci` (dev dependencies included).
- A git identity is already configured for the agent. Never set git config or use the user's identity.
- Before relying on an external CLI flag or JSON field, confirm it with `--help` or one small real call instead of assuming. For `claude`, use only `--help` or `--version`; anything that needs a real call goes to a person.
- Run `npm run lint`, `npm run typecheck` and `npm test` before committing. Tests must not leave files outside their own temp dir. To check, run `npm run test:leftovers`: it runs the tests with a private TMPDIR and fails on failed tests or anything left there, listed as counts by prefix. Do not list /tmp, which other sessions share. If it keeps the directory, report the full path it prints and that it may hold sensitive data. This check does not see files written to hard-coded paths outside TMPDIR. If you save the test output, write it to a file in a second `mktemp -d` directory, never to a path such as `"$t.log"` beside the scratch directory, since `rm` is denied and the file will stay. The second directory keeps the leftover count clean; report its full path, because the log remains in it. Send test output to a file in this way and print only its tail, and check the test command's own exit status, not that of a pipe or `tail`, because a short tail can hide a failure.
- Writing tests: `tests/setup.ts` resets the database in `beforeEach`, so seed in `beforeEach` or inside the test, not in `beforeAll`. GitHub CI runs `npm test` as root inside the Docker image, where code that switches to a project's user (`process.getuid() === 0`) must reach its folders: create code roots and checkouts with `makePassableTempDir` (`tests/temp.ts`), give a test repository to the project's user when running as root, and skip (`describe.skipIf(process.getuid?.() === 0)`) only tests that stand in for root-only commands. When a rendered page can include `AutoRefresh` (directly or through a shared component), mock `@/components/auto-refresh`, and mock `next/link` as the existing page tests do. After changing a shared page or component, search `tests/` for its import and run those files; this does not replace the full `npm test` before committing.
- Test isolation (this is about test runs only): All test files in one `npm test` run share the same RF_* paths (`tests/global-setup.ts` sets them once; values already set in the shell are kept). `RF_SOURCE_CODE_ROOT`, `RF_RUNTIME_DATA_ROOT` and `RF_USER_HOME_ROOT` override the matching stored system settings, so changing the setting does nothing while the variable is set. A test that needs its own code root creates its own directory under TMPDIR (`makeTempDir` from `tests/temp.ts`), calls `vi.stubEnv("RF_SOURCE_CODE_ROOT", dir)`, and must call `vi.unstubAllEnvs()` in `afterEach` or `finally`, so it runs even when the test fails. Never point the root at a real host path for file work, and delete only inside your own directory. When fixing an intermittent failure, assert that the isolation took effect (for example that `getSystemSettings().sourceCodeRoot` equals your directory) or run the colliding test files together several times. One passing run is not evidence.
- A change that adds or alters a dependency in `package.json`, or otherwise changes something Security reviews (sign-in, secrets, sandbox, git, logging, containers, host scripts), adds one line at the top of the list in `docs/security/change-log.md` in the same commit. The exact format is `- YYYY-MM-DD, <session id>: what changed; why it is acceptable`, with the session id taken from the branch `rf/session-<id>`. A line for a change that weakens a check also says that it is a weakening (`docs/security/policy.md` §7), and who accepted it and when (for example, a person at plan approval, with the date). If no person has accepted it yet, the line says so; never record an approval that did not happen. Any count or "all X do Y" claim in the line names how it was measured (the command or function, and the commits compared) or lists the items. A line that records a new or changed rule in a `builder-instructions.md` file also says that it is prompt text only and changes no code, access or gate, names what the rule asks for that the app does not check, and says that it takes effect for planners and builders only once the instruction gate accepts it. Adding or changing a rule in any `docs/*/builder-instructions.md` that concerns Security is a change Security reviews (every rule in `docs/security/builder-instructions.md` does; in another file, a rule about something Security reviews): the same commit adds a line to `docs/security/change-log.md` saying the new or changed rule is prompt text only and not in force until the instruction gate accepts it, and whether a person has accepted it (`docs/security/policy.md` §1: a rule can take effect on the owner's review alone only when it is added to a file whose first version a person accepted and no check finds anything in an added line; anything else needs a person's yes). When a change-log line cites test or diff evidence, it names the one commit it was taken from, after a merge of `rf/integration`. A list of changed files is the exception: it does not cite the `rf/integration` base commit. Measure it from the session's own non-merge commits (`git show --stat <commit>`) and from what the session changed by hand in its merge commits (`git show --remerge-diff --stat <merge>`), naming each such commit. The commit that adds the line cannot contain its own hash, so write 'the commit that adds this line' and measure it before committing with `git diff --cached --stat`.
- Prefer the Write and Edit tools for creating and changing files. After any bulk scripted edit or heredoc file creation, verify with `git status` and `ls` that every expected file exists, and with `git diff` that every intended change was applied: a blocked or partly matching command can leave work undone without saying so.
- Before adding an exported helper to `lib/mock-db.ts`, grep `lib/mock-db.ts` for the name and for similar existing functions, and reuse what is there. A reused helper must keep its existing password hashing, encryption and redaction; never add a parallel helper that skips them.
- `rm`, `sudo` and the paid smoke check (`npm run smoke:reviewer-schemas`, `scripts/smoke-reviewer-schemas.mjs`) are denied; never run the smoke check by any route (it makes paid calls). To clean temp files, have the code under test remove them itself, or report the leftovers to the user. Never put `rm` or other cleanup in a command chain that commits (for example after `git commit`): a denial can block the whole chain. Chain only the checks and the commit; leave temp files that the code did not remove and report their full paths.
- Debug scratch files never go in the working tree. Create a scratch directory only with `mktemp -d` (private, mode 0700) and write inside it; never use a fixed or guessed path under /tmp, which other users on the host could read or replace. Never put secret values, tokens, cookies or authorization headers in scratch files. Write other sensitive debug output only from a script or test that deletes it itself before it exits, so it is gone before the session ends. `rm` is denied, so have the code that uses a scratch directory remove it when the work is done. If anything is left behind, do not work around the denial: report its full path to the user so a person can delete it, and say if it may hold sensitive data.
- Do not run a command that reads stdin when nothing feeds it (for example a bare `cat >` or `cat > /dev/null`): it waits until the tool times out. Run multi-step scripts with `< /dev/null`, except where the command takes its input from a heredoc or pipe, which that redirect would replace. Give each step of a long loop its own `timeout`, and treat a timed-out step (exit status 124) as a failure.
- For edits spanning several files, run `npx tsc --noEmit` after editing each file, not after a batch of scripted (for example Python) replacements.
- When a change makes a safety gate, hard stop, redaction, access or authorization check ask, refuse or redact less often, first write tests for sentences or inputs that try to slip through it, including ones that remove a protection (negated safeguards such as `will not require a password`, and double negations), showing what must still be caught. Before finishing, have an unanchored review pass (given the rule and the diff, not your reasoning) try to get past it.
- When code decides something from text (Security relevance, a hard stop, redaction, which rule applies) and also shortens, cleans or overwrites that text, decide on the full new input and the stored values first, and keep the verdict. Before finishing, list every input the decision reads and every place that cuts or replaces one, including records written by older code, and add a test for each where the deciding word is in the part cut or replaced.
- For any change to authorization, approval or review gating, stricter or not, list the ways to bypass it, including who can approve, self-approval, edits to the graph or to flags (for example a `join` flag, an added step or a rewired edge) and stale approvals (given for an earlier version, plan or commit). Before finishing, add a test for each that fails while the bypass is open (for one already closed, see it fail with the guard removed in a scratch copy, never in the working tree) and passes with it closed. If one of these cannot apply, say why in the completion report.
- Before reporting work done, for every refusal or check your change adds, including each layer of a defence in depth, name the test that gets past all earlier checks and is stopped by this one. Show that it fails in a throwaway copy with only that check removed; never remove or disable a check in the working tree. Where you cannot, list the check as untested in your report and do not claim a test covers it. Make the copy from the tracked files plus the change under test, in a directory from `mktemp -d`, not a git worktree, with no secret or env files, and with `node_modules` installed or linked. Reuse one copy, restore each check before removing the next, run only the named test there, and report the copy's full path, since `rm` is denied.
- When app code that runs as root reads a path an agent can write (such as a session worktree or the shared checkout), assume the agent can change it between the check and the use. Before finishing, verify against the code each absolute security claim your change adds or affects in code comments, `docs/security/change-log.md` and owner documents (for example "never", "no file is opened", "not followed"), including under such a change. State any remaining race or exception where the claim is made, and record it under Known gaps in `docs/security/threat-model.md`.
- When a document cites a file or mockup for a rule, or says all, only, none or except, search the cited files and the whole set (for example `screens/*.tsx`) for the quoted text or class before committing. Name the exceptions you find, or say the rule has no source behind it. Checking that a cited file exists is not enough.
- Before committing a document line you add or change that says what app code does, reads or checks, or does not do, search for every code path that uses that input or data and read it. This includes `Enforced by` cells in `docs/architecture/conventions.md`. A negative claim (`does not read`, `nothing checks`) needs that search too.
- In `IMPLEMENTATION_PLAN.md`, tick or edit only the checkbox lines of your own task. Never tick, reword, reorder or reformat another task's lines; record new work as new lines. The file is union-merged, so two edits of one line are both kept.
- Before adding a Known gap to `docs/security/threat-model.md`, run `git merge rf/integration` (if that branch exists). Add the gap as a new last item with the next free number. Never renumber or reorder existing gaps, which are cited by number; edit an existing gap only when your task changes that risk. If a later merge conflicts there, keep both sides' gaps, give your own new gap the next number and update your references to it.
- Several sessions of one project run at once, each in its own git worktree (`code/<projectId>/worktrees/<sessionId>`, already on its branch). Work only inside your working directory, stay on your branch, and do not create or remove worktrees: other sessions are working in theirs on the same repository. A session may be sent back with a message to update onto `rf/integration` (`git merge rf/integration`; the branch is in the same repository, there is no network). See `docs/PARALLEL_SESSIONS.md`.
- Before the first change to `lib/autonomy/dispatcher.ts`, if `rf/integration` exists, commit any work so far (under the usual commit rules) and run `git merge rf/integration` (never rebase). Parallel work there has conflicted at integration.
- Your Claude process is owned by the **agent host** (`docs/AGENT_HOST.md`), a separate long-lived container reached over a root-only socket you cannot see or use. A restart or deploy of the web app does not interrupt you; an update of the host pauses you at the end of your turn and resumes you with `claude --resume` and a short message ("check `git status`, the branch and `git log`, continue the approved plan"): when that message arrives, do not redo committed work and do not expect your original instructions again. Never try to reach the socket, the deploy scripts or Docker: they are the operator's.
- Owner playbooks own parts of this project's documentation in the repository (for example `docs/architecture/**`, `docs/decisions/**`, `docs/security/**`; your execution prompt lists them). Before changing code, read the owner documents that relate to your change and follow them. Changing an owned document needs that owner's approval: when you finish, the owners of the areas you touched review your diff and may send the work back with reasons (fix them) or ask a person. Keep changes to owned documents small and say why in the commit message. See `docs/OWNERS.md`.
- Parallel sessions can take the same data schema version. In tests that expect the latest version, compare to `CURRENT_DATA_SCHEMA_VERSION`, not a literal number; setting an old number to simulate an old database is still fine.
- Keep each upgrade step self-contained and safe to run twice and on an empty database, and bump the number in both `lib/mock-db.ts` and `scripts/run-data-upgrades.mjs`.
- After merging `rf/integration`, check that your upgrade step is still exactly one above the version there (`git show rf/integration:lib/mock-db.ts`): two identical bumps can merge without a conflict. To renumber, update the step's function name, its `applyUpgradeStep` entry, both version numbers, and the version text and table in `docs/architecture/data-model.md`.
- Never report work done with uncommitted changes. Commit them after the checks. Do not revert or discard changes to meet this rule: if you cannot commit them, do not report the work done; leave them, name them in your report and say why. If nothing needed changing, say so and make no edits. Never commit scratch output, leftovers or anything that may hold sensitive data to meet this rule: leave it, name it in your report and say a person must handle it.
- Every claim that something is unchanged, kept or not built, in a change-log line, a document or a report, cites `file:line` on the final commit. When your change adds or removes lines in a file, then after the final merge of `rf/integration` and before the final commit, search the tracked files (`docs/`, `IMPLEMENTATION_PLAN.md` and code comments included) for line citations of that file. Search by the bare file name, which also matches the full path; check that each hit means your file, since names repeat across folders, and read the ranges (`:N-M`) and short `:N` references that follow it. Re-take the numbers of each moved citation in a current rule, description or code comment, including decision records and Known gaps that describe today's code, changing the numbers only. Leave earlier dated change-log lines as they are, although their numbers go stale and nothing checks them; the line your own change adds is not one of them. In `IMPLEMENTATION_PLAN.md`, change only your own task's lines and report other stale citations.
- Planners: put any step that needs a person's acceptance in its own task, or in its own plan step with a fail-closed option, so the other steps can be built without waiting for it. Splitting a plan changes only how work is split: it does not clear, defer or skip any hard stop. A split task or step that needs a person, or that touches a credential, deletion, access or policy, still goes to a person as its own plan would. Splitting does not let owners accept the other steps while a person's step is pending.
