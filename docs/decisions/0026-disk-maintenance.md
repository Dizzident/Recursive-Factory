# 0026. Free disk by deleting rebuildable folders, and alert before a volume is full

- Status: accepted
- Date: 2026-12-23

## Context

The data and code volumes stayed at 93% full. Finished worktrees that must be kept (unpublished or held work) still hold their installed `node_modules`. Separately, reflections were 31% of spend while the improvement backlog was not being worked off (builds on 0013).

## Decision

- A scheduled job, every 15 minutes and for at most 3 folders per run, deletes `node_modules`, and nothing else, from the worktrees of finished sessions, as the project's user (builds on 0022), and keeps it whenever a check fails.
- The folder is renamed into the project's `trash/` before it is deleted. A folder there that matches the job's name pattern and is at least 24 hours old is deleted even if the job did not move it there (a weakening in part, accepted under decision dec-f3c3011c6301).
- The job raises an attention item from 85% used.
- A log sweep run by the app as root was declined at plan approval; log retention stays with the logger's 14-day rotation.
- From 20 open improvement tasks on, every other completed session is not reflected on. A person's retry always runs.

## Consequences

- A finished session that is reopened installs its dependencies again.
- The freed space may not bring a volume under 85%.
- Fewer reflections may file fewer useful tasks.
- The checks before a deletion can be raced by an agent of the same project (`../security/threat-model.md`).
