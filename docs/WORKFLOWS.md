# Playbook workflows

Not part of `SPEC.md`. A **workflow** is an ordered graph of steps across playbooks, owners and developer sessions. Each **run** of it has a workflow owner and one shared thread that every step reports into. Workflow steps only call services that already existed; hard stops, spend limits, the intervention policy, the agent host and what agents may access are unchanged.

Code: `lib/workflows/*` (engine, store, thread, triggers, templates, steps, view), `app/components/workflows/*`, project page → **Workflows**.

## Definitions

A definition is a versioned per-project copy of a template (`lib/workflows/templates.ts`). Every edit saves a new version. A run keeps the steps it started with, so an edit never changes a run in progress.

| Field | Meaning |
|---|---|
| step `kind` | `playbook`, `owner`, `session`, `gate`, `decision`, `action` |
| step `uses` | the handler that does it (`lib/workflows/steps`) |
| `needs` | earlier steps; steps with no dependency between them run in parallel |
| `join` | waits for all inputs and runs whatever their outcomes were; other steps are skipped as blocked when an input did not pass |
| `guard` | a review or check that must not be removed silently (see Safety) |
| `loop` | where an outcome goes back to, and how many times |
| `slot` | a place kept for a role that does not exist yet; always skipped and shown as such |

Outcomes are `pass`, `request_changes`, `escalate`, `failed`.

`validate.ts` refuses cycles, unknown steps or handlers, a loop that does not point to an earlier step, and unknown trigger kinds.

## Runs

- **State** is stored per step (`waiting`, `running`, `done` with an outcome, `skipped`). A run is `running`, `waiting` (only a person can move it), `completed`, `failed` or `cancelled`.
- **Resume.** Running steps are asked again after a restart and attach to the playbook run, session or decision they recorded. An orphaned playbook run is re-run once.
- **Hand-backs.** `request_changes` resets the named step and everything after it, with every reason at once. Past the limit the workflow owner decides (try once more, stop, or ask); a person is asked only when the owner escalates or cannot decide.
- **Budget.** One per run, checked before a playbook or owner step starts, using the Claude cost ledger. The project's spend guard applies as before.
- **Cancel** stops further steps of that run only. Sessions and playbook runs already started finish on their own, and a delivery session that then finishes gets a new run that can accept and integrate its work.
- **Moving on.** Signals (playbook run finished, session changed, finding, feedback, integration ready, workflow finished) and dispatch events advance runs; the autopilot scan advances every active run as the fallback.

## The thread

Ordered messages per run: who (role), verdict, summary, hand-back reasons, evidence links, the owner's notes and the final report. It is a shared record, not one long Claude conversation: each step is its own run and reads the messages written before it started, redacted and capped at 8,000 characters (hand-back reasons are kept first). The run page shows it as a timeline; sessions, dispatched tasks and decisions link to it.

The **workflow owner** is the first of the definition's owner roles the project has (Change delivery: Team Manager, else Architect). Its notes at joins and its final report are written by the app from step outcomes, without a Claude call. It spends a call only for the retry-limit choice, and asks a person instead when the budget, the failure limit or the usage limit does not allow one. The Team Manager counts as an owner role whether its own schedule is on or off.

The final report stays on the run and in the audit list. The Daily Orchestrator sees it only through what its collectors already read; there is no separate delivery of the report to it yet.

## Triggers

`cron`, `event` (dispatch events, `integration_ready`, `feedback`), `finding` (kind and minimum severity), `workflow` (another run completed or failed), `manual`. One run per occurrence. An automatic trigger other than cron starts nothing while the workflow already has an active run.

## Templates

Only **Change delivery** and **Daily cycle** are on by default. The others are off so that nothing starts spending without being switched on. The daily digest reports the latest owners' review (status, created task ids, number of priority changes).

