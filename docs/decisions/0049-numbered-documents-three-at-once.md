# 0049. Up to three sessions at once may change the threat model or the decision records

- **Status:** accepted
- **Date:** 2026-12-25

**Context.** Decision 0037 made sessions whose plans list `docs/security/threat-model.md` or anything in `docs/decisions/` run one at a time. By 2026-12-25 nearly every plan adds a known gap or a decision record, so at 20:07 UTC all nine approved plans (among them the fix for app secrets reaching project-user processes, it-939) waited in one line behind one running session, and the planner stopped planning new work because too many plans were waiting (`lib/parallel/capacity.ts`). The project ran one session where it allows five.

**Decision** (made by Claude acting as operator under the project owner's delegation of 2026-12-22 and 2026-12-25, which asks it to unblock the factory when it is stuck).

- The `serial:` areas of the threat model and of the decision records become shareable areas (`SHAREABLE_AREAS`, `lib/dispatch/areas.ts`): up to three sessions at once may hold each; a fourth waits. This changes part of decision 0037; the rest of it stands.
- Each `builder-instructions.md` still takes one session at a time: the instruction gate accepts one change at a time.
- Nothing else changes. Integration still hands back a gap or record number a branch doubles (`lib/integration-numbers.ts`) and any merge conflict; the owner of each document still reviews the merged result.

**Consequences.** More sessions in parallel, and more hand-backs: two of three sessions adding a gap at the end of the threat model will conflict or double a number, and the later one is handed back to renumber. That costs one short round per collision instead of hours of waiting. When integration renumbers new entries itself (it-934), the hand-backs go away and the limit can be raised or dropped.
