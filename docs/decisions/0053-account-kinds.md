# 0053. Accounts have a kind, and the operator has its own

- **Status:** accepted
- **Date:** 2026-12-25

**Context.** The operator, an AI that runs the factory for the project owner, answered decisions through the owner's own `admin` account, so the audit list could not tell the two apart. The project owner approved in chat on 2026-12-25 a separate operator account and a record of who acts. Which other answers must come from a person is a later step.

**Decision.**

- Every account is a person's, the operator's or a delegate's (for later). Existing accounts are people.
- The operator's account, `u-operator`, cannot sign in. Its scripts name it when they call `answerDecision`.
- Its role is `standard`, with membership of the factory's own project. `power_user` was not used: it would also allow changing the policy and its spending limits, and deleting the project. The one thing `standard` lacks and the operator needs, closing a task of its project's queue (`close_task`), is granted to the kind.
- Only a person answers a question about spending: one asked because work would go over the budget (rule `spend`), a change of the policy, or a playbook proposal that the app's rule says makes the playbook cost more (`proposalRaisesSpend`: a larger budget in money, turns or time, or a schedule that runs more often). The operator's and a delegate's answer is refused, whatever the option, and the question stays open (`canAnswerDecision`). `approveProposal` refuses the same proposals when called directly.
- The store records the kind with each answer and audit entry, from the stored account. Older records stay as they are and are shown as recorded before this was tracked.
- Work accepted by an account that cannot hold a GitHub connection is pushed with the connection of an account the app may act as: the one the project's policy names, the one that last saved the policy, then administrators, and the first of these with a connection for the organisation. Each must be an active person who is a member of the project or an administrator. With none, the push is skipped and the message names the accounts looked at. Copying a connection to the operator would store the token twice. Falling back for people too would let any member push with someone else's connection.
- The same membership rule now holds for the account the app acts as itself (`autopilotActorUserId`), which pushes `rf/integration` and the work the app accepts. The app still uses that one account's own connection.

**Not accepted by a person yet.** Two parts loosen a check and give the operator's account access that its role `standard` does not have: closing tasks of the queue, and pushing with another account's connection. An independent review found neither exploitable beyond gap 88. No person has accepted them; the project owner has been told of both.

**Consequences.** Compared with answering as `admin`, the operator can no longer: answer a question about spending, a change of the policy or of a workflow, or a tool permission; answer anything in another project; store or revoke a decision rule (`lib/autonomy/decision-rules.ts`); or use any screen or API that needs a login. No new question is asked. It can still apply any other playbook proposal, including one that changes the model, although the screen for that needs `power_user`. The kind is a record, not a barrier, and a delegate that is added later gets the same rights unless this is changed first (`../security/threat-model.md`, gap 88).