| Workflow | Owner | Steps | Limits of this version |
|---|---|---|---|
| Change delivery | Team Manager, else Architect | plan → design/plan review → approval → developer → checks → Architect ‖ Security ‖ UX ‖ Quality ‖ other owners → acceptance → integrate → report | |
| Daily cycle (06:00 UTC) | Daily Orchestrator | Log Monitor ‖ Cost Monitor ‖ Deployment Check ‖ Security audit ‖ Feedback Triage ‖ Team Manager → Playbook Reviewer → digest | The Team Manager step is skipped where the project has none or it is switched off (`PLAYBOOKS.md`) |
| Release | Quality Manager, else Architect | QA journeys → Architect ‖ Security ‖ Quality Manager review → ask to merge → ask to deploy → Deployment Check → report or roll back | No preview or journey suite (slot); the Quality Manager checks the owned journeys from code and tests only. A person merges; the operator deploys and rolls back |
| Incident | Team Manager, else Architect | triage → Security → urgent fix task → wait for delivery → policy proposal → write-up | Policy proposal is a slot |
| Feedback to work | Architect | Triage → Architect consult → dispatch → report | Areas and priority come from triage's tasks |
| New feature (manual) | Architect | design → clarify if unsure → queue → wait for delivery → journeys → report | Queues **one** task from the design; it does not split it into dependent tasks. Release is started separately. Journeys are a slot |
| Process improvement | Playbook Reviewer | rank → grade → apply per policy → report | No separate verify/close/reopen step |
| Owners' review (04:00 UTC and manual) | Team Manager, else Architect (chair) | each owner reviews ‖ → discussion → prioritise → report | **Ships switched off**: a person switches it on after the paid smoke check passes (`bash scripts/smoke-in-container.sh`, below) |

### Change delivery

One run per dispatched batch; a session a person started gets a run when its work is first evaluated. `launchBatch` and `evaluateFinishedSession` keep their signatures and drive the run. Gates and decisions are the ones described in `docs/AUTONOMY.md`. Two things differ from before: owner reviews run **in parallel**, and one `request_changes` carries all their reasons.

If the project's copy is switched off or lacks a required step, the built-in definition runs, so work is never accepted with fewer checks by accident. Sessions that were in flight at the upgrade are attached at their current step (data schema v12).

**UX review.** The "UX review" step runs only when the change touches the UX Designer's paths. The last owner step ("Other owners' review", every other owner) leaves the UX Designer out only when the run has a UX review that comes after the checks and is a direct input (`needs`) of acceptance; otherwise (an older run, a removed or rewired step) it sends the change to the UX Designer itself. A UX review that failed, was blocked or was cancelled is not an approval. Saved change-delivery workflows got the step at data schema v17, as a new version that keeps their edits; one without a checks or acceptance step, with the id `ux_review` taken or with 30 steps was left alone (logged).

**Quality review.** The "Quality review" step is the Quality Manager's and runs for every non-empty change. "Other owners' review" (id `quality_review`, kept) leaves the Quality Manager out only when the run has a Quality review that comes after the checks and is a direct input of every acceptance step; in an older run or a hand-edited workflow it sends the change to the Quality Manager itself. A Quality review that failed, was blocked or was cancelled is not an approval.

**Release review by the Quality Manager.** The step "Quality Manager release review" runs beside the Architect's and Security's and keeps the QA journeys slot. It is given `docs/quality/user-journeys.md` as committed on `rf/integration` and checks it from code and tests. Without that file, or without a checkout to read, it escalates; an approval given when the journeys did not fit the prompt escalates too. Anything but a pass keeps the run from the merge. Without a Quality Manager in the project the step is skipped and shown as such.

**Saved workflows** got both at data schema v22, as a new version that keeps people's edits. Only what still looks as shipped is changed: the steps are added, and the old name "Quality Manager review" is changed where nobody renamed it. Where an edit leaves no place for a step (no checks, acceptance or release gate, the id taken, or no room), the definition gets no new step and an item in the inbox says so.

### Owners' review

