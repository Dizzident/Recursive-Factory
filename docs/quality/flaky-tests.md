# Flaky tests

Owner: Quality Manager. Written from the repository on 2026-12-23; later entries name their source. No test was run to find flakiness.

## How suspected flakiness is derived

- The finished-work check records the commit and the result of `npm test` (`inspectCheckout`, `lib/autonomy/finished-work.ts`; `recordTestRun`, `lib/playbooks/test-reruns.ts`). A timeout counts as failed, and its record is marked as one (`timedOut`).
- A commit with both a passed and a failed run is suspected flaky (`suspectedFlaky`). The daily quality pass receives these commits (`lib/playbooks/collectors/quality-signals.ts`).

## What history is missing

- Only finished-work checks record runs. Integration checks, `scripts/ci-local.sh`, GitHub CI and runs started by hand do not.
- A record names a commit, not a test, and only the newest 200 are kept (`MAX_TEST_RUNS`).
- A commit is suspected only if it was checked more than once.
- Recording began when the Quality Manager was added (it-726).
- Only the latest CI result per branch is kept (`lib/ci-watch/state.ts`), and the CI watch reads push runs only.
- A suspected commit can also come from a busy host (a time limit) or a difference in environment.

## Known cases with recorded evidence

| Where | What was recorded | Since then | Source |
|---|---|---|---|
| `tests/lint-config.test.ts`, first ESLint run | timed out at 10 s in the full suite, passed alone | limit of 60 s, 120 s since 2026-12-28 | commit f894d68 |
| Tests that run real git (not named) | took just over 5 s while other checks ran on the host, and over 20 s as root in GitHub CI (run 52208373782) | limit of 20 s, 120 s since 2026-12-28 | `vitest.config.ts` |
| The whole suite (no single test) | over the 10-minute check limit on a busy host; three merges failed | limit of 30 minutes | commit 321b56e, `docs/security/change-log.md` |
| Commit c9b482a7b782 (test not named) | one passed and one failed run, the last at 2026-12-26T01:21Z | cause unknown | finished-work test records, daily pass of 2026-12-26 |

`docs/decisions/0030-quality-manager-owner.md` also says timing tests were flaky on 2026-12-22, without naming them.

## Adding an entry

Give the test, what was seen, who or what saw it, and the commit or record. A fix is shown by more than one passing run (`AGENTS.md`, test isolation).
