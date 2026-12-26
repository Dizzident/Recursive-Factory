# 0065. An owner is not asked again about exactly the same finished work

- **Status:** accepted. The project owner, a person, accepted in chat on 2026-12-26 at 13:31 UTC that unchanged work is not reviewed twice (the operator, an AI, reports it; there is no decision id in the app). What the comparison leaves out (below) was not named to them
- **Date:** 2026-12-26

**Context.** After a message to the session or a host update, every owner reviewed the same commit again. That cost money and could bring a different answer about identical work.

**Decision.** An approval or an escalation of finished work is used again when a hash of all it was judged by is the same: the commit and its whole diff, the base, the owner's instructions, settings and model, the task, the plan, the requests of the last round, the answers given about the session, by any account, the operator's included, an open request of the agent for a person, and the login and environment of the call (`lib/playbooks/review-reuse.ts`, whose header has the full list). It holds only while the app keeps running. A request for changes and a missing review are never reused, and the app's checks run again all the same. A review made in an older way does not count (`REVIEW_METHOD`).

**Not in the hash.** The agent's closing message, the results of the checks and of other reviews of the same work, and the live folder an owner may read (`../security/threat-model.md`, gaps 78 and 96).

**Consequences.** Reviewers do not see what an agent newly says about an unchanged commit, with one exception: a new request for a person is part of the comparison, so the owners review again and see it. The review of a merge does not use this; reuse there is only logged (`0048-finished-review-reuse-shadow-mode.md`).