Every installed owner reviews the application as a whole (its documents, what merged since the last review, the open queue, the last outcome, the owners' chat and one of seven slices of the tracked file list), answers the others once (a second time only where an objection is open) and the chair ranks the result. Call caps: each review and each reply has the owner's own playbook limit (as installed: $5 for the Architect, $1.50 for the others), the chair has $1; run budget $12, which a person can change on the Workflows page. Raising an owner's limit raises it here too. The review does not begin, and says so in the chat, when it may not fit the project's daily or monthly budget (reviews, first replies and the chair at their limits, at most the run budget). Within a round a call that does not fit yet waits until another has finished; a round whose dearest call does not fit is not begun, and the chair's $1 is always kept free. It starts by itself at most once a UTC day; a failed review is not repeated until the next day. Each result is saved as it arrives, and a call under way at a restart is not paid for again. A failed, refused, over-budget or interrupted call means "did not take part", never agreement; so does a reply with more than 200 responses or with an objection to an item that does not exist.

**Switching it on.** It is installed switched off and cannot start while off, by cron or by hand. A person runs the paid smoke check, on the server as `bash scripts/smoke-in-container.sh` (`PLAYBOOKS.md` says how; agents never run it), switches it on only after it passes, and reads the first run's output. It never runs twice at once.

**What it changes**, enforced in `lib/workflows/owners-review/apply.ts` (decision `decisions/0025-owners-joint-review.md`):

- Only with at least two owners having taken part, and not after the run is cancelled.
- At most 8 new tasks and 15 priority changes per run, and 5 new tasks a day together with the owners' daily passes (`RF_OWNER_TASKS_PER_DAY`; a run started by hand is not limited by the day). The day's number never keeps a high or critical finding from its task, and serious findings are filed first; what either limit leaves out is listed for the next review (`architecture/flows.md`, "Owners' daily tasks"). A high or critical finding that the chair, its author or an objecting area owner drops gets no task, but the result, the chat and the daily digest say who dropped it and why. New tasks are owner-approved, so they **start without asking** unless one of the exceptions below or an existing gate applies.
- A new task always asks before starting when a hard stop matches its title, proposed change or detail, when that text holds a word about credentials, deleting, access, the sandbox, logs, the policy and the like (`ASK_WORDS`; words only, `security/threat-model.md` gap 43; a re-ranked task with such a word asks too), when a person's chat message reached the run, when **any** installed owner did not take part or the area is unknown, or when a person settled a dispute about it. A priority raise on a task that is not owner-approved makes it ask too, and so does any priority change in a run a person's message reached or whose stated reason matches a hard stop.
- Priorities change only on queued tasks with no session, raised by an automatic playbook or owner run. Tasks a person filed, asked for, kept or allowed over budget, tasks a person answered a question about, tasks raised in a workflow a person, their feedback or their answer started, tasks from feedback triage or a playbook that reads feedback, sessions, `operator-*` or unknown sources, and tasks whose plan is being written get a comment in the chat only.
- Duplicates are suggested in the chat; nothing is closed, merged or reworded.
- On an objection the highest-ranked owner of the area who is a party wins (Security, then UX Designer, then Architect); the area comes from the evidence, every path named in the item and the task's labels. An objection also holds for other items that propose the same change, the same new title, or were said to merge. A disagreement involving a hard stop becomes one decision for project members, and those items wait for the answer; the run does not.

Step details and the thread carry counts only. The text is in the owners' chat (`OWNERS.md`). Tasks it creates are visible as all pipeline tasks are.

### Daily cycle

The digest and the Playbook Reviewer start only after every input finished, failed or was skipped, read **this cycle's** runs, and name what is missing. While the cycle is active (the Daily Orchestrator is enabled) it replaces the once-a-day crons of its members. Monitors that run more often keep their own schedule.

## View

The project's Workflows page draws each workflow as a graph with one token per active item: pulsing while worked on, waiting at a join, amber when waiting for a person, red when failed, sliding back on a hand-back (the reason is in the token's label and title). The dashboard shows the projects with active items. Finished runs can be replayed from their thread.

It is driven by a change counter streamed over SSE (`/api/projects/[projectId]/workflows/stream`, project access required and re-checked before every push; a stream ends after 5 minutes and the browser reconnects). Every state has a symbol and a text label besides its colour, there is a list alternative, `prefers-reduced-motion` removes motion, a hidden tab catches up without animating, and at most 300 tokens are drawn.

## Safety and authorization

- Server actions authorize inside. Asking to change settings (on/off, retry limits, budget): administrator or power user with project access. Editing the graph: administrator.
- Edits of **Change delivery** and **Release** (other workflows apply every valid edit at once):

| Edit | Takes effect |
|---|---|
| Removing a step | after a person's decision |
| Reordering steps (their `needs` or their listing order) | after a person's decision |
| Adding a step, or changing its `join`, `kind`, `role`, `uses`, `params`, `guard`, `slot` or loop target | after a person's decision |
| Switching the workflow off | after a person's decision |
| Changing triggers | after a person's decision |
| Changing retry limits | after a person's decision |
| Run budget within the project's spend limits (daily and monthly) | at once |
| Run budget above either spend limit | after a person's decision |
| Switching on, step names | at once |

- The decision is an administrator's. The person who asked cannot approve it unless there is no other active administrator, in which case it is their decision. It applies only to the version it was asked about.
- Budgets ($0.50 to $500) and retry limits (0 to 10) are range-checked on every change.
- Acceptance reads every owner review upstream of it, however the steps are wired.
- Thread evidence links must be paths inside the app (checked when stored and when shown). What steps say is redacted before it is stored, and again in the live view.
- A diff touching `lib/workflows/templates.ts` or `lib/workflows/loosening.ts` always asks a person.

## Data

Schema v19 adds the `owners_chat_message` record type and its list index. Schema v12 adds record types for definitions, versions, runs and thread messages, `workflowKey`/`workflowContext` on playbook runs and `priority` on improvement tasks. Deleting a project removes its workflow records.

## Not verified, not done

No step has been run against real Claude; tests use fakes. See `IMPLEMENTATION_PLAN.md` section 33.
