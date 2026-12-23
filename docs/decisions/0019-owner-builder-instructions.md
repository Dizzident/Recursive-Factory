# 0019 Owners own the instructions to planners and builders

- **Status:** accepted
- **Date:** 2026-12-23

**Context.** On 2026-12-22 owners reviewed 421 times and plans were revised 51 times, often for the same reasons. A correction lived only in one verdict; builders were only told to read the owners' documents. The project's owner asked for a way to turn corrections into standing instructions owned by the owners.

**Decision.** Each owner keeps a short rule file in its owned paths. Planner and builder prompts carry the matching rules, read only from the git blob the owner's review accepted. Recurring corrections queue a task that adds a rule. Flow: `../architecture/flows.md`; rules: `../OWNERS.md`.

Decided, accepted by Claude acting as operator, to whom the project owner delegated these decisions in chat on 2026-12-22 (decision dec-28d5f10f23bd):

1. Deleting a playbook or project also deletes its instruction-proposal records: approved.
2. Every removal or rewording of a rule, clarifications included, goes to a person (stricter than asked).
3. The session that writes a proposed rule into the file sees the proposed text first: approved.
4. New rules may be added with owner review only: accepted as a **loosening** of how the policy is applied (`../security/policy.md` §1 and §7), on two conditions: rules are read only from the blob id stored when the owner review accepted the file, any other blob being refused with a warning that logs no content; and hard-stop detection (`detectHardStops` plus the second check) runs on every added line, any hit going to a person.
5. The data schema version is raised (16) with an upgrade step that changes no stored record. It adds the list index for the proposals shown on the owner's page.

Later the same day, with the plan's approval (same delegation and decision):

- The first version of each owner's file needs a person's yes; only additions after it may skip one.
- A pending version is tied to the reviewed commit and blob, activated only if the accepted work still holds it, and a person's yes counts only on the decision that showed it.

**Consequences.** Both new modules are protected files. Stricter word patterns send many legitimate rules (anything about tokens, pushing, deleting, approval) to a person. The checks read words and can miss a permission worded as an ordinary rule; the limits are in `../security/threat-model.md`. A new record type, so the schema version is bumped to keep older code off the database.
