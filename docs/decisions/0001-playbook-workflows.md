# 0001: Playbook workflows

Date: 2026-12-22. Status: accepted.

## Context

Playbooks were ordered only by cron offsets, and the delivery pipeline was hard-coded across the autopilot, finished-work and owner review.

## Decision

- A small engine of our own (`lib/workflows`): a DAG of steps, persisted runs, handlers that are asked again for every running step, so a restart needs no separate replay log.
- Steps are adapters over existing services. The engine grants no new capability.
- One shared thread per run instead of one long-lived conversation: bounded cost, redaction on the way in and out, and it survives restarts.
- Change delivery and the daily cycle run on the engine. `launchBatch` and `evaluateFinishedSession` remain as the entry points.
- What counts as loosening (`lib/workflows/loosening.ts`): in change delivery and release, any change to the steps (added, removed, `needs`, `join`, `kind`, `role`, `uses`, `params`, `guard`, `slot`, loop targets) or switching the workflow off. It is a person's decision, and an approval applies only to the version it was asked about. Retry limits, budget, name and triggers stay automatic.
- A diff to `lib/workflows/loosening.ts` or `lib/workflows/templates.ts` always asks a person.

## Consequences

- Delivery's step order is now stored per project and editable there, not only in code.
- Owner reviews run in parallel, which can cost more than the previous stop at the first objection.
- Run and thread lookups read all records of their type. Fine at current volumes; index them if runs pile up, as nothing prunes old runs.

Details: `docs/WORKFLOWS.md`.
