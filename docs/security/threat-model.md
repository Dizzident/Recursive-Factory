# Threat model

| Threat | Protection | Where |
|---|---|---|
| An agent is steered by text in logs, feedback or a diff | Read-only owner runs; collected text is marked as data; reviews and hard stops | `lib/playbooks/runner.ts`, `lib/autonomy/hard-stops.ts` |
| An agent reaches secrets or the host | Per-project Unix user, stripped environment, denied commands, root-only agent host socket | `lib/project-user-runtime.ts`, `lib/claude/claude-session.ts`, `docs/AGENT_HOST.md` |
| A member sees another project | Access checked in each page, action and route | `lib/access-control.ts` |
| Stored text carries a secret or a hostile link to a browser | Redaction before storage and in the live view (only known secret shapes and key names, so an unrecognised secret gets through); app-only links | `lib/workflows/thread.ts`, `lib/workflows/engine.ts`, `lib/workflows/links.ts` |
| A workflow edit removes a review | Any step edit of delivery or release is a decision, bound to one version and approved only by someone who may make it | `lib/workflows/loosening.ts`, `lib/workflows/editing.ts`, `lib/autonomy/decisions.ts` |

Limits: redaction recognises known secret shapes and key names only (`lib/logging/redaction-patterns.ts`).
