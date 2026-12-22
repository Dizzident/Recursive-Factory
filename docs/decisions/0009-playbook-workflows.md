# 0009 Playbook workflows

- **Status:** accepted
- **Date:** 2026-12-22

**Context.** Playbooks were ordered only by cron offsets, and the delivery pipeline was hard-coded across the autopilot, finished work and owner review.

**Decision.** A small engine of our own (`lib/workflows`): a DAG of steps, persisted runs, handlers asked again for every running step, one shared thread per run instead of one long conversation. Steps are adapters over existing services and grant no new capability. Change delivery and the daily cycle run on it; `launchBatch` and `evaluateFinishedSession` stay the entry points. What counts as loosening (`lib/workflows/loosening.ts`): edits of delivery or release that wait for a person, listed in the table in `../WORKFLOWS.md`; an administrator approves, never the person who asked, unless there is no other active administrator, in which case it is their decision; and a diff to `loosening.ts` or `templates.ts` always asks a person.

**Consequences.** Delivery's step order is stored per project and editable there, not only in code. Owner reviews run in parallel, which can cost more than stopping at the first objection. Run and thread lookups read all records of a type, and nothing prunes old runs.
