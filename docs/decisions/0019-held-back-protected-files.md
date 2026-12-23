# 0019: The app holds back `.github` and CODEOWNERS changes instead of asking GitHub for the workflow scope

Status: accepted (2026-12-22, decision `dec-061e74af8691`).

## Context

The GitHub sign-in asks for `read:org repo delete_repo`, not `workflow`. GitHub can reject a push that changes workflow files without it, which would block the whole of an accepted session's work. Adding the scope would let agent-written branches change what runs in Actions, and every user would have to reconnect.

## Decision

The scope stays. A review push never carries a change to `.github/**` or to `CODEOWNERS` at the root or in `docs/`; it is pushed as a filtered copy without them, or not at all, and a person applies the held files (`../architecture/flows.md`, GitHub traffic).

## Consequences and limits

- A commit counts as a change when a protected value differs from every parent. A parentless commit among those sent counts for every protected file it has and every one the default branch has that it lacks. A `git merge -s ours` that keeps one parent's version is therefore not counted: a value in the sent commits must have been introduced by a sent commit, which the rule catches, and a value taken from the default branch is already on GitHub. Such a merge can still, when the branch is merged, put an older version back, or remove a file that the older default commit it merged did not have. Agents of the same project can alter the local copy (`../security/threat-model.md`, gaps 8 and 34).
- The session's worktree is kept until the default branch has the held contents, and a kept one keeps its branch checked out. A version the default branch had since the branch left it, and changed again, counts as applied. The folder stays for good when the files are never applied or are applied with different content; answering the question does not release it. More than 1000 held files are never counted as applied.
- Each derived commit and its source are recorded in the app database (`lib/git-derived-records.ts`; amended 2026-12-23, it-730). The mirror is a cache that a deploy recreates, so its `refs/rf-derived*` refs are rebuilt from those records before a review push is compared. Records lost before this change are not recovered: a branch whose GitHub tip is such a commit is refused until someone with access to that tip (the refused push does not hand it to the session) merges it into the branch.
- A filtered push counts as taken by the default branch only when a commit the app did not derive has it as a parent, or it is the tip. When nothing is left to push, an earlier review branch on GitHub stays as it is; the session says so.
- Squash and rebase merges of a filtered branch are not recognised.
- Workflows already on the default branch can still run code from the review branch.
- A filtered branch differs from the local one: its code may expect a workflow or action that was held back.
