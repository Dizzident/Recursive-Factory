# 0032. Review of the merged change at integration

- **Status:** accepted, except the changes of 2026-12-26 named below as not accepted
- **Date:** 2026-12-23

**Context.** Integration ran no review, so a conflict resolution, or work combined with other sessions' work, reached `rf/integration` unseen (amends `0003-worktrees-and-integration-branch.md` and `0005-owner-review-by-area.md`). New sessions start from that branch and sent-back ones merge it.

**Decision** (approved plan of it-544, with the conditions of decision `dec-8c65700cafe7`, Claude acting as operator, to whom the project owner delegated these decisions in chat on 2026-12-22).

- **Where.** Owners and the protected-file list look at the exact merge commit, before any install or check, in the integration worktree checked out at the commit before the merge.
- **When it is skipped.** Only when the merged tree equals the tree recorded for the finished work and the commit that work was measured from is the commit the merge starts from (the plan asked only that it be in `rf/integration`; a review pass showed `git merge -s ours` could then drop other sessions' work unseen); the owners then also need every matching owner's approval or a person's acceptance of that commit, the protected-file question a person's acceptance. No record means review.
- **How the branch moves.** The merge is built detached; `rf/integration` moves by compare-and-swap after review and checks, and never on a failure.
- **Who answers.** Held work offers only "Send it back" and "Keep it out", to anyone with access to the project. It reaches `rf/integration` only through the existing finished-work acceptance, and after "Send it back" or "Keep it out" that acceptance is always a person's. A Retry from the session page stays available after either: it merges and, when the merge succeeds, holds the work again without asking the owners (a conflicting merge goes back to the agent). The same applies when requested changes could not reach the agent. Only a person's acceptance of the finished work, at the commit the branch is at, lifts this. No one can combine it from the integration decision; the planned "Combine it anyway" option was dropped. Acceptance alone does not combine held work either: its merge is reviewed again with no skip, so a held change to a protected file cannot be combined by the app (decided by Claude acting as operator, to whom the project owner delegated these decisions in chat on 2026-12-22).
- The skip rules (`lib/integration-review.ts`) are a protected file.

**Consequences.** More owner runs, and slower integration, whenever parallel work changes the merged tree. Work measured from any other commit is reviewed again. A large change (more diff in an owner's area than the review material holds, or a binary file there) that needs this review always waits for a person. The check reads a repository agents can write (`../security/threat-model.md`).

**Changed on 2026-12-26** (built by the operator, an AI; no person has accepted the first two). The bullet "Who answers" is overtaken in three places:

- Held work with nothing left to combine offered "Already merged by hand", to a person's account only, from 2026-12-26 until decision 0066 took it out: the person running the factory never merges by hand. Given on an older question, it changes nothing and the question is asked again without it.
- Held work that a person accepted at the branch's commit and that is in `rf/integration` already ends as merged, with the commit that brought it in, if GitHub has that commit. What both leave open: `../security/threat-model.md`, gap 99.
- The operator's yes stands in at the merge for an owner that asked an ordinary question, if every other matching owner approved the commit (`0053-account-kinds.md`, accepted by the project owner). Requested changes go back before another owner's question for a person (`0046-marked-reversals-and-commit-match.md`).

**Added 2026-12-23** (it-787, decided by Claude acting as operator under the project owner's standing delegation; not a person's approval). The detached trial let other worktrees take `rf/integration`, so a holder worktree now keeps it checked out meanwhile. The push names the branch and the commit that passed, a refused move raises an attention item, and reflection reads a checkout of the `rf/integration` commit instead of the integration folder. Limits: `../security/threat-model.md`, gap 24.
