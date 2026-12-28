# Conventions

Owner: Architect. The rules a change must follow. "Enforced by" names what catches a break; **written only** means nothing does and reviewers must look. `scripts/ci-local.sh`, which the operator runs on the server before moving `main`, builds the shipped image (pruned of dev dependencies) and the `test` image (with them). On the shipped image it smoke-starts the built agent host until its socket answers, runs the token isolation check (`scripts/check-git-token-isolation.mjs --fresh-root`) against a fresh temporary root, which does not cover the live container, loads `better-sqlite3` and `node-pty`, and starts the web app until `/login` answers. In the test image it runs `npm run lint` and `npm test`, all files in one container. It does not run `npm run typecheck` as a separate step (the image build runs `next build`). CI (`.github/workflows/ci.yml`, on pushes to `main` and `rf/**`, on pull requests and by hand) does the same, but runs the unit tests in eight parts side by side, each building the test image and first checking that the parts together run every test file once (`scripts/check-test-parts.mjs`; `--shard`, split by measured time in `tests/shard-balance.ts`), and its last job (`ci-result`) fails unless the image checks and every part ran and passed; `tests/ci-workflow.test.ts` keeps the two in step. The host updater (`scripts/host-updater.sh`) runs neither: it deploys a commit of `main` only after every GitHub CI push run on exactly that commit passed.

## Before committing

