# 0059 A notice belongs to a condition, and the app closes what it can test

**Status**: built by the operator's agent; no person has accepted it

**Date**: 2026-12-26

**Context**: On 2026-12-26, 24 notices were open: nine about one unreadable stored secret and four about the disk. Playbooks filed the same condition again in other words, and only the operator ever closed a notice (item B12 of the factory review). A first version let agent-written text reword a notice, join different problems and enter the user's list; an independent review found this, and the rules below are the narrower ones.

**Decision**:

- **The app's own tests** (`lib/notices/checks.ts`, job `notice_checks`, every 10 minutes; the disk in `lib/maintenance/disk-alert.ts`). Each condition has a key and one notice per project: `secret/...` (a stored value that cannot be decrypted), `agent-host/unreachable`, `claude/login`, `disk/...`. Seen again, the notice is updated and counted. The agent host counts as lost, or as another version, only after two failed checks in a row at least 2 minutes apart, so a deploy raises nothing.
- **Closing**. The app closes a notice only when its own test shows that the condition is over: status `cleared`, with the reason on the notice (`closed`, `events`), in the audit list and in the next daily digest. Two tests at least 8 minutes apart must agree, or 6 hours apart for a notice that opened again within the last day. A failed run's notice belongs to its playbook alone and closes on a later finished run of that playbook, and an integration notice about a session on the combined work. A test that fails or cannot tell changes nothing.
- **Coming back**. The same notice opens again with its history. One that a person closed stays quiet for 24 hours, unless the condition ended in between or got worse.
- **A refused Claude login** is recognised only by the code `auth_unavailable`, which comes from the app's own check before a call (`claude auth status`, `lib/claude/auth-resolver.ts`), never by the text of a result. A login refused in the middle of a call is an ordinary failure. Every failed run keeps its own notice beside the one login notice, which closes only when that same check finds a login twice.
- **What an agent writes never changes a notice**: not the title, description, advice or status. A repeat goes into the notice's history with its run, shown as "Later reports", and can only raise the severity (`addReport`, `lib/mock-db.ts`).
- **What counts as a repeat** (`lib/notices/same-condition.ts`): only a finding of the playbook that filed the open notice, which names a file, setting or record, and exactly the ones the notice names; never when either text touches security, credentials, money, personal data or data loss, may have been cut by the report parser, or when the finding is critical and the notice is not. This holds for a finding with the notice's title and for one that names the notice's id (`sameNotice`), which must also share half of its title words and agree on "no" or "not". A word-for-word repeat (title, description and advice) by the same playbook is counted on any topic. Everything else is a notice of its own.
- **The prompt** of a playbook run lists that playbook's own open notices that a finding could join, at most 3,000 characters, and asks the run to report every condition it finds. The app decides what is one notice.
- **The Team Manager** may say, inside the call it already makes, which open notices look alike. This is shown as a hint and changes no notice. There is no new operation and no new gate.
- **"Only you can do these"** (`lib/notices/user-list.ts`) holds only the app's own keyed notices, each with an instruction that is fixed text in the code, and is never cut. In the daily digest it is followed by "Reported by agents": severity, playbook, title and a link, without instructions. The dashboard shows the user's list in a panel of its own; a playbook's notice in "For your information" names the playbook.
- Decisions, questions and hard stops are not notices: `changeNotice` refuses them.

**What this changes in older decisions**: 0033 folded an identical title from any playbook and showed the newest text; now only the same playbook's finding folds, with the limits above, and the first text stays. 0033 also left out a list of open items in prompts and an id a report may name, at Security's request; both are built, with the limits above. 0052 said that the app never closes a disk item; it now does.

**Not built**:

- Merging notices that were open before this. `scripts/list-replaced-notices.mjs` lists, read-only, the open ones that one of the app's own notices replaces, for a person to close: `docker compose exec -T app node scripts/list-replaced-notices.mjs`.
- Closing by a model, a playbook or the Team Manager.
- Keys for notices raised in `lib/integration.ts`; the app recognises them by the titles it gives them, so a changed title there stops the closing (the notice stays open).
- A test for "rf/integration was not pushed" and for conditions the app cannot test, such as a finding about code.

**Consequences**: More playbook notices than under 0033: a repeat in other words about a credential, one from another playbook, and one that names nothing exact ("93% full", then "94% full") are each a notice of their own, also when the app has its own notice for the condition. The word checks read words, not meaning (threat model Known gaps, gap 98). A run's quality signals credit a repeat to the first run, not to the newest.

**Going back to an older version**: no data upgrade; all new fields are optional. Joined reports are entries of `history`, which older code shows on an open notice as "Earlier versions", although they were never its text, and with "Was … Now …". Older code removes them when such a notice is closed; the run's report keeps them. It shows a `cleared` notice as not open. This query lists every joined report:

```sql
SELECT r.id, json_extract(r.json, '$.status') AS status, json_extract(r.json, '$.title') AS notice,
       json_extract(v.value, '$.date') AS reported, json_extract(v.value, '$.sourceRunId') AS run, json_extract(v.value, '$.title') AS report
FROM records r, json_each(r.json, '$.history') v
WHERE r.type = 'attention_item' AND json_extract(v.value, '$.joined') = 1 ORDER BY reported;
```
