# 0058. The delegate runs as a trial that only proposes

- **Status:** proposed. The project owner, a person, approved a trial that only recommends, in chat on 2026-12-25 at about 23:55 UTC. The operator, an AI, wrote this from its notes of that chat; there is no decision id in the app. Nobody has accepted this design, its limits on cost, or switching it on, and it is off.
- **Date:** 2026-12-26

**Context.** The app still asks many routine questions that an AI with the same facts could answer. Before anyone decides whether it may, the project owner wants to know how often it would give the same answer as the person or the operator who answers now.

**Decision.**

- For each open routine question, one Claude call says which option it would choose and why (`lib/delegate/shadow.ts`). That is stored as a `delegate_proposal` with the account kind `delegate`, beside the question and never on it.
- It cannot answer. No account of kind `delegate` is created, and `canAnswerDecision` refuses an id that has no account. A proposal is a record type of its own that no answering code reads. `lib/delegate` imports nothing that answers, starts work or changes a session or task; `tests/delegate-trial.test.ts` checks the imports. There is no setting for going live: that needs new code and the project owner's decision.
- Offered (`lib/delegate/eligibility.ts`) are five kinds, chosen by the question's stored fields: closing a task that may be fixed, starting queued work, letting a waiting plan give way, approving a plan that every owner approved, and passing on an owner's requested changes for finished work or a held merge. Anything else, and anything whose facts are missing or stale, is not offered.
- A question of those kinds is still held back when an owner escalated, could not review, or named a safety stop or a weakening; when a protected file is involved; or when the words check finds a must-ask word (`lib/delegate/must-ask.ts`). The words check reads the full stored text of the tasks, plan, last agent message and owners' verdicts, before anything is redacted or cut. It is wide, so many harmless questions are held back too.
- The call gets the owners' verdicts in full. Text from agents and owners is redacted and every line marked as quoted. The call has no tools and leaves no transcript.
- A proposal is shown only after its question is answered and while no other question about the same thing is open (`lib/delegate/agreement.ts`). The logs do not hold it.
- The trial is off for every project until a person switches it on (`setDelegateTrial`). It uses the planner's model and effort, at most $0.50 a call and $5 a project a day, and starts no call that the project's budget would ask about.
- The Autonomy page shows how often the option was the same, what "always say yes" would have scored, how many refusals and send-backs it also gave, and how many questions were held back and why.

**Alternatives.** An account for the delegate that `canAnswerDecision` refuses: more to get wrong than no account. Storing the proposal on the question: every reader of the question would then have to hide it. Asking Claude whether a question is must-ask: a must-ask question would have been offered to find out.

**Consequences.**

- The figure covers only the questions offered. It says nothing about the ones held back, which the page counts.
- Owners' instructions, a statement of what the project owner wants, and earlier answers are not given to the call yet, so the figure may be lower than a later version would reach.
- The trial's spending counts towards the project's budget like any other call.
- Someone who can read the database can read a proposal before answering, and past proposals can still influence later answers to similar questions (`../security/threat-model.md`, gap 95).
- The files in `lib/delegate` are gate code: a change to them asks a person.
