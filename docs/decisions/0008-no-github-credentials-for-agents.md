# 0008 Agents hold no GitHub credentials

- **Status:** accepted
- **Date:** 2026-12-21

**Context.** Agents run untrusted instructions from tasks and repository content; a token would let them change any repository it reaches.

**Decision.** GitHub tokens are stored encrypted and used only by the app, per network command. The app pushes an accepted session's branch: not the default branch, not forced, to an explicit URL, without hooks (`pushSessionBranch`, `lib/git-runtime.ts`).

**Consequences.** Sessions cannot push or open pull requests. The token is still passed to a git process that runs as the project user, a known gap (`../security/threat-model.md`). Parent repository bookkeeping is a separate path that does push the default branch (`commitAndPushParent`).
