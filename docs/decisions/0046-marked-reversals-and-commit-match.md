# 0046. Marked reversals go to a person, and owners must have seen the checked commit

- **Status:** accepted
- **Date:** 2026-12-25

Amends 0005 (owner review by area) and 0016 (cheaper owner review rounds).

**Context.** it-600 asked for one consistent hand-back from all owners (session s-1230): owner reviews arrived in successive rounds, partly conflicting with each other or with later instructions. The app already asked every matching owner and joined their requests. It asked reviewers to mark a reversal, but no code read the mark, and finished work could be accepted on reviews that did not show which commit they judged.

**Decision.**

- A change request holding the words "reverses an earlier request" goes to a person. It is not sent back, and a plan is not revised or planned again with it.
- The words are read from what the model sent, before redaction, cuts and count limits. The check itself keeps none of that text.
- Finished work that owners reviewed is accepted on its own only when every one of them was shown the commit the checks ran on.

**Not built.**

- Merging identical requests of several owners into one line. It would show later reviewers, the developer and the person fewer lines. No person accepted it; each owner keeps their own line.
- Carrying another owner's request for a person into the hand-back. It was not accepted.
- Narrowing a re-review to earlier points and new changes. Reviewers would ask for less. A re-review keeps the whole change.
- Finding contradictions that no reviewer marked. It would take a paid model call that could drop a point.

**Consequences.** A person is asked more often: for a marked reversal, a quoted mark included, and when the reviews and the checks were not about one commit. Limits, including where a marked request can still go back: `../security/threat-model.md`, Known gaps.
