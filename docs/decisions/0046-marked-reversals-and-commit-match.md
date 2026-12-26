# 0046. Marked reversals go to a person, and owners must have seen the checked commit

- **Status:** accepted
- **Date:** 2026-12-25

Amends 0005 (owner review by area) and 0016 (cheaper owner review rounds).

**Context.** it-600 asked for one consistent hand-back from all owners (session s-1230): owner reviews arrived in successive rounds, partly conflicting with each other or with later instructions. The app already asked every matching owner and joined their requests. It asked reviewers to mark a reversal, but no code read the mark, and finished work could be accepted on reviews that did not show which commit they judged.

**Decision.**

- A change request holding the words "reverses an earlier request" goes to a person. It is not sent back, and a plan is not revised or planned again with it.
- The words are read from what the model sent, before redaction, cuts and count limits. The check itself keeps none of that text (`lib/playbooks/owner-run.ts:251-259`).
- Finished work that owners reviewed is accepted on its own only when every one of them was shown the commit the checks ran on.
- Replaced on 2026-12-26 (below): when one owner asks for changes and another escalates or is unavailable, finished work and a merge ask a person instead of sending the requests back. Before this, the second verdict reached neither a person nor the agent.

**Not built.**

- Merging identical requests of several owners into one line. It would show later reviewers, the developer and the person fewer lines. No person accepted it; each owner keeps their own line (`lib/playbooks/owner-review.ts:381-382`).
- Carrying another owner's request for a person into the hand-back. It was not accepted then; it was built on 2026-12-26 (below).
- Narrowing a re-review to earlier points and new changes. Reviewers would ask for less. A re-review keeps the whole change (`lib/playbooks/owner-review.ts:1085-1106`).
- Finding contradictions that no reviewer marked. It would take a paid model call that could drop a point; the only detection is the words check (`lib/playbooks/owner-run.ts:251-259`).

**Changed on 2026-12-26** (built by the operator, an AI; no person has accepted it yet). When one owner asks for changes and another escalates or could not review, the requests go back first. The other owner's words are stored on the session before the agent starts and go with the requests, marked as a person's to answer (`lib/autonomy/carried-escalations.ts`). What the replaced rule guaranteed, that the second verdict reaches a person, holds in this form: the entry is put to a person with the next question about accepting the work, which is asked instead of an automatic acceptance, at the failure limit, and when the agent cannot be started; it holds the merge of work completed without an answer; and a session that ends without a merge reports it. An entry is removed only by an answer to a question that showed it or, for a review that could not run, by that owner's next review. The person is asked later than before, and the agent and later reviewers read the other owner's words.

**Consequences.** A person is asked more often: for a marked reversal, a quoted mark included, and when the reviews and the checks were not about one commit. Limits, including where a marked request can still go back: `../security/threat-model.md`, Known gaps.
