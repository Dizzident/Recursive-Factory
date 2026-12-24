# 0036 A Team Manager unsticks work through a closed list of operations

**Status**: accepted

**Date**: 2026-12-24

**Context**: Work could wait for days (an approved session nothing started, an idle agent, a task held after failed plans) until a person happened to look. Change delivery already named a "Team Manager" as its workflow owner, and the daily cycle kept a slot for its pass.

**Decision** (approved plan of it-725; a person approved it on 2026-12-23 19:22 UTC with no conditions, which by the plan's own wording accepts its choices A to G, including the weakenings listed in `docs/security/change-log.md`):

- Detection is code over the app's own records. A model call only words likely causes and suggests backlog changes. It has no tools.
- Its own run (scheduled, manual or the daily-cycle step) acts only through the operations in `lib/team-manager/operations.ts`. Each re-reads the record, is capped per run and per target, and is recorded in the audit list. None answers a decision, approves a plan, accepts work, clears a hard stop, deletes or pushes.
- Choice E: it replaces the Architect as workflow owner of change delivery and incident, including the choice at a retry limit, which can spend again (`lib/workflows/owner.ts`). It also chairs the owners' review. That workflow ships switched off; when on, a run can add up to 8 tasks and make 15 priority changes (`lib/workflows/templates.ts`, `docs/WORKFLOWS.md`). The Architect is the fallback. These two roles work through the workflow engine, outside the operation list and its per-run and per-target limits.
- Which operations exist at all, and whether it holds those roles, is a constant per choice in `lib/team-manager/gates.ts`. No setting or playbook edit changes it.
- It never changes a policy or a rule: a recurring problem becomes a task for Security or Architect that asks a person before anyone works on it.
- A stored record it cannot read makes it do nothing, so the caps cannot be reset by accident.

**Consequences**: It can restart agent work and spend money with nobody asking, within the pause, usage limit and budget checks; a nudge also obeys the session limit, and holds a slot while it starts. Text from tasks, sessions and logs reaches a scheduled model call (threat-model gap 62). A choice is withdrawn by changing its constant.
