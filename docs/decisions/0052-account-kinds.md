# 0052. Accounts have a kind, and the operator has its own

- **Status:** accepted
- **Date:** 2026-12-25

**Context.** The operator, an AI that runs the factory for the project owner, answered decisions through the owner's own `admin` account, so the audit list could not tell the two apart. The project owner approved in chat on 2026-12-25 a separate operator account and a record of who acts. Which answers must come from a person is a later step.

**Decision.**

- Every account is a person's, the operator's or a delegate's (for later). Existing accounts are people.
- The operator's account, `u-operator`, cannot sign in. Its scripts name it when they call `answerDecision`.
- Its role is `standard`, with membership of the factory's own project. That is enough for every decision a member may answer. `power_user` was not used: it would also allow changing the policy and its spending limits, and deleting the project. The one thing `standard` lacks and the operator needs, closing a task of its project's queue (`close_task`), is granted to the kind.
- The store records the kind with each answer and audit entry, from the stored account. Older records stay as they are and are shown as recorded before this was tracked.
- Work accepted by an account that cannot hold a GitHub connection is pushed with the connection the app already uses for the project: the one that pushes `rf/integration` and the work the app accepts itself (`autopilotActorUserId`). Copying the owner's connection to the operator would store the token twice. Falling back for people too would let any member push with someone else's connection.

**Consequences.** The operator can no longer answer a change of the intervention policy, a change of a workflow or a tool permission, and answers nothing in other projects. Nothing else is refused and no new question is asked. The kind is a record, not a barrier (`../security/threat-model.md`, gap 88).
