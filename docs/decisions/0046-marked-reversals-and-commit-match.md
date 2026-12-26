# 0046. Marked reversals go to a person, and owners must have seen the checked commit

- **Status:** accepted
- **Date:** 2026-12-25

Amends 0005 (owner review by area) and 0016 (cheaper owner review rounds).

**Context.** it-600 asked for one consistent hand-back from all owners (session s-1230): owner reviews arrived in successive rounds, partly conflicting with each other or with later instructions. The app already asked every matching owner and joined their requests. It asked reviewers to mark a reversal, but no code read the mark, and finished work could be accepted on reviews that did not show which commit they judged.

**Decision.**

- A change request holding the words "reverses an earlier request" goes to a person. It is not sent back, and a plan is not revised or planned again with it.
- The words are read from what the model sent, before redaction, cuts and count limits. The check itself keeps none of that text (`lib/playbooks/owner-run.ts:272-280`).
- Finished work that owners reviewed is accepted on its own only when every one of them was shown the commit the checks ran on.
- Replaced on 2026-12-26 (below): when one owner asks for changes and another escalates or is unavailable, finished work and a merge ask a person instead of sending the requests back. Before this, the second verdict reached neither a person nor the agent.

**Not built.**

- Merging identical requests of several owners into one line. It would show later reviewers, the developer and the person fewer lines. No person accepted it; each owner keeps their own line (`lib/playbooks/owner-review.ts:386-387`).
- Carrying another owner's request for a person into the hand-back. It was not accepted then; it was built on 2026-12-26 (below).
- Narrowing a re-review to earlier points and new changes. Reviewers would ask for less. A re-review keeps the whole change (`lib/playbooks/owner-review.ts:1103-1124`).
- Finding contradictions that no reviewer marked. It would take a paid model call that could drop a point; the only detection is the words check (`lib/playbooks/owner-run.ts:254-262`).

**Changed on 2026-12-26** (built by the operator, an AI; no person has accepted it yet). When one owner asks for changes and another escalates or could not review, the requests go back first, unless the change holds a protected file or one that cannot be read: that is asked at once, as before. The other owner's words are stored on the session before the agent starts and go with the requests, marked as a person's to answer (`lib/autonomy/carried-escalations.ts`). What the replaced rule guaranteed, that the second verdict reaches a person, holds in this form: the entry is put to a person with the next question about accepting the work, which is asked instead of an automatic acceptance, at the failure limit, and when the agent cannot be started; it holds the merge of work completed without an answer; and a session that ends without a merge reports it. An entry is removed only by an answer to a question that showed it or, for a review that could not run and for a request, by that owner's next review. The person is asked later than before, and the agent and later reviewers read the other owner's words.

An answer settles only what its question showed, only when it was carried out (the work was accepted, or the note reached the agent: `wasCarriedOut`, `lib/autonomy/who-accepted.ts`), and only a person's answer settles what needs a person (`0053-account-kinds.md`). An answer given while the session was stopped, and one whose outcome was never stored, settle nothing. The same commit can be reviewed again while an earlier question is open; what the newer review finds and the answered question did not show, requests for changes included, is stored too and holds the merge, or raises an inbox item where nothing is merged. While such a review runs, or when the app stopped in the middle of it, the merge asks the owners. The same goes for what another open question shows when it is about the same commit, or was asked later about another one.

Each such question hands its points over once (`pointsKept`); from then on they leave the session as any other entry does, so a point a person answered does not come back from an older question that still stands open. When a question is answered, an older one about the same commit is closed, with an entry in the audit list, if none of its points still waits and its other reason, if it had one (`otherReason`: a protected file, for example), is one an answered question about that commit gave. Otherwise it stays open. An older question about an earlier commit is closed sooner, when the question about the newer commit is asked: what it shows and nobody answered is kept on the session first, so the newer question shows it as waiting and an answer to that one settles it. A request or a missing review of an owner that has reviewed the newer commit is not taken over. The older question stays open when the newer one does not give its other reason, when a point of it still waits that the newer one does not show, and when it does not say its commit or what it showed (`takeOverEarlier`, `closeTakenOver`). When a person accepts work while its commit is being reviewed again and that review finds nothing new, the acceptance spares the owners at the merge, except when the merge changes a protected file or one that the app cannot read: then the owners are asked as if nobody had accepted it, and the merge is held (`acceptedDuringRecheck`).

The question about a held merge says what its answers lead to. Work that was held is never combined by the app while it changes a protected file, not even after a person accepts it, so for such work the question says that a person has to have the branch merged by hand and no longer promises that accepting it helps; so does the question about the finished work when it returns.

**Rollback to a version before this change.** That version ignores `carriedEscalations`, what a question says it showed (`escalations`, `waiting`, `points`, `otherReason`, `pointsKept`, `reopens`, `agentAsked`, `request`), `agentTurn.id`, `reviewRecord.recheck`, `reviewRecord.acceptedDuringRecheck`, `reviewRecord.method` and what `0053-account-kinds.md` added on 2026-12-26 (`reviewRecord.operatorAccepted`, whose work the owners then review again; `completedByDecisionId`; `reviewRecord.approvedBy`; and `needsPerson` and `ownQuestion`, so any account's yes settles an entry that needs a person and puts instructions into force). It can then accept or combine work without asking anybody what an entry says. An entry the merge review stored is the exception in part: `personMustAccept`, which older code reads, makes a person accept that work, without showing the entry. The rows `owner_reviews:<session>` are ignored too, and older code does not delete them with their project; the next deletion of a project by this version removes those whose session is gone. Before rolling back, an operator lists the sessions concerned with this query on the app's database, opened read-only:

```sql
SELECT id, json_extract(json, '$.projectId') AS project, json_extract(json, '$.status') AS status, json_extract(json, '$.integrationState.status') AS integration
FROM records
WHERE type = 'session'
  AND (json_array_length(json, '$.carriedEscalations') > 0
    OR ((json_extract(json, '$.reviewRecord.recheck') = 1 OR json_extract(json, '$.reviewRecord.acceptedDuringRecheck') = 1)
      AND json_extract(json, '$.reviewRecord.personAccepted') = 1)
    OR json_extract(json, '$.reviewRecord.operatorAccepted') = 1)
ORDER BY id;
```

A session whose `integration` is `merged` can be left, and so can one whose `status` is `failed` unless somebody means to resume it: its entries are in an inbox item. For the others, answer their open questions, or let their merges be reviewed, before the older version starts. An empty list means that nothing stored here would be ignored.

**Consequences.** A person is asked more often: for a marked reversal, a quoted mark included, and when the reviews and the checks were not about one commit. Limits, including where a marked request can still go back: `../security/threat-model.md`, Known gaps.
