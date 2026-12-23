# 0026. Review of the merged change at integration

- **Status:** accepted
- **Date:** 2026-12-23

**Context.** Integration ran no review, so a conflict resolution, or work combined with other sessions' work, reached `rf/integration` unseen (amends `0003-worktrees-and-integration-branch.md` and `0005-owner-review-by-area.md`). New sessions start from that branch and sent-back ones merge it.

**Decision** (approved plan of it-544, with the conditions of decision `dec-8c65700cafe7`, Claude acting as operator, to whom the project owner delegated these decisions in chat on 2026-12-22).

- **Where.** Owners and the protected-file list look at the exact merge commit, before any install or check, in the integration worktree checked out at the commit before the merge.
- **When it is skipped.** Only when the merged tree equals the tree recorded for the finished work and the commit that work was measured from is already in `rf/integration`; the owners then also need every matching owner's approval or a person's acceptance of that commit, the protected-file question a person's acceptance. No record means review.
- **How the branch moves.** The merge is built detached; `rf/integration` moves by compare-and-swap after review and checks, and never on a failure.
- **Who answers.** Held work offers only "Send it back" and "Keep it out", to anyone with access to the project. It reaches `rf/integration` only through the existing finished-work acceptance. No one can combine it from the integration decision; the planned "Combine it anyway" option was dropped.
- The skip rules (`lib/integration-review.ts`) are a protected file.

**Consequences.** More owner runs, and slower integration, whenever parallel work changes the merged tree. A merge with more than the material limits allow, or one an owner cannot judge, waits for a person. Work measured from a commit outside `rf/integration` gets no skip; once sent back and merged with the branch, it is measured from a commit the branch holds. The check reads a repository agents can write (`../security/threat-model.md`).
