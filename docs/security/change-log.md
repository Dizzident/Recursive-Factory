# Security change log

Newest first, one line each.

- 2026-12-22 Approving a workflow change now needs the right to make it (before, any project member could approve one on this branch).
- 2026-12-22 `AGENTS.md` rule, merged from `rf/integration` (it-543): reuse `lib/mock-db.ts` helpers and keep their password hashing, encryption and redaction; never add a parallel helper that skips them.
- 2026-12-22 Workflow thread links limited to app paths; step text redacted before storage and in the live view; the live stream re-checks access on every push.
- 2026-12-22 In delivery and release every step edit is a person's decision, bound to the version asked about; budgets and retry limits are range-checked; acceptance reads all upstream owner reviews.
- 2026-12-22 New server actions (`app/(workspace)/projects/[projectId]/workflows/actions.ts`): settings and start need project access and an administrator or power user; graph edit is administrator only (which edits become a decision: `policy.md`, Workflow edits).
- 2026-12-22 Cancel-run action checks the manager role and that the run belongs to that project.
- 2026-12-22 New route `GET /api/projects/[projectId]/workflows/stream` (session and project access required); new pages `/projects/[projectId]/workflows` and `/workflows/[runId]`. The dashboard shows runs only of the user's own projects.
