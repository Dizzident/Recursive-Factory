# 0011 Owners may clear some hard stops on a plan

- **Status:** accepted
- **Date:** 2026-12-22

**Context.** Hard stops are found by keywords. On this project most plans name secrets, deletion, access or the policy only to guard, test or document them. On 2026-12-22, 21 of 25 plans stopped for a person; in 10 of them the Security owner and the Architect had both approved. The queue waited on a person who mostly confirmed what the owners had already said.

**Decision.** In a plan review each owner gives a finding per listed stop (`mentions_only` or `acts`, quoting the plan). Credentials, deletion, access and policy stops are cleared when the Security owner finds the plan only mentions each, every owner who reviewed approves, both Security and the Architect took part, no owner finds that the plan does it, and the plan lists no protected file (`clearStopsByOwners`, `lib/autonomy/policy.ts`; `clearStopsOnPlan`, `lib/autonomy/dispatcher.ts`). Payments, force pushes and an agent asking for a human are never cleared. When owners still object after the revisions run out, the tasks are planned again with their notes instead of asking a person, at most twice per task. Approved by the person who owns this project.

**Consequences.** Fewer questions; a wrong finding lets a plan run that a person would have stopped. That is bounded: finished work that touches a protected file still asks a person, owners review finished work in their area, and each cleared stop is audited and listed daily for a person to check. The checklist that defines "does it" lives in `docs/security/policy.md` §1 and the owners' plan-review prompt (`lib/playbooks/owner-run.ts`).
