# 0044. Decision rules: a first slice that answers nothing

- **Status:** accepted
- **Date:** 2026-12-25

**Context.** The project owner asked on 2026-12-24 to be asked less: an answer should be able to settle every later question of the same kind (it-818). The first plan for all of it was too large to review, and a rule that answers a question changes when a person is asked.

**Decision.**

- Build storage, scope, limits, matching and the permission checks only (`lib/autonomy/decision-rules.ts`). There is no answering path, no caller and no page.
- A rule's only choices are `reject` and `always_ask`. There is no accept, so nothing a rule could say would let work through.
- Scope is read from structured fields only. A missing or unreadable value never satisfies a condition.
- A rule is stored data about a project: project deletion revokes it and keeps the record.
- The module is gate code and a protected file.

If rules are ever made to answer, a task dispatch rule would cover more than the tasks in the question it was made from: it would turn down every later start-work batch the app would ask about in this project (except a batch with a task marked to always ask), security fixes included, and those tasks would not be asked about again.

**Not decided.** No person has accepted rules answering questions. That needs its own recorded acceptance, the brakes other unattended work has (pause, budget, usage limit, agent-host backoff, a free session slot) and one shared check that a rule's answer is not a person's.

**Consequences.** Nobody is asked less yet. The five answers, the rules list with Revoke and the first rule for combining held merges are not built; the operator keeps that rule outside the app.

**2026-12-25 (it-855): page, delegation and marks not built.** The rules page was not built, nothing calls the rules module, and the delegation is not recorded as rules. A (a named delegate) and B (a project-owner mark on finished-work answers) are not built. No person has accepted A, B or the wider visibility of stored rule records that a page would bring. A later proposal for A must cover each hard stop category in `docs/security/policy.md` section 1, and the delegate never ticks the project-owner box. A later proposal for B must meet these requirements: the box shows only to an administrator, on an `accept_work` question with a recorded commit; the proposal says which answers carry the mark; the box has its own `<label>` and one sentence beside it saying what ticking does; the server enforces the administrator check; a refused or dropped tick gets its own sentence and never the green recorded-answer message; an already answered question keeps its own sentence; and each bypass (direct action call, self-approval, an answer given for an earlier commit) has a test. Any administrator account could tick the box.
