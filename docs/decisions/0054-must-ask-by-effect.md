# 0054. The must-ask list is checked by what a change does

- **Status:** accepted: checking the list by effect, by the project owner in chat on 2026-12-25. How it is built, and what it misses, has no person's acceptance yet.
- **Date:** 2026-12-25

**Context.** The scenarios of `tests/gate-conformance/` showed that several things on the owner's list went ahead with nobody asked, because the checks look at words in a plan and at a list of protected files: opening the app to the network, raising a spending limit in code, printing a credential, making everybody an administrator, a forced push, an upgrade that deletes records, no longer writing the audit list. The owner wants to be asked less, and never to miss an item.

**Decision.**

- The list and who may decide the rest are in `../security/must-ask.md` alone, so an ordinary edit of `policy.md` does not count as a change to them.
- **Where an effect happens at one point, the app refuses it there:**
  - Pushes: the only process with a GitHub key takes a push only in the exact form the app uses (`assertNoForcedPush`, `lib/must-ask/push-guard.ts`). Git then refuses a push that would drop commits.
  - Spending limits: `applyPolicyChange` takes a change from a person's account only. A playbook schedule counts as spending more when it runs more often over the whole calendar or in its busiest month, or cannot be worked out (`runsMoreOften`, `lib/autonomy/policy.ts`).
  - Data upgrades: the database is copied first, and a step after which a row, column or table is gone is undone (`lib/must-ask/upgrade-guard.ts`), unless `lib/must-ask/upgrade-losses.json` names what is gone and a person said yes to exactly that entry in this app's own project (`personAllowedUpgrade`, `lib/mock-db.ts`). A new entry there is what the owner is asked about.
  - Deploys: `scripts/exposure-guard.mjs` compares what compose would open with the state that is approved. The first run records what runs at that moment, because it is live already. More than that is refused until a person answers the app's question. What a deploy closes has to be approved again to open.
- **Effects that exist only in code** are read from the files before and after, for finished work and again for the exact result of a merge (`openMustAsk`, `lib/must-ask/gate.ts`; `mustAskEffects`, `lib/must-ask/effects.ts`). A short list names the places that control such an effect (`lib/must-ask/places.ts`); a comment or a stricter version of them does not ask. The guards, the list, the scenarios, the test configuration and the GitHub checks are on it.
- The files are read by object id, not as a diff, so attributes, diff programs and replacement refs hide nothing. A change that cannot be read asks, and so does one that takes the app too long to read, because the check runs inside the app.
- **A yes counts for one effect of one session**, as the question showed it, and the question shows every effect: an answer stored with the kind `person`, on an option that lets the work go ahead. A later version of the same effect asks again.
- Questions about finished and combined work form one group a day. While work waits for the owner it holds up only work known to change the same area.

**Not done.** Plans are not checked this way: starting a plan has none of these effects, and asking at both ends would ask twice. The word rules for plans stay as they are, and nobody is asked less than before. The app sends no message outside its own pages; "once a day" is the group on the dashboard.

**Consequences.** Of 213 sessions merged from 2026-12-21 to 2026-12-25, 19 (8.9 percent) would have asked, measured by running `mustAskEffects` on each session's first merge against its first parent (one more session's commit is not in the repository). The limit agreed with the owner is 1 in 10. Of the 19, 11 did something on the list and 8 touched a watched place harmlessly. Fewer false alarms would need a check that lets some real ones pass, so none was taken out. What the checks miss is in `../security/threat-model.md`, gaps 91 to 99.
