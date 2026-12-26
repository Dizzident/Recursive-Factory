# 0056. Security's verdict can clear a change-log line that says weaken or loosen

- Status: accepted
- Date: 2026-12-25

## Context

A line of `docs/security/change-log.md` saying "weaken" or "loosen" asked a person whatever Security said, also when the line said nothing was loosened. The source reflection of task it-947 reports that 33 of 66 finished-work questions on 2026-12-25 were raised only for this (not reproduced). The project owner, a person, accepted this loosening in chat on 2026-12-25 at 11:48 UTC. The approval of the plan of session s-1561 at 15:58 UTC the same day was given by the operator, an AI, using the owner's account, and is not a person's acceptance.

## Decision

- At finished work and merge review, Security's structured answer may clear such a line. The exact conditions are in `../security/policy.md` section 1.
- Security answers `changeLog` (`none_or_not_built`, `accepted`, `new_loosening`, `cannot_tell`) and, with `accepted`, `acceptedDecision`. Anything unclear asks.
- The app reads the citable decisions from its own records (`citableAcceptances`, `lib/playbooks/owner-review.ts`, a protected file) and shows Security only those, quoted as data.
- An accepted finished work counts only for its own commit (`reviewedCommit`): the latest acceptance, with the branch still there and `session.reviewRecord` still marked accepted by a person. The app clears or replaces that record on every later finished turn, on "keep going" and on every hand-back of the merge review.
- A later answer takes an approval back unless the app lists it as leaving approvals standing, so a new decision type or option takes back until someone lists it. The cost is more questions to a person: a "Not now", a denied tool call, and a stopped release or left dispute that names no session also count.
- Only an answer recorded as a person's can be cited (`0053-account-kinds.md`): the operator is an AI. That covers what it answered through `u-admin` before 2026-12-26 03:16 UTC, and an answer whose account is no longer a person's. Its rejections and stops still take approvals back.
- The planning stage passes no citable decisions, so it asks as before.

## Consequences

- A wrong or steered answer lets a loosening through without a person (threat-model gap 93). This is a weakening.
- Security's prompt gets a new text channel: notes and question lines of those decisions. This is a weakening in part.
- Large or redacted changes, and reviews whose notes or earlier rounds are long, still ask.
