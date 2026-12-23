# 0030 A Quality Manager owner tries to break the work

- **Status:** accepted
- **Date:** 2026-12-23

**Context.** Finished-work checks run the type check, tests and lint; nothing tried to break the work. On 2026-12-22 tests passed as a normal user and failed as root, timing tests were flaky, and tests written after the code had never been seen to fail. The project's owner asked for a Quality Manager that acts adversarially.

**Decision.** A fourth owner template, `quality-manager-owner`, installed only in `p-recursive-factory`, owns `docs/quality/**`.

- **Who reviews.** It reviews every non-empty finished change, in the change delivery step "Quality review" (a direct input of acceptance), and the release's user journeys beside the QA journeys slot. It is read-only and runs nothing. It never reviews or approves a plan. Its rules for planners and builders (`docs/quality/builder-instructions.md`, `0020-owner-builder-instructions.md`) still reach planners.
- **What its approval cannot do.** It clears no hard stop, is never Security's or the Architect's approval, and never replaces asking a person. A review by it alone counts as no review when the app cannot read which files changed, so a person is still asked.
- **Missing evidence.** A review finding without a file, a line, an input, a problem and a fix is dropped, and the model's free-text reasons are not read. A change request with no finding left asks a person; it never approves. In the daily pass an improvement finding that cites no `file:line` is dropped.
- **Daily tasks.** They are labelled `quality`, take their priority from the severity, are not owner-approved, and follow the joint review's cap of new tasks and its rules for asking before a start (`0025-owners-joint-review.md`).

Decided by Claude acting as operator, to whom the project owner delegated these decisions in chat on 2026-12-22 (decision dec-45ecbdb97d22).

**Consequences.** Every finished change in the factory project costs one more owner run, and there is a daily run. It takes part in the joint review as every installed owner does. The app checks that evidence is present, not that it is true: a cited line is not opened. Root against project user and flakiness are judged from code, the latest CI result per branch and recorded test results; older CI history does not exist.
