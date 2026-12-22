# Security policy

Short rules; the code they describe is linked. Changes that weaken a rule go to a person (`lib/playbooks/policy-diff.ts`).

## Authorization
- Every server action and route handler must authorize inside itself; identity comes from the session, never from the request.
- Project data must only be shown to users with access to the project (`requireProjectAccess` in `lib/access-control.ts`, `canAccessPlaybookProject` in `lib/playbooks/access.ts`).
- A long-lived response must re-check access before it sends again (`app/api/projects/[projectId]/workflows/stream/route.ts`).

## Secrets, logging and stored text
- Secrets must never be logged; secret-named fields are redacted (`lib/logging/logger.ts`, `lib/logging/redaction-patterns.ts`).
- Text from agents, users and logs must be redacted before it is shown or reused (`lib/playbooks/text.ts`).
- Links built from stored data must stay inside the app (`lib/workflows/links.ts`).

## Agents
- Agents must never get GitHub credentials, app secrets, the database or logs (`lib/project-user-runtime.ts`); pushes stay branch-only (`lib/git-runtime.ts`).
- Removing or rewiring a review or check must be a person's decision (see Workflow edits below). Hard stops on plans, work and policy text are a separate rule (`lib/autonomy/hard-stops.ts`, `lib/autonomy/policy.ts`).

## Workflow edits
Change delivery and release only; other workflows apply every valid edit at once. `loosenings()` in `lib/workflows/loosening.ts` decides, `changeWorkflow()` in `lib/workflows/editing.ts` enforces. Administrators get no exception.

| Edit | Who may make it | Effect |
|---|---|---|
| Retry limits, run budget, switching on | administrator or power user | applies at once |
| Step names, triggers | administrator (graph JSON) | applies at once |
| Switching the workflow off | administrator or power user | decision |
| A step added or removed; its `needs`, `join`, `kind`, `role`, `uses`, `params`, `guard`, `slot` or loop targets | administrator (graph JSON) | decision |

- A decision applies only to the version it was asked about.
- Approving one needs the same right as the edit: an administrator for steps, else an administrator or a power user of the project (`canAnswerDecision` in `lib/autonomy/decisions.ts`). The person who asked may approve their own.
