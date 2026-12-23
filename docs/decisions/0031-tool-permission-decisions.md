# 0031. A tool permission nobody sees becomes a decision for the conversation's owner

- Status: accepted
- Date: 2026-12-23

## Context

In `manual` permission mode (0007) a conversation waits for an answer before it runs a tool. With no browser attached nobody saw the request, and the conversation waited until it expired.

## Decision

- After a short grace period with no browser attached, the app raises a `tool_permission` decision (`lib/claude/permission-requests.ts`).
- **Who answers:** only the conversation's owner, while a member of the project. No administrator override, and no automatic, owner-playbook, policy or timeout answer.
- **Who sees what:** project members, administrators who are members included, see that the session is waiting and the tool's name. The tool's input is not in the decision, the audit, the logs or the stored request; it is read in the owner's conversation.
- **Deny only.** Allowing without the input in view was proposed and not accepted by the person who approved the change. Allow stays in the conversation.
- The browser route and the decision send through one claim, so one answer reaches the agent. A failed send releases it, and a new decision is raised if the earlier one was used up.
- **Expiry:** a conversation idle for 30 minutes is expired and stopped as before; the decision is withdrawn then, also when the agent host cannot be reached. It is also withdrawn when the turn ends, the process is gone or paused, or the session ends.

## Consequences

- The owner has about 30 minutes to answer. The expiry was not lengthened.
- From the decision the owner can only let the agent carry on without the tool, or open the conversation.
- The delivery claims are held in memory and are lost on restart.
