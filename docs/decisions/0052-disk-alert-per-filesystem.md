# 0052 The app's disk alert keeps one keyed item per filesystem

**Status**: accepted

**Date**: 2026-12-25

**Context**: The disk alert raised one item for the data, code and log volumes together, found it by title, and replaced its text in place without keeping the old reading. A person closing it kept every volume quiet for 24 hours, also when another volume filled up or the disk went from 85% to 95%. The owner also saw one problem raised twice under different wordings (it-928).

**Decision** (approved plan of it-928, session s-1568; the person who approved it accepted the in-place update of an open disk notice on 2026-12-25 16:00 UTC: no record is removed and the earlier wording is kept in history, redacted and capped):

- The disk alert groups the three volumes by filesystem (`lib/maintenance/disk-alert.ts`) and keeps one open item for each. A volume whose filesystem cannot be read stays on its own.
- The item has a key, `disk/<volume label>`. `createAttentionItem` updates the open app alert with that key and keeps the replaced wording in `history`. A key holds only a volume label: never a path, device number or secret.
- An item a person closed keeps a filesystem quiet for 24 hours only if its detail names all of that filesystem's volumes and its severity is at least the new one. A closed item only stops a new item from being raised: an open item is always updated with the current readings.
- This replaces, for this keyed app alert only, the part of 0033 under which the app's own alerts are overwritten with no history. 0033's rule for playbook findings stays: they fold on an identical title and never into an app alert.

**Not built**:

- Matching playbook findings on a key a playbook returns. No person has accepted it.
- Matching a key across sources (a playbook's finding rewriting or hiding the app's alert or another source's item). Not accepted.
- Letting an owner's verdict clear the "change-log says weaken or loosen" stop. Not accepted.

**Consequences**: The same problem raised by a playbook under another wording still adds a second item. Volumes on one physical disk that report different device ids (for example btrfs subvolumes) get separate items. Items name volumes, not disks: after a volume's folder moves to another filesystem, an item closed in the last 24 hours can keep the new one quiet at the same or a lower severity (threat-model Known gaps). The app never closes these items, so one can stay open after two filesystems become one, and after a person closes the other it is updated with the same readings. An item keeps its severity when its volumes move apart, so it can show a volume as critical that never was, and closing it keeps that volume quiet up to critical for 24 hours.

**Later**: since `0059-notices-by-condition.md` the app closes a disk item once all its volumes are read below 85% twice, and a return opens the same item again.