| Rule | Enforced by |
|---|---|
| `npm run typecheck` and `npm test` pass | finished-work checks (`lib/autonomy/finished-work.ts`) and integration (`lib/integration.ts`); both also run lint (next rows) |
| Typecheck and tests are chained to the commit with `&&` | **written only** (the execution prompt asks for it; `tests/session-plan.test.ts` checks only the wording, and nothing enforces it) |
| Before reporting done, each condition a person set is checked against the code and its test, one by one; conditions only narrow the work | **written only** (the execution prompt asks for it and the report is the agent's own; `tests/plan-conditions.test.ts` checks only the wording, and nothing enforces it) |
| `npm run lint` passes | finished-work checks and integration (a project without a `lint` script is skipped; warnings alone pass) and CI |
| Tests leave nothing outside their temp dir; check with `npm run test:leftovers` (a private `TMPDIR`) | the test run fails on anything left in a TMPDIR of the run, one per test file (`tests/global-setup.ts`, `tests/temp-guard.test.ts`); running the script is **written only** (`AGENTS.md`), as are writes to a hard-coded path or by a child started without TMPDIR |
| Prefer Write/Edit; verify that bulk scripted edits and heredoc files were applied (`git status`, `ls`, `git diff`) | **written only** (`AGENTS.md`); `tests/agents-instructions.test.ts` checks that the instruction is there, not that it is followed |
| Stay in your worktree and branch; never push; never set git config | no GitHub credentials in sessions; the rest **written only** |
| Commit after each plan phase and post a one-line status after each commit and before any full test run; secrets still never go into commits or messages, and hard stops still wait for a person | **written only** (the execution prompt asks for it; `tests/session-plan.test.ts` checks only that the sentences are there) |
| A production build is followed by building and deploying the app container | **written only** (`AGENTS.md`); the host updater deploys tested `main` (`scripts/host-updater.sh`), the operator by hand otherwise |
| Tick `IMPLEMENTATION_PLAN.md`; follow `SPEC.md` for behaviour | **written only** |
| A test meant to catch a regression has been seen to fail; otherwise don't claim it would | **written only** (the execution prompt asks for it; `tests/session-plan.test.ts` checks only that the sentence is there) |
| A change that makes a safety, hard-stop, redaction, access or authorization check ask, refuse or redact less often starts with tests of inputs that try to slip through, and gets an unanchored review pass before finishing | **written only** (`AGENTS.md`); `tests/agents-instructions.test.ts` checks that the instruction is there, not that it is followed |
| Before reporting done, each new refusal or check, including each layer of a defence in depth, has a named test that reaches it and fails in a throwaway copy with only that check removed, or is listed as untested | **written only** (`AGENTS.md`); `tests/agents-instructions.test.ts` checks that the instruction is there, not that it is followed |
| Assume an agent can change a path it can write between a root check and use; verify absolute security claims against the code, state remaining races or exceptions and record them as threat-model known gaps | **written only** (`AGENTS.md`); `tests/agents-instructions.test.ts` checks that the instruction is there, not that it is followed |
| A document line about what app code does or does not do, including an `Enforced by` cell, is checked by reading the code paths first | **written only** (`AGENTS.md`); `tests/agents-instructions.test.ts` checks that the instruction is there, not that it is followed |
| Facts a task depends on (file names, symbols, test helpers, version numbers) are checked against the code before planning and before changing code, and mismatches are reported | **written only** (the plan and execution prompts ask for it; `tests/session-plan.test.ts` checks only the wording, and nothing enforces it) |
| A later request to merge `rf/integration` ends with a completion report, even if the merge changed agent instruction files | **written only** (the execution prompt and the hand-back message ask for it; `tests/session-plan.test.ts` and `tests/integration-branch.test.ts` check only the wording; the app reads the final message to spot a question, blocker or other request for a person, and may show it to people; it does not take the report as proof, and its own checks of handed-back work (branch contains `rf/integration`, typecheck, tests, lint) stay the control) |
| The builder's final `rf/integration` merge and check is done once per request that ends in a report, and a branch that moves during the checks is not merged again; work the app sent back to update still has to contain the current `rf/integration` | **written only** (the execution prompt asks for it and `tests/session-plan.test.ts` checks only the wording; the app does not count the merges or check the reported commit; it checks that the branch contains `rf/integration` only for handed-back work, `lib/autonomy/finished-work.ts`, and integration merges each accepted branch onto `rf/integration` and runs the checks the project has, `lib/integration.ts`) |
| A review send-back asks the builder to fix every case of the broken rule in its own change and list what was searched | **written only** (the owners' send-back and the `changes_requested` hand-back ask for it, `REVIEW_RULE_INSTRUCTION` in `lib/integration-state.ts`; `tests/review-send-back-rule.test.ts` and other tests check only the words sent, and there is no check known that the builder follows them) |
| No command waits on stdin with nothing feeding it; multi-step scripts run with `< /dev/null`; each step of a long loop has its own `timeout` | **written only** (`AGENTS.md`); `tests/agents-instructions.test.ts` checks that the instruction is there, not that it is followed |
| Before the first change to `lib/autonomy/dispatcher.ts`, commit any work so far and merge `rf/integration`, if it exists (never rebase) | **written only** (`AGENTS.md`); `tests/agents-instructions.test.ts` checks that the instruction is there, not that it is followed |
| Code that decides something from text it also shortens, cleans or overwrites decides on the full new input and the stored values first and keeps the verdict; each input read and each cutting or replacing place, older records included, is listed and tested with the deciding word in the part lost | **written only** (`AGENTS.md`); `tests/agents-instructions.test.ts` checks that the instruction is there, not that it is followed |
| A claim in a report or about security that something is unchanged, kept or not built cites `file:line` on the final commit; numbers that a later change moves are not re-taken (decision 0060) | **written only** (`AGENTS.md`); `tests/agents-instructions.test.ts` checks that the instruction is there, not that it is followed |

## Data

| Rule | Enforced by |
|---|---|
| Database access uses `better-sqlite3` through `lib/db/connection.ts` | **written only** (`AGENTS.md`) |
| A data schema bump changes both `lib/mock-db.ts` and `scripts/run-data-upgrades.mjs` | `tests/data-schema-version.test.ts` |
| Upgrade steps are idempotent; old databases are upgraded, newer ones refused | `runDataUpgrades`, `tests/data-upgrades.test.ts` |
| A schema step stays renumberable: latest-version assertions use `CURRENT_DATA_SCHEMA_VERSION`, and after merging `rf/integration` the step is still one above its version | `lib/integration.ts` hands back a branch whose bump collides with `rf/integration` (parallel projects; the number only, not the step), `tests/integration-branch.test.ts`; latest-version assertions are **written only** (`AGENTS.md`) |
| Before adding an exported helper to `lib/mock-db.ts`, search for an existing one and keep its hashing, encryption and redaction | `AGENTS.md`; `tests/agents-instructions.test.ts` checks that the instruction is there, not that it is followed |
| A write or delete of a session, attention item or playbook run goes through `upsertRecord` or `deleteRecord`, which bump the change counter open pages poll; a new type a live screen lists is added to `WATCHED_TYPES` | `tests/change-counters.test.ts` for the three types; no other SQL writes them is **written only** |
| A background job names its project when it is queued (`projectId` of `enqueueBackgroundJob`), so project cleanup waits for it | the type check requires the field; `tests/project-cleanup.test.ts` covers a manual plan, an owner run and a playbook run |
| Ids come from `nextSequentialId` | `tests/record-ids.test.ts` covers the function; use of it is **written only** |
| A screen or API list of a type that grows is a capped, paged query, and its counts are count queries; jobs that need every row (dispatch, budgets, triage, reflection, collectors, owner review, duplicate checks) read completely | `tests/list-scale.test.ts` for the lists it names; that a new list follows is **written only** |

## Next.js module copies

Next.js may load a module more than once (instrumentation hook, routes, pages).

| Rule | Enforced by |
|---|---|
| Process-wide state (queues, timers, locks, listeners, reservations) lives on `globalThis.__rf*`, never in a plain module variable | **written only**; pattern in `lib/scheduler.ts`, `lib/startup.ts`, `lib/claude/background-jobs.ts`, `lib/dispatch/events.ts`, `lib/parallel/capacity.ts` |
| Do not rely on `instanceof` for errors that cross module copies | `tests/agent-host-error-copies.test.ts` (agent host errors only) |
| Data layer code notifies the dispatcher through `emitDispatchEvent`, not by importing it | **written only** (`lib/dispatch/events.ts`: avoids an import cycle) |
| Change session status with `transitionSession`, which runs the session-end steps | **written only** (`lib/session-lifecycle.ts`) |

## Access

| Rule | Enforced by |
|---|---|
| Every server action and API route checks who is calling inside its own body (actions are public POST endpoints) | `tests/server-action-auth.test.ts` and other tests for the actions they cover; the Security audit's authorization scan; no blanket guard |
| Project data needs membership (`requireProjectAccess`, `hasProjectAccess`) | per call site |
| Playbook management needs `admin` or `power_user` and project access | `lib/playbooks/access.ts`, `tests/playbooks-actions.test.ts` |
| A list query takes a scope built on the server from the signed-in user (`lib/list-scope.ts`), never from a URL, cursor, search or client input. It is an extra filter and never replaces a page's, action's or route's own check | `tests/list-access.test.tsx`; that a new list takes one is **written only** |

## Logging

| Rule | Enforced by |
|---|---|
| Server code logs with `getLogger("<scope>")`; no `console.*` | **written only** (`AGENTS.md`) |
| Browser code logs with `lib/logging/client-logger.ts` | **written only** |
| Route handlers and server actions log `request.start`, `request.end`, `request.error` (`lib/logging/request-log.ts`, `lib/actions/run-action.ts`) | `tests/request-log.test.ts` covers the helpers; use is **written only** |
| Include `requestId`, and `userId`, `projectId`, `sessionId`, `runtimeSessionId` when they apply | **written only** |
| Errors are logged with `serializeError(error)` | **written only** |
| Files `app-%DATE%.log`, daily, 14 days (`RF_LOG_RETENTION_DAYS`), plus console | `lib/logging/logger.ts`, `tests/logger.test.ts` |
| Secret keys and token shapes are redacted | `redactMeta`, `tests/logger.test.ts`, `tests/playbooks-redaction.test.ts`; see `../security/policy.md` |
| Logging changes come with tests for rotation, redaction and error serialisation | **written only** |

## Agent runs

| Rule | Enforced by |
|---|---|
| Spawn project processes with the environment from `withProjectEnv`, never `process.env` | `tests/project-user-runtime.test.ts`; call sites reviewed by Security |
| The app reads, writes, moves or removes files in a project's home or checkout as that project's user, through `lib/project-files.ts`, never as root | `tests/project-file-links.test.ts` for the converted paths; new call sites **written only** (what is not converted: threat-model gap 23) |
| Maintenance commands run through `runAllowlistedCommand` (`lib/maintenance-command.ts`) get only an allowlisted environment, with no app secrets or Claude login; a new variable is added to the allowlist explicitly. The dependency audit is also given that list, as an exception to `withProjectEnv` above: it runs as the project user through `runAsProjectUserAsync` with `maintenanceEnv`, plus that user's HOME, USER and LOGNAME and minus every proxy value (`../decisions/0024-npm-audit-as-project-user.md`) | `tests/scheduler-command-env.test.ts`, `tests/npm-audit-project-user.test.ts` |
| Git commands that carry a GitHub key run only through the git-user path (`runAsGitNetworkUser`, `lib/git-network.ts`), never as a project user and never with the key in arguments | `tests/git-network.test.ts` (records every spawn); `runGit` refuses network commands, `tests/git-worktrees.test.ts` |
| One-shots are read-only, or have no tools at all, and are started so that they load nothing by themselves from the project: no settings, hooks, MCP servers, plugins, skills, agents or instruction files. A call that needs `CLAUDE.md` or `AGENTS.md` gets them quoted from a recorded commit, each object checked against its id, and does not run when they cannot be checked (`lib/claude/project-instructions.ts`). The login is the project's stored one when it is the one the app recorded saving; a stored one that is not, or a recorded one that is gone, refuses the call; the deployment's is used only where the project has neither (`lib/claude/one-shot-login.ts`); a new caller goes through `runClaudeOneShot`. Every call is a new conversation in a private home | `lib/claude/one-shot.ts` and `lib/claude/one-shot-isolation.ts` build the arguments, environment and home, `tests/one-shot-isolation.test.ts`, `tests/one-shot-login.test.ts`, `tests/project-instructions.test.ts`; what the CLI does with them: `../security/threat-model.md`, gap 95 |
| `rm`, `sudo` and the paid smoke check are denied in sessions, and `AGENTS.md` says so | `DEFAULT_DISALLOWED_TOOLS`, `tests/agents-instructions.test.ts` |
| Text from outside the app (CI logs) is marked with `lib/untrusted-text.ts` where it enters a task or brief, and never chooses a branch or a starting point | `parseBriefBranches` ignores marked lines, `tests/git-worktrees.test.ts`; that a new source is marked is **written only** |
| Confirm an external CLI flag or JSON field before relying on it | **written only** |
| A host protocol change older peers would misread bumps `PROTOCOL_VERSION` | peers refuse another version; the bump itself is **written only** |
