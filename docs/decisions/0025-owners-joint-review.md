# 0025 Owners review the application together and rank the queue

- **Status:** accepted
- **Date:** 2026-12-23

**Context.** Each owner ran alone and raised tasks without seeing the others' findings, and nothing ranked the queue as a whole. The workflow thread is one run's record, not a conversation.

**Decision.**

- A workflow template `owners-review`, shipped switched off, with one-shot owner calls and a chair (`../WORKFLOWS.md`).
- A per-project owners' chat that persists across runs, for project members only.
- Model output proposes; code applies (`lib/workflows/owners-review/apply.ts`): caps of 8 new tasks and 15 priority changes, only queued tasks of automatic origin, no closing, merging or rewording.
- On an objection the owner of the area wins (Security, then UX Designer, then Architect, by their owned and review paths and task labels); otherwise the chair decides. A disagreement involving a hard stop goes to a person.
- Tasks it creates are owner-approved and **start without asking unless** a hard stop matches, a person's chat message reached the run, any installed owner did not take part or the area is unknown (stricter than the approved "an owner of the area": the area is judged from paths an author chose to name), or the task came from a disputed item (or an existing gate applies). This is a loosening, accepted under decision dec-f72924bfcdb6 (`../security/change-log.md`).

A later review by Security added a word list: a new or re-ranked task that mentions credentials, deleting, access and the like asks too (stricter; `../security/threat-model.md` gap 43).

**Consequences.** Many tasks that only mention such a word ask. One failed owner makes every new task of that run ask. The queue's order and content can change once a day without a person deciding each time. Duplicates stay until a person closes them. Text a person may have influenced is not carried to later runs, so those runs know less. Costs are bounded per call and per run, not by what is worth reviewing.
