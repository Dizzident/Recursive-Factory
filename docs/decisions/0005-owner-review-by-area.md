# 0005 Owners review by area

- **Status:** accepted
- **Date:** 2026-12-21

**Context.** Users who cannot read code cannot judge design or security changes, and many agents change the project in parallel.

**Decision.** Owner playbooks own documents in the repository and review plans and finished work that touch their paths (`lib/playbooks/ownership.ts`, `owner-review.ts`). Owned paths do not overlap between playbooks. All matching owners must approve; an unavailable review is not an approval.

**Consequences.** A person is asked less often. The documents are the standard and must stay true and small enough to be loaded (36,000 characters per owner). Hard stops still reach a person.
