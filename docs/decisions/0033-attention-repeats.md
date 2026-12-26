# 0033 Repeats in the attention inbox fold on an identical title and keep the earlier text

**Status**: accepted

**Date**: 2026-12-23

**Context**: A person acknowledged 52 open items by hand, most of them repeats. `createAttentionItem` already folded on an identical title, replacing the text, and playbooks word one problem differently from run to run. Folding changed findings into an older item can move a finding out of sight, which Security classes as a weakening in part.

**Decision** (approved plan of it-721 with the conditions of decision `dec-9f8762250a72`, Claude acting as operator under the project owner's standing delegation of person-only decisions of 2026-12-23; no person has accepted it):

- A playbook finding folds into an open item only when the title is identical, ignoring case (same project, same members-only flag, both raised by playbooks). It never folds into a decision or one of the app's own alerts or notices. Where redaction or the 200-character limit may have changed the title, it folds only into the same playbook's item with equal detail and recommendation (a digest or run failure: only into the same playbook's item).
- The item keeps the earliest `createdAt`, shows the newest detail and recommendation, and never lowers its severity. Each replaced wording goes into a collapsed history. A changed text shows "Updated <time>" and sorts as newly changed within its severity.
- History holds at most 10 versions of at most 2,000 characters each, redacted before storing, and is dropped when the item is acknowledged, dismissed or answered.
- Nothing is closed, deleted or merged automatically, and existing items are not merged.
- Left out: the open-items list in prompts and the `updates` id (Security asked for the fail-closed option only, and each is a new way for one run to choose which item it overwrites), and topic keys (the operator forbade loose matching).

**Consequences**: Reworded titles, such as "93% full" then "94% full" in a title, still add separate items. Older wording can fall out of the history (threat-model gap 55). Run quality signals credit a folded item to its newest run and do not use `seenRunIds`.

**Later**: `0052-disk-alert-per-filesystem.md` gives the app's disk alert a key, so that one app alert is updated in place with history. Playbook key matching is still not built. `0059-notices-by-condition.md` narrows the rule for playbook findings above: only the same playbook's finding folds, only when it names the same things, never on a sensitive topic unless it is word for word the same, and the first text stays shown. A prompt lists the playbook's own open notices and a finding may name one, with checks by the app; the app closes notices whose condition its own test shows is over.
