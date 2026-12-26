# 0053. Why a failed session ended is stored apart from `closedReason`

- **Status:** proposed
- **Date:** 2026-12-26

## Context

Most "Failed" sessions in the list were plans a person rejected or work stopped on purpose, so real errors were hidden among them (it-925).

## Decision

A session may hold `endReason`, `rejected` or `stopped`. The stored status stays `failed`. It is not a `closedReason` value, because `closedReason` means the app closed a plan before it started: such a session can never be restarted, completed or failed again, offers no chat, and is left out of failure counts. A rejected or stopped session keeps Retry, chat and "Mark Completed" and still counts as a failure.

The app sets the reason when a session first fails, by `recordSessionEnd` after a release, and once in the backfill; any other status and a new plan clear it. It is not one of the fields `patchSession` accepts by type (nothing checks this at run time). It is shown only for a failed session the app did not close.

The pages name nobody and show no time: telling members who acted has not been accepted by anyone.

## Consequences

Owners' send-backs, interrupted planning and older stops still read "Failed"; recording them means editing gate code (`lib/autonomy/dispatcher.ts`), left for a task a person approves. Limits are listed in `../security/threat-model.md`.
