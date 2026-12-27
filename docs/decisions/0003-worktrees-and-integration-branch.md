# 0003 A worktree per session, one integration branch

- **Status:** accepted
- **Date:** 2026-12-21

**Context.** Several sessions of one project run at once and would overwrite each other in one checkout.

**Decision.** Each session works in its own git worktree on its own branch (`lib/git-worktrees.ts`). Accepted branches are merged one at a time into `rf/integration` and re-checked; conflicts and failures go back to their session (`lib/integration.ts`). Git settings in the checkout that could change how files combine are not the session's fault: the merge is refused, the session stays queued and a person is asked.

**One exception (added 2026-12-22).** Every session adds to `docs/security/change-log.md` and `IMPLEMENTATION_PLAN.md`, so integration keeps both sides when the only conflicts are in these files and both sides only added lines (`lib/integration-additions.ts`). Everything else still goes back to the session. This repository also union-merges both files in git itself, edits included (`../PARALLEL_SESSIONS.md`), so here the exception above is never reached. The two additions are not reviewed against each other; type check and tests still run. The exact conditions are under "Integration and hand-backs" in `../architecture/flows.md`.

**Consequences.** New work starts from `rf/integration` when it is ahead. The app does not merge into the default branch; a person does. (Amended 2026-12-26 by `0061-unattended-updates.md`: where the project's rule allows it, the app fast-forwards the default branch to tested work of `rf/integration`; it still never merges or forces.) Areas are predicted to keep parallel work apart (`lib/dispatch/areas.ts`).
