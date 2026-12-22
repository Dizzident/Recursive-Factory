# 0003 A worktree per session, one integration branch

- **Status:** accepted
- **Date:** 2026-12-21

**Context.** Several sessions of one project run at once and would overwrite each other in one checkout.

**Decision.** Each session works in its own git worktree on its own branch (`lib/git-worktrees.ts`). Accepted branches are merged one at a time into `rf/integration` and re-checked; conflicts and failures go back to their session (`lib/integration.ts`).

**Consequences.** New work starts from `rf/integration` when it is ahead. The app does not merge into the default branch; a person does. Areas are predicted to keep parallel work apart (`lib/dispatch/areas.ts`).
