# 0027. Open pages poll change counters and refetch when they move

- Status: accepted
- Date: 2026-12-23

## Context

Dashboard, project overview, sessions list and top bar counts changed only after a page reload. The workflows view already streams its own snapshots over server-sent events; the other screens are server-rendered pages.

## Decision

- The data layer keeps a counter per project in `metadata`, bumped inside `upsertRecord` and `deleteRecord` for sessions, attention items (decisions included) and playbook runs, so no caller can forget it.
- The workspace layout polls `GET /api/changes` every 10 seconds while the tab is visible and calls `router.refresh()` when the numbers differ. The route answers numbers only, scoped from the signed-in user like the attention list.
- A poll was chosen over a stream: one short request needs no connection kept per tab and no access re-check in a loop.

## Consequences

- A change shows within about 10 seconds. A refresh re-renders the current page on the server; client state, typed text included, stays.
- Every poll writes `request.start` and `request.end` log lines, as the logging rules require, so each open tab adds log volume.
- While agents work, session records change often, so an open page may be re-rendered every 10 seconds.
- A type that should refresh a screen must be added to the watched types.
