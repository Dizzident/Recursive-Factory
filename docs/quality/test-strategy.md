# Test strategy

Owner: Quality Manager. What runs the tests today, as which user, and what nothing checks. Written from the code on 2026-12-23; nothing here was observed by running CI.

Related: [quality rules](quality-rules.md), [flaky tests](flaky-tests.md), [user journeys](user-journeys.md) (each step with its tests, or "not covered").

## Commands

`package.json`: `npm test` (Vitest), `npm run typecheck`, `npm run lint`, `npm run test:leftovers`, `npm run docker:test` (the suite in the `test` image). The paid smoke check (`bash scripts/smoke-in-container.sh` on the server, `npm run smoke:reviewer-schemas`) is for a person only; `../PLAYBOOKS.md` says when.

## Where checks run

| Check | When | Runs | User |
|---|---|---|---|
| Finished work (`inspectCheckout`, `lib/autonomy/finished-work.ts`) | a session's turn ends with commits and a clean worktree | typecheck, test, lint | the project's user |
| Integration (`integrateOne`, `lib/integration.ts`) | accepted work is merged into `rf/integration` | typecheck, test, lint (each only if the script exists); `npm ci` first if needed | the project's user |
| `scripts/ci-local.sh` | the operator, before moving `main` | image builds, smoke starts, token isolation, lint, test | tests run as root in the image |
| `.github/workflows/ci.yml` | every push to `main` and `rf/**`, pull requests, by hand | the same steps as `ci-local.sh`, the tests in eight parts, each checking first that the parts together run every test file once (`scripts/check-test-parts.mjs`); the run passes only when every part and the image checks passed (job `ci-result`) | tests run as root in the image |

- Neither `ci-local.sh` nor `ci.yml` has an `npm run typecheck` step.
- `tests/ci-workflow.test.ts` keeps the two in step.
- The CI watch (`lib/ci-watch/`) reads push runs only, so it does not see pull-request or hand-started runs.
- App checks get no app secrets, no `RF_*` settings and no Claude login (`lib/project-user-runtime.ts`).
- The app running as root is what lets it switch to the project's user. See `docs/security/policy.md` §2.

## Isolation and helpers

- `tests/global-setup.ts` makes one temp root per run and removes the Claude login variables.
- `tests/env-setup.ts` gives each worker, so each test file, its own `TMPDIR` and its own directory for the unset `RF_*` paths below that root (`applyWorkerEnv`, `tests/env-setup-lib.ts`). They are named after `VITEST_WORKER_ID`, which is used once per run; Vitest gives a `VITEST_POOL_ID` to the next worker while the last one may still be stopping. `tests/parallel-isolation.test.ts` runs two files at the same time and checks that neither sees the other's database rows or files. `tests/setup.ts` resets the database and in-memory stores before each test and removes temp dirs after it.
- `tests/temp.ts`: `makeTempDir`, and `makePassableTempDir` for folders a project's user must reach when tests run as root.
- `vitest.config.ts`: up to 4 test files run at the same time; the limit for a test or hook is 120 s, unless the test sets its own. They run one at a time when an `RF_*` path is already set, since it is kept and shared, and as root, since the tests then create real users in the machine's account files (`canRunFilesInParallel`, `tests/env-setup-lib.ts`); and with `VITEST_MAX_WORKERS=1`, the switch for telling a collision between files from another failure. `scripts/ci-local.sh`, GitHub CI and `docker:test` meet the first two, so they still take the serial time; GitHub CI cuts it by running the files in eight parts side by side, each in a container of its own (`--shard`, split by the seconds in `tests/ci-test-seconds.json`, `tests/shard-balance.ts`). A run that shares a set path between several workers is refused (`tests/global-setup.ts`).
- The rules for writing tests are in `AGENTS.md`.

## Leftovers

Every `npm test` fails if something is left in a temp folder of the run, each worker's included (`assertNoLeftovers`, `tests/global-setup.ts`). `scripts/check-test-leftovers.mjs` (`npm run test:leftovers`) adds a private outer `TMPDIR` and passes on only a few environment variables (`VITEST_MAX_WORKERS` is one). Neither sees files written to fixed paths outside `TMPDIR`. `tests/hermetic-env.test.ts` checks that a leftover in a worker's temp folder fails the run.

## Root and project user

The app's own checks never run the tests as root, so these run only in `ci-local.sh`, GitHub CI or `docker:test`: tests marked `skipIf(!isRoot)` (in `tests/agent-host-socket.test.ts`, `tests/agent-host-temp-folders.test.ts`, `tests/agent-host-temp-user.test.ts`, `tests/git-token-isolation.test.ts`, `tests/project-file-links.test.ts`) and one `runIf` test each in `tests/delegate-trial.test.ts` and `tests/one-shot-isolation.test.ts` (who may write to the folder of a call). `tests/host-updater.test.ts` runs either way: as root it runs the updater as another user, since the updater refuses root.

The reverse also happens: 15 test files have a `describe.skipIf(process.getuid?.() === 0)` group, so that group gives no protection as root. Single tests in `tests/owners-security.test.ts` and `tests/git-token-isolation.test.ts` are skipped as root too. List them with `grep -rn "skipIf\|runIf" tests`. `AGENTS.md` allows such a skip only for tests that stand in for root-only commands; which of these do was not reviewed here. `IMPLEMENTATION_PLAN.md` (it-751) records the follow-up.

## What nothing checks

- That a new test was seen to fail, or that a test does not depend on timing ([quality rules](quality-rules.md)).
- Coverage: no coverage tool is configured.
- Pages in a real browser: the dependencies include no browser test tool.
- Real Claude, GitHub or deploy behaviour: tests use fakes; real calls are steps a person runs.
