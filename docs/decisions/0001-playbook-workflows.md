# 0001: Playbook workflows

Date: 2026-12-22. Status: proposed (needs the Architect's approval).

## Context

Playbooks were ordered only by cron offsets, and the delivery pipeline was hard-coded across the autopilot, finished-work and owner review.

## Decision

- A small engine of our own (`lib/workflows`): a DAG of steps, persisted runs, handlers that are asked again for every running step, so a restart needs no separate replay log.
- Steps are adapters over existing services. The engine grants no new capability.
- One shared thread per run instead of one long-lived conversation: bounded cost, redaction on the way in and out, and it survives restarts.
- Change delivery and the daily cycle run on the engine. `launchBatch` and `evaluateFinishedSession` remain as the entry points.
- Removing or bypassing a guard in delivery or release is a hard stop.

## Consequences

- Owner reviews run in parallel, which can cost more than the previous stop at the first objection.
- Run and thread lookups read all records of their type. Fine at current volumes; index them if runs pile up, as nothing prunes old runs.

Details: `docs/WORKFLOWS.md`.
