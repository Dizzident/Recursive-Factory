# 0046. Marked reversals go to a person, and owners must have seen the checked commit

- **Status:** accepted
- **Date:** 2026-12-25

Amends 0005 (owner review by area) and 0016 (cheaper owner review rounds).

**Context.** it-600 asked for one consistent hand-back from all owners (session s-1230): owner reviews arrived in successive rounds, partly conflicting with each other or with later instructions. The app already asked every matching owner and joined their requests. It asked reviewers to mark a reversal, but no code read the mark, and finished work could be accepted on reviews that did not show which commit they judged.

**Decision.**

- A change request holding the words "reverses an earlier request" goes to a person. It is not sent back, and a plan is not revised or planned again with it.
- The words are read from what the model sent, before redaction, cuts and count limits. The check itself keeps none of that text (`lib/playbooks/owner-run.ts:251-259`).
- Finished work that owners reviewed is accepted on its own only when every one of them was shown the commit the checks ran on.
- When one owner asks for changes and another escalates or is unavailable, finished work and a merge ask a person instead of sending the requests back (`lib/autonomy/finished-work.ts:768-774`, `lib/integration-review.ts:155-157`). Before this, the second verdict reached neither a person nor the agent.

**Not built.**

- Merging identical requests of several owners into one line. It would show later reviewers, the developer and the person fewer lines. No person accepted it; each owner keeps their own line (`lib/playbooks/owner-review.ts:378-379`).
- Carrying another owner's request for a person into the hand-back. It was not accepted: the hand-back is built from change requests only (`lib/autonomy/finished-work.ts:789`), and such a case now asks a person.
- Narrowing a re-review to earlier points and new changes. Reviewers would ask for less. A re-review keeps the whole change (`lib/playbooks/owner-review.ts:1082-1103`).
- Finding contradictions that no reviewer marked. It would take a paid model call that could drop a point; the only detection is the words check (`lib/playbooks/owner-run.ts:251-259`).

**Consequences.** A person is asked more often: for a marked reversal, a quoted mark included, and when the reviews and the checks were not about one commit. Limits, including where a marked request can still go back: `../security/threat-model.md`, Known gaps.
