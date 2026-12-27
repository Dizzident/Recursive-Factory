# 0048. Reusing the finished-work review at a merge: shadow mode only

- **Status:** accepted for shadow mode; whether to reuse the review is open
- **Date:** 2026-12-25

**Context.** When `rf/integration` has moved since a session's work was reviewed, the owners review the merge again, mostly reading the same change (it-892). Reusing the earlier review would loosen the merge review, and letting an earlier acceptance cover a protected file would loosen it further. No person has accepted either. This amends `0032-review-at-integration.md`.

**Decision** (approved plan of it-892, approved as log-only shadow mode).

- **Nothing is skipped.** Before a merge review asks the owners, the app logs one line (`integration.review`): whether the finished-work review could have been reused, and why not. The owners are asked (`lib/integration-review.ts:315-317`); a protected file asks the person in the day's one question since decision 0066, not in this review.
- **What would have to hold.** A record of the finished-work review, and no earlier hold; a merge of exactly the starting commit and the reviewed commit, with the reviewed tree; one merge base, the one the review was measured from; no conflict the app resolved; the same paths, modes and blobs from that base to the reviewed commit as from the starting commit to the merge; a merge the app can read in full; every owner of the merge among those who approved; and a base that changed no rule file (`docs/`, `AGENTS.md`, `CLAUDE.md`, `.gitattributes`), no protected file and no owner's area (the Quality Manager, which takes every change, aside), with no protected file in the merge itself. Anything unreadable rules reuse out.
- **Counting.** The line is only in the server log, which is kept 14 days. The check writes no count and shows nothing: its only writes are two log calls (`lib/integration-review.ts:384`, `:286`). The retention default is at `lib/logging/logger.ts:116`.

**Not this record.** An owner that reviewed finished work is not asked again about exactly the same finished work since 2026-12-26: `0065-reuse-of-unchanged-reviews.md`. That does not touch the review of a merge.

**Not decided.** Turning reuse on needs a new plan and a person's acceptance. Reuse would give up the owners seeing a clash in meaning between this work and newer work, leaving that to the checks. Before turning it on, decide what else counts as a rule file (such as `CLAUDE.local.md` and `.claude/**`, which the check does not list, `lib/integration-review.ts:72`) and what a change to an owner's playbook since the review means (only owner ids are compared, `lib/integration-review.ts:432`).
