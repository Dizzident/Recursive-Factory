# Security change log

Newest first, one line each.

- 2026-12-22 Workflow thread links limited to app paths; step text redacted before storage and in the live view; the live stream re-checks access on every push.
- 2026-12-22 In delivery and release every step edit is a person's decision, bound to the version asked about; budgets and retry limits are range-checked; acceptance reads all upstream owner reviews.
- 2026-12-22 New server actions (`app/(workspace)/projects/[projectId]/workflows/actions.ts`): settings and start need project access and an administrator or power user; graph edit is administrator only.
- 2026-12-22 Cancel-run action checks the manager role and that the run belongs to that project.
- 2026-12-22 New route `GET /api/projects/[projectId]/workflows/stream` (session and project access required); new pages `/projects/[projectId]/workflows` and `/workflows/[runId]`. The dashboard shows runs only of the user's own projects.
