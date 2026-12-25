# Reflect once, on a cheaper model

**Status**: accepted
**Date**: 2026-12-22

## Context

Reflection was 34% of all spend (51.11 USD against 57.28 USD for the sessions). A session could be reflected on again after each hand-back or resume.

## Decision

A session is reflected on at most once, when it first ends (a skipped one is looked at again when it next ends). The run uses `sonnet` (`RF_REFLECTION_MODEL`) with a spend cap per run (`RF_REFLECTION_MAX_BUDGET_USD`): 0.50 USD in the code, 2 USD as `docker-compose.yml` deploys it. Completed sessions whose recorded session spend is under 0.25 USD are skipped; failed sessions and sessions with no recorded cost are not. A run stopped by the cap or a restart is `failed` and only a person retries it.

## Later additions

While the open task backlog is at or over `RF_REFLECTION_BACKLOG_LIMIT` (default 20), completed sessions with an odd id number are skipped, unless a person asked for the reflection (`lib/claude/session-reflection.ts`).

## Consequences

- Work done after the first reflection (a conflict hand-back, a resume after a failure) is not reflected on.
- A large resumed transcript may hit the cap and show as failed; raise the cap if that is common.
- The cost summary playbooks read compares reflection spend with what became of the tasks it filed.
