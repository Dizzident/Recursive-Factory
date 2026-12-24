# 0040. A waiting plan gives way only on a person's yes, and oversized batches are split

- **Status:** accepted
- **Date:** 2026-12-24

**Context.** On 2026-12-24 all 15 waiting batches were held by s-1414, an approved session that had not started and waited behind running ones for hours. Its four unrelated tasks covered 27 areas. Planned sessions hold their areas so new plans do not change the same files, so a plan of default priority kept priorities 95 to 97 from being planned.

**Decision** (the approved plan of s-1458; approved by Claude acting as operator under the project owner's delegation of 2026-12-23, which is not a person's acceptance).

- **Ask only.** A dispatched session that is approved, queued to start for more than 2 hours and holding back a ready batch of strictly higher priority on its areas raises "Let it give way?" (`release_plan`). The app releases it only after someone who may answer says yes, and only if it still qualifies then. A release on the app's own decision was requested and is **not built**: it would weaken when a person is asked, no person has accepted it, and it needs a decision of its own. Any later automatic release must act at most once per task (`gaveWayAt` records that a task has given way).
- **The released work goes back behind the urgent work.** Its tasks are held for 30 minutes (not the 24 hours of a rejected plan), and a batch with such a task takes no area of a more urgent batch that still waits.
- **Batch cap.** Tasks share a batch only when their predicted areas overlap and the batch stays within 10 code areas (`MAX_BATCH_AREAS`; docs/, tests/, shared documents and `serial:` marks do not count). A task with unknown areas goes alone.
- **Split.** A plan of several tasks that lists files in more than 10 code areas is closed before approval and each task is planned alone, with no hold. If the plan had to ask, every part still asks, whoever approves it, and keeps what the owners said. This also holds for an oversized plan the owners sent back to be planned again. A plan a person approved, or that has started, is not split; a single task cannot be.
- **Closed sessions.** A session closed this way is stored as `failed` with `closedReason`, reads "Closed", cannot be restarted or re-marked, and is not counted as a failure.

**Consequences.** Until someone answers, the urgent work keeps waiting. The question appears at the next dispatcher pass after the 2 hours, at most an hour later. A plan that still lends its areas (`BACKFILLS_PER_WAITING_PLAN`) holds nothing back and is not asked about. Smaller batches and split parts make smaller plans, so size alone may make fewer of them ask. A split costs extra planning runs. A plan that lists a whole folder counts as one area. The question is asked whenever the plan overlaps the urgent work, even if other work in progress holds it too (the question says so). A task that once made way keeps yielding to more urgent overlapping work that waits (`gaveWayAt` is never cleared), so a steady stream of urgent work can hold it back with only a waiting reason.
