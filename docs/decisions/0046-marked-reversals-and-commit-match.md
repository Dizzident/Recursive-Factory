# 0046. Marked reversals go to a person, and owners must have seen the checked commit

- **Status:** accepted, except the changes of 2026-12-26 named below as not accepted
- **Date:** 2026-12-25

Amends 0005 (owner review by area) and 0016 (cheaper owner review rounds).

**Context.** it-600 asked for one consistent hand-back from all owners (session s-1230): owner reviews arrived in successive rounds, partly conflicting with each other or with later instructions. The app already asked every matching owner and joined their requests. It asked reviewers to mark a reversal, but no code read the mark, and finished work could be accepted on reviews that did not show which commit they judged.

**Decision.**

- A change request holding the words "reverses an earlier request" goes to a person. It is not sent back, and a plan is not revised or planned again with it.
- The words are read from what the model sent, before redaction, cuts and count limits. The check itself keeps none of that text (`lib/playbooks/owner-run.ts:286-294`).
- Finished work that owners reviewed is accepted on its own only when every one of them was shown the commit the checks ran on.
- Replaced on 2026-12-26 (below): when one owner asks for changes and another escalates or is unavailable, finished work and a merge ask a person instead of sending the requests back. Before this, the second verdict reached neither a person nor the agent.

**Not built.**

- Merging identical requests of several owners into one line. It would show later reviewers, the developer and the person fewer lines. No person accepted it; each owner keeps their own line (`lib/playbooks/owner-review.ts:397-398`).
- Carrying another owner's request for a person into the hand-back. It was not accepted then; it was built on 2026-12-26 (below).
- Narrowing a re-review to earlier points and new changes. Reviewers would ask for less. A re-review keeps the whole change (`lib/playbooks/owner-review.ts:1231-1254`).
- Finding contradictions that no reviewer marked. It would take a paid model call that could drop a point; the only detection is the words check (`lib/playbooks/owner-run.ts:286-294`).

**What the project owner accepted on 2026-12-26 at 13:31 UTC**, a person, in chat, of what concerns reviews and merges (their words to the operator's numbered questions: "2) yes 3) yes 4) yes"; the operator, an AI, reports it, and there is no decision id in the app): (2) whose yes counts at a merge, as `0053-account-kinds.md` says; (3) a loosening may be settled by the owners when Security says that it is not exploitable and no owner disagrees; (4) requests go back to the agent before another owner's question reaches a person, unchanged work is not reviewed twice, and owners add at most five smaller tasks a day. Nothing else in this record was named to them.

**Changed on 2026-12-26** (built by the operator, an AI). A person accepted only what (4) above says of it: that requests go back first and that unchanged work is not reviewed twice. Not accepted by a person by name: that a missing review waits as well, that the agent and later reviewers read the other owner's concern meanwhile, that unfinished work goes back without asking under a policy where a person accepts all work, and that an acceptance given while a review runs can stand. When one owner asks for changes and another escalates or could not review, the requests go back first, unless the change holds a protected file or one that cannot be read: that is asked at once, as before. The other owner's words are stored on the session before the agent starts and go with the requests, marked as a person's to answer (`lib/autonomy/carried-escalations.ts`). What the replaced rule guaranteed, that the second verdict reaches a person, holds in this form: the entry is put to a person with the next question about accepting the work, which is asked instead of an automatic acceptance, at the failure limit, and when the agent cannot be started; it holds the merge of work completed without an answer; and a session that ends without a merge reports it. An entry is removed only by an answer to a question that showed it (a person's, unless the owner itself called its question ordinary) or, for a review that could not run and for a request that needs no person, by that owner's next review. The person is asked later than before, and the agent and later reviewers read the other owner's words.

An answer settles only what its question showed, only when it was carried out (the work was accepted, or the note reached the agent: `wasCarriedOut`, `lib/autonomy/who-accepted.ts`), and only a person's answer settles what needs a person (`0053-account-kinds.md`). That something needs a person is only ever added: the same words again without the mark, another commit, a newer review by that owner or a handover from an older question do not take it away. An answer given while the session was stopped, and one whose outcome was never stored, settle nothing. The same commit can be reviewed again while an earlier question is open; what the newer review finds and the answered question did not show, requests for changes included, is stored too and holds the merge, or raises an inbox item where nothing is merged. While such a review runs, or when the app stopped in the middle of it, the merge asks the owners. The same goes for what another open question shows when it is about the same commit, or was asked later about another one.

