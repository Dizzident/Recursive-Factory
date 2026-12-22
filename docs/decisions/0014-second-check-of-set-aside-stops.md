# A second check of set-aside hard stops, which can only add them

**Status**: accepted
**Date**: 2026-12-22

## Context

The hard-stop reading sets a mention aside when word lists read it as negated or protective. It reads words, not meaning, and reviewers needed three rounds to find sentences that remove a safeguard.

## Decision

At the plan gates, mentions that would be set aside are put to a cheap Claude one-shot (`lib/autonomy/policy-intent.ts`). The word rules stay the trigger and the check can only add a stop. It is on by default; `RF_HARD_STOP_JUDGE=0` turns it off. A failed, timed-out or over-budget check means a person is asked. No real call was made while building it: it is first exercised after deployment.

## Consequences

- No more negated sentences pass than before; a wrong answer from the check adds a false alarm.
- A paid call of at most 0.05 USD for each plan version with set-aside mentions, booked in the cost ledger as `plan`.
- Task dispatch and finished work still use the words alone.
- Letting the check overrule the word rules would need a new decision by a person.
