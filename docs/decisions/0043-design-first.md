# 0043. Design first for large changes

- **Status:** accepted
- **Date:** 2026-12-25

**Context.** On 2026-12-24 plans for large changes went back and forth between planners and owners two or three times, often over design points: each plan argued the design again, inside a plan for code. The project owner asked on 2026-12-25 for a different order: the Architect designs, Security and the Quality Manager review the design once (only a blocking problem sends it back), the builders build it, and the owners review the finished work (it-896).

**Decision.**

- **Marking.** A task is design first when `designFirst` is set or it has the label `design-first` (`isDesignFirst`, `lib/autonomy/design-first.ts`). Such a task is always planned alone.
- **Design session.** Its brief asks for a design only, written as the Architect would: one new decision record that ends in a `## Slices` section with one `### Slice N: <title>` heading per slice (at most 8, each at most 15 files, in build order), no code, tests or scripts. Its plan and its finished work are reviewed like any other session's. The finished-work review is the one design review: the Architect owns `docs/decisions`, and the Quality review and the other owners' review run for every change.
- **Slices.** When the design session's work is merged into `rf/integration`, each dispatcher pass (`createDesignSlices`) reads the decision records that merge added, from the merge commit in the shared checkout's object store, never from a worktree. It queues one task per slice, planned alone, ranked in build order and labelled `design-slice`, with `design` naming the record and slice. It records `designSlices` on the design task so this happens once, and each slice has a review key, so a retry creates nothing twice. If the record has no slices, nothing is queued and an inbox item says so.
- **Slice reviews.** A slice's brief names the record and tells plan reviewers the design was reviewed when it was merged: they check that the plan follows it, and a blocking problem still goes back as usual. Nothing in the code skips, shortens or changes a review or gate.
- **Order** (added 2026-12-26, it-991). A slice starts only after every earlier slice of its design is merged (`waitsForEarlierSlice`, `lib/autonomy/slice-order.ts`). Before, the order was only a small difference in priority, and a slice could start before the one it builds on. When an earlier slice is closed or can no longer be shown to be merged, the app asks whether to go on without it or to drop the later ones (`syncSliceQuestions`, `lib/autonomy/slice-order.ts`); until then they wait. An administrator, a power user of the project or its operator account may answer. The operator account is an AI's, so its answer is not a person's.

**Alternatives rejected.** A new workflow step kind for design: the finished-work review already gives the design one review by every owner, with no new gate code. Creating slices when the design is accepted rather than merged: slices would be planned against a base without the record.

**Consequences.** Large work takes one more session up front, and fewer plan revisions after. Not built: the planner does not yet mark an oversized plan as design first by itself, and owners' non-blocking comments on the design are not copied into the slice tasks (the slices read the merged record).
