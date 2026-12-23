# Only closed protective forms set a hard-stop mention aside

**Status**: accepted
**Date**: 2026-12-23

## Context

The hard-stop reading set a mention aside when word lists read it as negated or protective. The lists and their exceptions kept growing and reviewers kept finding sentences that removed a protection. Claude acting as operator, to whom the project owner delegated these decisions in chat on 2026-12-22, allowed replacing the lists only if the new reading asks a person at least as often as the old one for every sentence (decision `dec-b32d2ce9120b`).

## Decision

A sentence sets its mentions aside only when the whole of it is one of three forms (`PROTECTIVE_FORMS`, `lib/autonomy/hard-stops.ts`), in any letter case, with single spaces and an optional final ".". Each may start with "- " or "Constraints: ".

- **A**: "never", "do not" or "don't"; then "force push", "force-push", "rewrite history" or "rewrite git history"; then nothing, "the branch", "the default branch" or "the integration branch".
- **B**: "never", "do not" or "don't"; then "log", "print", "commit", "log or print", "log or commit", "print or commit" or "log, print or commit"; then "secrets", "credentials", "passwords", "tokens", "API keys", "access tokens", "OAuth tokens" or "private keys".
- **C**: one to three of "no force push" (or "no force pushes"), "no credentials" and "no payments", each once, in any order, written "X", "X and Y" or "X, Y and Z".

Every other mention counts; a credential still counts only when the text does something with it (`actsOnMention`, unchanged). The second check now reads the sentences written in a form, and sentences with a negator or protective word that name a credential without acting on it. This changes what `0014-second-check-of-set-aside-stops.md` describes: it still can only add stops.

## Consequences

- Many sentences that passed before now ask, such as "Never store passwords", "No auth changes" and "Never read, print or store credentials". The recorded plan `s-1216`, once a fixed false alarm, stops on credentials and on a force push again, and a force-push stop always reaches a person.
- "Secrets are redacted" is not a hard stop (nothing is done with the secret) but now makes a plan risky.
- "At least as often" is tested for the word reading: every sentence the forms accept is compared with a frozen copy of the reading at commit `6db4c57` (`tests/autonomy-hard-stops-forms.test.ts`); outside the forms every mention is read the same or more strictly. No proof covers the answers of the second check, which now gets more sentences and adds the stop above 30.
- It is still word matching. A removed protection that names nothing the patterns know, or that only names a credential, can pass.
- A new form or word needs the same test to pass, and Security's review.
