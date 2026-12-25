# 0038. Security's verdict, not the word match, sends a weakening to a person

- Status: accepted
- Date: 2026-12-24

## Context

Any added line in a security document with a word such as "allow" or "skip" asked a person, even when the owner approved. The source reflection of task it-723 reports that most of those escalations were accepted as not weakenings (the figure was not reproduced). The project owner, a person, decided in chat on 2026-12-23 at about 16:15 UTC that the word match becomes a hint to Security, and that only Security's own judgement that something weakens comes to the person (decision `dec-98305919cc23`). This is a weakening of a check, and they accepted it as one.

## Decision

- `lib/playbooks/policy-diff.ts` returns `hard` reasons and every `flagged` line. `lib/playbooks/weakening-clearance.ts` makes the one decision; nothing is decided by matching the text of a reason.
- The Security owner gives a structured verdict per changed security document (`weakeningVerdicts`). Anything unclear is `cannot_judge` and asks.
- The hard cases and the other limits are listed in `../security/policy.md` section 1. A change-log line matching "weaken" or "loosen" became a hard case (it also catches "not a weakening", which only asks more often). Since 0052 Security's verdict can clear such a line at finished work and merge review.
- Every file that decides whether a person is asked is a protected file: `diffHardStopPaths` includes all of `GATE_CODE_FILES` and `docs/security/policy.md`.
- Each cleared flag is recorded in the audit list and a daily attention item (`lib/autonomy/skipped-questions.ts`).

## Consequences

- A wrong or steered verdict lets a weakening through without a person (threat-model gap 64).
- A Security approval of a changed security document without a verdict now asks, also when no word matched.
- More changes are protected files, so more finished work asks a person for that reason.
