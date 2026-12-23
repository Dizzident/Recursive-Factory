# Quality rules

Owner: Quality Manager. The three rules of the Quality Manager (`QUALITY_MANAGER_TEMPLATE`, `lib/playbooks/owner-templates.ts`). The Quality Manager's review reads code and runs nothing; the app checks that a finding carries evidence, not that it is true (`docs/decisions/0030-quality-manager-owner.md`).

## 1. Every new test is seen to fail without its change

**Not enforced.** The execution prompt asks a builder to see a regression test fail, or to report that it was not (`buildExecutionPrompt`, `lib/claude/session-plan.ts`). No check reads whether that happened (`docs/architecture/conventions.md`: written only).

## 2. No test depends only on timing

**Not enforced.** No check looks for it. The time limits (`vitest.config.ts`, `TEST_TIMEOUT_MS`) stop hangs; they do not find timing-dependent tests. Known cases: [flaky tests](flaky-tests.md).

## 3. Behaviour is checked both as root and as the project's user

**Enforced only for the project's user.** The finished-work and integration checks run the tests as that user. Root runs come from `scripts/ci-local.sh`, a hand-started CI run or `npm run docker:test`; no app check waits for one. Nothing checks which tests are skipped for either user. See [test strategy](test-strategy.md).
