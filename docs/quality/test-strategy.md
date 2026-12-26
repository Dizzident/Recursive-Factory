# Test strategy

Owner: Quality Manager. What runs the tests today, as which user, and what nothing checks. Written from the code on 2026-12-23; nothing here was observed by running CI.

Related: [quality rules](quality-rules.md), [flaky tests](flaky-tests.md), [user journeys](user-journeys.md) (each step with its tests, or "not covered").

## Commands

`package.json`: `npm test` (Vitest), `npm run typecheck`, `npm run lint`, `npm run test:leftovers`, `npm run docker:test` (the suite in the `test` image). `npm run smoke:reviewer-schemas` makes paid calls and is for a person only.

## Where checks run

| Check | When | Runs | User |
|---|---|---|---|
| Finished work (`inspectCheckout`, `lib/autonomy/finished-work.ts`) | a session's turn ends with commits and a clean worktree | typecheck, test, lint | the project's user |
| Integration (`integrateOne`, `lib/integration.ts`) | accepted work is merged into `rf/integration` | typecheck, test, lint (each only if the script exists); `npm ci` first if needed | the project's user |
| `scripts/ci-local.sh` | the operator, before moving `main` | image builds, smoke starts, token isolation, lint, test | tests run as root in the image |
| `.github/workflows/ci.yml` | every push to `main` and `rf/**`, pull requests, by hand | the same steps as `ci-local.sh` | tests run as root in the image |

- Neither `ci-local.sh` nor `ci.yml` has an `npm run typecheck` step.
- `tests/ci-workflow.test.ts` keeps the two in step.
- The CI watch (`lib/ci-watch/`) reads push runs only, so it does not see pull-request or hand-started runs.
- App checks get no app secrets, no `RF_*` settings and no Claude login (`lib/project-user-runtime.ts`).
- The app running as root is what lets it switch to the project's user. See `docs/security/policy.md` §2.

## Isolation and helpers

- `tests/global-setup.ts` makes one temp root per run, points unset `RF_*` paths and `TMPDIR` into it, and removes the Claude login variables. Values already set are kept, as in CI.
- `tests/env-setup.ts` is the per-worker safety net. `tests/setup.ts` resets the database and in-memory stores before each test and removes temp dirs after it.
- `tests/temp.ts`: `makeTempDir`, and `makePassableTempDir` for folders a project's user must reach when tests run as root.
- `vitest.config.ts`: test files run one at a time; the per-test limit is 20 s.
- The rules for writing tests are in `AGENTS.md`.

## Leftovers

Every `npm test` fails if something is left in its per-run temp folder (`assertNoLeftovers`, `tests/global-setup.ts`). `scripts/check-test-leftovers.mjs` (`npm run test:leftovers`) adds a private outer `TMPDIR` and passes on only a few environment variables. Neither sees files written to fixed paths outside `TMPDIR`.

## Root and project user

The app's own checks never run the tests as root, so these run only in `ci-local.sh`, GitHub CI or `docker:test`: tests marked `skipIf(!isRoot)` (in `tests/agent-host-socket.test.ts`, `tests/agent-host-temp-folders.test.ts`, `tests/agent-host-temp-user.test.ts`, `tests/git-token-isolation.test.ts`, `tests/project-file-links.test.ts`) and the `describe.skipIf(process.getuid?.() !== 0)` groups in `tests/host-updater.test.ts` (another user's config file, state folder or status folder; a `.git` that is not the checkout owner's). The other tests in that file run either way, but switch users with the real `setpriv` only as root.

The reverse also happens: 14 test files have a `describe.skipIf(process.getuid?.() === 0)` group, so that group gives no protection as root. Single tests in `tests/owners-security.test.ts` and `tests/git-token-isolation.test.ts` are skipped as root too. List them with `grep -rn "skipIf\|runIf" tests`. `AGENTS.md` allows such a skip only for tests that stand in for root-only commands; which of these do was not reviewed here. `IMPLEMENTATION_PLAN.md` (it-751) records the follow-up.

## What nothing checks

- That a new test was seen to fail, or that a test does not depend on timing ([quality rules](quality-rules.md)).
- Coverage: no coverage tool is configured.
- Pages in a real browser: the dependencies include no browser test tool.
- Real Claude, GitHub or deploy behaviour: tests use fakes; real calls are steps a person runs.
