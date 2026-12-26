# Reflect once, on a cheaper model

**Status**: accepted
**Date**: 2026-12-22

## Context

Reflection was 34% of all spend (51.11 USD against 57.28 USD for the sessions). A session could be reflected on again after each hand-back or resume.

## Decision

A session is reflected on at most once, when it first ends (a skipped one is looked at again when it next ends). The run uses `sonnet` (`RF_REFLECTION_MODEL`) with a spend cap per run (`RF_REFLECTION_MAX_BUDGET_USD`): 0.50 USD in the code, 2 USD as `docker-compose.yml` deploys it. Completed sessions whose recorded session spend is under 0.25 USD are skipped; failed sessions and sessions with no recorded cost are not. A run stopped by the cap or a restart is `failed` and only a person retries it.

## Later additions

While the open task backlog is at or over `RF_REFLECTION_BACKLOG_LIMIT` (default 20), completed sessions with an odd id number are skipped, unless a person asked for the reflection (`lib/claude/session-reflection.ts`).

**2026-12-26 (it-1006, s-1601): sessions that were never sent back are not reflected on.** A completed session is skipped when the app's records show exactly one finished developer turn, evaluated and the latest, and nothing that sent the work back (`sentBackState` in `lib/claude/session-reflection.ts`).

- Sent back means: an integration hand-back or a person's integration retry, a hand-back of an acceptance or owner review step in any of the session's delivery runs, or a "keep going" answer about its finished work. Changes the owners asked for in a plan before work started do not count.
- Anything unclear is reflected on: no delivery run, a run attached to work already in progress (`upgrade`), another number of turns than one, a latest turn that failed, still runs or was not evaluated, and records that cannot be read. Failed sessions and a person's retry are never skipped by this rule. The rules for short sessions and a large backlog are unchanged.
- `sentBackCount` (`lib/team-manager/detect.ts`) is not used: its counts of review and integration send-backs are cleared once the work passes, so an accepted session that was sent back can read 0, and it also counts failed checks.
- Who decided: the operator approved the plan on the owners' verdicts (2026-12-26 06:19 UTC).

Limits:

- A session that stumbled and then finished in one good turn can be skipped: a turn that broke off is not evaluated and leaves no trace in the delivery run.
- A chat message sent while the agent still works, or within about 5 seconds of the end of its turn (`EVALUATION_DELAY_MS` in `lib/autonomy/turns.ts`), can end up in one evaluated turn. That correction is not seen, and the session can be skipped.
- A session that merged `rf/integration` in a turn of its own has two turns and is still reflected on, so the saving is smaller than the number of clean sessions suggests.
- Lessons from clean sessions are lost, and fewer reflections may file fewer useful tasks.
- Known gap: when a skipped session is handed back and its agent cannot be started, `handBack` (`lib/integration.ts`) puts it back to completed without queuing the reflection. The page then shows "Reflection queued…" until the app restarts (`recoverPendingReflections`) or the session is handed back again and ends normally. The older skip rules already allowed this; this rule makes it more frequent.

**2026-12-26 (operator): a summary instead of a fork.** The reflection no longer resumes a fork of the session's conversation. It gets a summary the app builds from its records, at most 30,000 characters before quoting (`sessionSummary` in `lib/claude/session-reflection.ts`). The operator counted 163 runs in 4.3 days, 138 of them costing more than 0.50 USD, because the first request already carried the whole conversation. (0.50 USD is the cap in the code; the deployed default is 2 USD, and which cap each of those runs had was not checked.) Model, cap and turns are unchanged. Limit: what the records do not hold, such as detours inside one turn, is not reflected on.

The model stays `sonnet`. The comparison behind it-1006 does not show that `sonnet` is worse: the model was first stored on 2026-12-25 (it-915), after `sonnet` became the default, so the runs with no recorded model may include `sonnet` runs. The cost summary now says so, and says which models still have open tasks.

## Consequences

- Work done after the first reflection (a conflict hand-back, a resume after a failure) is not reflected on.
- Until 2026-12-26 a large resumed transcript could hit the cap and show as failed. The input is now bounded; the turns the run takes are not part of that bound.
- The cost summary playbooks read compares reflection spend with what became of the tasks it filed.
