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
- Removing or rewiring a review or check must be a person's decision (`lib/workflows/loosening.ts`, `lib/autonomy/hard-stops.ts`).
