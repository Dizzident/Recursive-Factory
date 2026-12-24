# 0041 A plan that names a weakening goes to a person

- **Status:** accepted
- **Date:** 2026-12-24

**Context.** Planners are told to write any weakened result or widened access as a choice for the approver, starting `Weakening to accept:` (`lib/claude/session-plan.ts`). That was prompt text only: owners' approval could still start such a plan. `../security/policy.md` §7 says a weakening is a person's decision.

**Decision.** A dispatched plan whose text holds that fixed form is asked of a person (`namesWeakening`, `lib/autonomy/hard-stops.ts`; `planBlockers`, `lib/autonomy/dispatcher.ts`). Owners' approval can no longer replace a person for it, which narrows what decisions 0011 and 0012 let owners clear. Only the fixed wording is matched, whatever stands around it; Markdown marks and one short bracketed label may stand inside it. The session's plan was approved by Claude acting as operator, who confirmed the gate-code change; that is not a person's acceptance.

**Consequences.** More questions, including for a plan that only quotes the phrase. A weakening described in other words is not caught. A revision in the same review cannot clear the ask by dropping the words; when a plan is split, each part keeps the ask; a new plan made after an owner re-plan is otherwise judged on its own text (`../security/threat-model.md`, Known gap 68).
