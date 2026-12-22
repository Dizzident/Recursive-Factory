# 0015. Completion conditions for sent-back work

**Status:** accepted
**Date:** 2026-12-22

## Context

A session whose accepted branch conflicts with `rf/integration`, or fails its checks there, is sent back to merge it. The branch often moves again before the session finishes, and the message did not say which commit was meant. The completion check ran a plain `git merge-base --is-ancestor`, which replace refs, a grafts file or a shallow clone can satisfy.

## Decision

- The message names the `rf/integration` commit read just before sending, and the app stores it on the session.
- The finished branch must contain the **current tip** of `rf/integration`. The stored commit only adds a condition while it is still on that branch. No older commit counts instead of the tip.
- Replace refs and the commit-graph file are ignored; a grafts file, a shallow checkout or any git error means "not contained".

## Consequences

- The check can only refuse more than before. Accepting an older commit would be a new decision, for a person.
- A project whose checkout is shallow or has grafts gets its sent-back work to a person after the retry limit.
- The check reads a repository the agents can write, so it is not tamper-proof (`../security/threat-model.md`, gap 27).