Each such question hands its points over once (`pointsKept`); from then on they leave the session as any other entry does, so a point a person answered does not come back from an older question that still stands open. When a question is answered, an older one about the same commit is closed, with an entry in the audit list, if none of its points still waits and its other reason, if it had one (`otherReason`: a protected file, for example), is one an answered question about that commit gave. Otherwise it stays open. An older question about an earlier commit is closed sooner, when the question about the newer commit is asked: what it shows and nobody answered is kept on the session first, so the newer question shows it as waiting and an answer to that one settles it. A missing review, or a request that needs no person, of an owner that has reviewed the newer commit is not taken over; a request that needs a person is. The older question stays open when the newer one does not give its other reason, when a point of it still waits that the newer one does not show, and when it does not say its commit or what it showed (`takeOverEarlier`, `closeTakenOver`). When a person accepts work while its commit is being reviewed again and that review finds nothing new, the acceptance spares the owners at the merge, except when the merge changes a protected file or one that the app cannot read: then the owners are asked as if nobody had accepted it, and the merge is held (`acceptedDuringRecheck`).

The question about a held merge says what its answers lead to. Work that was held is never combined by the app while it changes a protected file, not even after a person accepts it, so for such work the question says that a person has to have the branch merged by hand and no longer promises that accepting it helps; so does the question about the finished work when it returns.

**Rollback to a version before this change.** That version ignores `carriedEscalations`, what a question says it showed (`escalations`, `waiting`, `points`, `otherReason`, `pointsKept`, `reopens`, `agentAsked`, `request`), `agentTurn.id`, `reviewRecord.recheck`, `reviewRecord.acceptedDuringRecheck`, `reviewRecord.method` and what `0053-account-kinds.md` added on 2026-12-26 (`reviewRecord.operatorAccepted`, whose work the owners then review again; `completedByDecisionId`; `reviewRecord.approvedBy`; and `needsPerson` and `calledOrdinary`, so any account's yes settles an entry that needs a person and puts instructions into force). It ignores as well: `personOnly` on an inbox item, so any account that can see it can close it; the `question` of an owner's answer, so an approval that lists a loosening counts; `integrationState.mergedByHand` and `acceptedCommit`, which only say why work counts as merged; and `present` on a question about held work, so "Already merged by hand" is not carried out. It can then accept or combine work without asking anybody what an entry says. An entry the merge review stored is the exception in part: `personMustAccept`, which older code reads, makes a person accept that work, without showing the entry. The rows `owner_reviews:<session>` are ignored too, and older code does not delete them with their project; the next deletion of a project by this version removes those whose session is gone. Before rolling back, an operator lists the sessions concerned with this query on the app's database, opened read-only:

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

A session whose `integration` is `merged` can be left, and so can one whose `status` is `failed` unless somebody means to resume it: its entries are in an inbox item. For the others, answer their open questions, or let their merges be reviewed, before the older version starts.

The older version also counts any account's yes to a question that is still open, one that this version keeps for a person included. So the operator lists those too, and a person answers them before the older version starts:

```sql
SELECT id, json_extract(json, '$.projectId') AS project, json_extract(json, '$.decision.action.type') AS action, json_extract(json, '$.decision.action.sessionId') AS session, json_extract(json, '$.title') AS title
FROM records
WHERE type = 'attention_item'
  AND json_extract(json, '$.status') = 'open'
  AND json_extract(json, '$.decision.action.type') IN ('accept_work', 'agent_question', 'integration_review')
ORDER BY id;
```

Two more things are no open questions: a notice that only a person's account may close, which the older version lets any account close; and changed instructions to planners and builders whose yes did not come from a person, which that version counts like any other. This query lists both:

```sql
SELECT 'notice' AS what, id, json_extract(json, '$.projectId') AS project, json_extract(json, '$.title') AS title
FROM records
WHERE type = 'attention_item' AND json_extract(json, '$.status') = 'open' AND json_extract(json, '$.personOnly') = 1
UNION ALL
SELECT 'instructions', id, json_extract(json, '$.projectId'), json_extract(json, '$.title')
FROM records
WHERE type = 'attention_item'
  AND json_extract(json, '$.decision.action.type') = 'accept_work'
  AND json_array_length(json, '$.decision.action.instructionVersions') > 0
  AND json_extract(json, '$.decision.answer.optionId') = 'accept'
  AND (json_extract(json, '$.decision.answer.answeredByKind') IS NOT 'person'
    OR (json_extract(json, '$.decision.answer.answeredByUserId') = 'u-admin'
      AND json_extract(json, '$.decision.answer.answeredAt') < '2026-12-26T03:16'))
ORDER BY 1, 2;
```

It does not find a yes recorded as a person's whose account was deleted or is no longer a person's. These three lists hold what waits for a person. They do not hold everything the older version ignores: not what is stored about finished work, for example.

**Consequences.** A person is asked more often: for a marked reversal, a quoted mark included, and when the reviews and the checks were not about one commit. Limits, including where a marked request can still go back: `../security/threat-model.md`, Known gaps.
