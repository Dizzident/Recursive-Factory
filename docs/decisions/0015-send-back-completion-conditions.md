# 0015. Completion conditions for sent-back work

**Status:** accepted
**Date:** 2026-12-22

## Context

A session whose accepted branch conflicts with `rf/integration`, or fails its checks there, is sent back to merge it. The branch often moves again before the session finishes, and the message did not say which commit was meant. The completion check ran a plain `git merge-base --is-ancestor`, which replace refs, a grafts file or a shallow clone can satisfy.

## Decision

- The message names the `rf/integration` commit read just before sending, and the app stores it on the session.
- What is checked out must be the commit of the session's own branch, and it must contain the **current tip** of `rf/integration`. The stored commit only adds a condition while it is still on that branch. No older commit counts instead of the tip.
- Replace refs, grafts and the commit-graph file are ignored when ancestry is asked; a grafts file git lists, a shallow checkout or any git error means "not contained".

## Consequences

- The check adds refusals. The one difference the other way: a tag named `rf/integration` no longer takes precedence over the branch. Accepting an older commit would be a new decision, for a person.
- In a consistent repository the tip already brings the stored commit, so that condition only matters when git fails or reports an inconsistent history.
- A project whose checkout is shallow or has grafts gets its sent-back work to a person after the retry limit.
- The check reads a repository the agents can write, so it is not tamper-proof (`../security/threat-model.md`, gap 27).
