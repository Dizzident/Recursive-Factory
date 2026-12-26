# 0059 A notice belongs to a condition, and the app closes what it can test

**Status**: built by the operator's agent; no person has accepted it

**Date**: 2026-12-26

**Context**: On 2026-12-26, 24 notices were open: nine about one unreadable stored secret and four about the disk. Playbooks filed the same condition again in other words, and only the operator ever closed a notice (item B12 of the factory review).

**Decision**:

- **The app's own tests** (`lib/notices/checks.ts`, job `notice_checks`, every 10 minutes; the disk in `lib/maintenance/disk-alert.ts`). Each condition has a key and one notice per project: `secret/...` (a stored value that cannot be decrypted), `agent-host/unreachable`, `claude/login`, `disk/...`. Seen again, the notice is updated and counted.
- **Closing**. The app closes a notice only when its own test shows that the condition is over: status `cleared`, with the reason on the notice (`closed`, `events`), in the audit list and in the next daily digest. Two tests at least 8 minutes apart must agree, or 6 hours apart for a notice that opened again within the last day. A login failure, a failed playbook run and an integration notice about a session close on one recorded fact: a run that began later, used Claude and finished; a later finished run of the same playbook; the combined work. A test that fails or cannot tell changes nothing.
- **Coming back**. The same notice opens again with its history. One that a person closed stays quiet for 24 hours, unless the condition ended in between or got worse.
- **Playbook findings**. A run's prompt lists the project's notices. A finding may name one as the same condition (`sameNotice`), but the app decides (`keptApartBecause`, `lib/notices/same-condition.ts`): it keeps both when the finding touches security, credentials, money or data loss and the notice does not; names a record or setting (on such a topic also a file or quoted name) the notice does not name; has a "no" or "not" in the title where the notice has none, or the reverse; shares fewer than half of its title words with the notice; or, on such a topic, does not have the same title words in any order. A finding never joins one of the app's own notices, because the app closes those by a test that knows nothing of the finding: the prompt asks the run to write such a repeat as an `info` finding, which stays in its report. The notice keeps its shown text; the finding's words go under "Also reported as". A more severe finding raises it; `changeNotice` (`lib/mock-db.ts`) refuses to lower one that is or becomes open.
- **The Team Manager** sorts open notices inside the call it already makes: which look the same, and a next step. This is shown as a suggestion and changes no notice. There is no new operation and no new gate.
- **One list for the user** (`lib/notices/user-list.ts`): what only the user can do, with what to do, first in the lines the app adds to the daily digest and marked "Only you" on the dashboard. It names settings, never values.
- Decisions, questions and hard stops are not notices: `changeNotice` refuses them.

**What this changes in older decisions**: 0033 left out the list of open items in prompts and an id a report may name, at Security's request. Both are now built, with the checks above. 0052 said that the app never closes a disk item; it now does.

**Not built**:

- Merging notices that were open before this. The Team Manager may point at them; a person closes them.
- Closing by a model, a playbook or the Team Manager.
- Keys for notices raised in `lib/integration.ts`; the app recognises them by the titles it gives them, so a changed title there stops the closing (the notice stays open).
- Raising an app notice's severity because of a playbook's finding: the finding becomes a notice of its own.
- A test for "rf/integration was not pushed" and for conditions the app cannot test, such as a finding about code.

**Consequences**: A wrong join needs a report that names the notice and passes the word checks, which read words and not meaning (threat model Known gaps, gap 120). The checks are strict, so a reworded security or credential finding is often a second notice; the Team Manager may link the two. To undo a join, read the finding under "Also reported as" or in the run's report. No data upgrade: all new fields are optional. Code older than this shows a `cleared` notice as not open.
