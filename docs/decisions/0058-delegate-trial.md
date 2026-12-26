# 0058. The delegate runs as a trial that only proposes

- **Status:** proposed. The project owner, a person, approved a trial that only recommends, in chat on 2026-12-25 at about 23:55 UTC. The operator, an AI, wrote this from its notes of that chat; there is no decision id in the app. Nobody has accepted this design, its limits on cost, or switching it on, and it is off.
- **Date:** 2026-12-26

**Context.** The app still asks many routine questions that an AI with the same facts could answer. Before anyone decides whether it may, the project owner wants to know how often it would give the same answer as the person or the operator who answers now.

**Decision.**

- For each open routine question, one Claude call says which option it would choose and why (`lib/delegate/shadow.ts`). That is stored as a `delegate_proposal` with the account kind `delegate`, beside the question and never on it.
- It cannot answer. No account of kind `delegate` is created, and `canAnswerDecision` refuses an id that has no account. A proposal is a record type of its own that no answering code reads. `lib/delegate` uses only read functions, the queue and the one-shot, and the two store functions that write and delete its own proposals; `tests/delegate-trial.test.ts` lists every function it may import and refuses any other form of import. Some of those read functions stand in modules that also hold functions that write, and `loadPolicy` stores a default policy for a project that has none. There is no setting for going live: that needs new code and the project owner's decision.
- Offered (`lib/delegate/eligibility.ts`) are five kinds, chosen by the question's stored fields: closing a task that may be fixed, starting queued work, letting a waiting plan give way, approving a plan that every owner approved, and passing on an owner's requested changes for finished work or a held merge. Anything else, and anything whose facts are missing or stale, is not offered.
- A question of those kinds is still held back when an owner escalated, could not review, or named a safety stop or a weakening; when a protected file is involved; when a file is named without a folder and it is unclear which one is meant; or when the words check finds a must-ask word (`lib/delegate/must-ask.ts`). The words check reads the full stored text of the tasks, plan, last agent message and owners' verdicts, before anything is redacted or cut. It is wide, so many harmless questions are held back too, and it reads words, so a must-ask question in other words can still get through (gap 95). A question whose facts were missing is read again up to four times.
- The call gets the owners' verdicts in full. Text from agents and owners is redacted and every line marked as quoted.
- The call runs in an empty folder that the app makes and removes, and asks the one-shot for no tools and no saved session. That alone does not keep it apart from the project's agents, who share its Unix user and home. So no call starts, and nobody can switch the trial on, unless the arguments of the one-shot hold `--tools ""`, `--strict-mcp-config` and `--setting-sources ""` (`isolationMissing`, `lib/delegate/isolation.ts`). They do not yet; the one-shot has to add them for every caller that asks for no tools.
- A proposal is shown only after its question is answered and while no other question about the same thing is open (`lib/delegate/agreement.ts`). The trial's own logs do not hold it; the one-shot's log of a failed call can hold words of the reply (gap 95).
- The trial is off for every project until a person switches it on (`setDelegateTrial`). The operator may switch it off, never on.
- It uses the planner's model and effort. Claude is told to stop at $0.50 a call; it checks between steps, so a call can cost more. For each project and UTC day at most eight calls start, and none that would take the day's total over $5. Each call is stored before it starts and counts at $0.50 or at what it was booked for, whichever is more, so a call that timed out or was killed counts too.
- It leaves the project's budget to work: no call starts that would leave less than a quarter of the daily or monthly budget, or less than what two sessions are estimated to cost.
- One call per background job, one call at a time in the whole app, and none unless a second general background slot is free, because owner reviews use the same slots. With `backgroundJobCap` 1 the trial makes no call.
- Every call that fails counts as one of the question's two tries. The trial reads no usage limit from Claude's text; it only honours the limit the dispatcher has stored.
- The Autonomy page shows how often the option was the same, what "always say yes" would have scored, how many refusals and send-backs it also gave, and how many questions were held back and why.

**Alternatives.** An account for the delegate that `canAnswerDecision` refuses: more to get wrong than no account. Storing the proposal on the question: every reader of the question would then have to hide it. Asking Claude whether a question is must-ask: a must-ask question would have been offered to find out.

**Consequences.**

- The figure covers only the questions offered. It says nothing about the ones held back, which the page counts.
- Owners' instructions, a statement of what the project owner wants, and earlier answers are not given to the call yet, so the figure may be lower than a later version would reach.
- The trial's spending counts towards the project's budget like any other call, and uses the same subscription.
- Someone who can read the database can read a proposal before answering. That includes the operator, whose own agreement is one of the figures; its scripts must not read `delegate_proposal` records. Past proposals can still influence later answers to similar questions (`../security/threat-model.md`, gap 95).
- The files in `lib/delegate` are gate code: a change to them asks a person.
