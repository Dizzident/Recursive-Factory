# Intervention policies and the autopilot

Not part of `SPEC.md`. The goal: someone who cannot develop software describes what they want, the app does everything it can resolve itself, and it only asks when it truly cannot proceed. Each project has an **intervention policy** that says what the app may decide, and an **autopilot** that enforces it in the existing flows (plans, sessions, improvement tasks, playbook proposals).

Code: `lib/autonomy/*` (policy engine, decisions, guards, finished-work detection, dispatcher, recovery, proposal routing), `lib/claude/background-runtime.ts` and `lib/claude/runtime-recorder.ts` (the agent without a browser). UI: project page → **Autonomy** tab, dashboard "Needs your decision", project page "Autopilot activity".

## The gates

Each gate resolves to `auto` or `ask` (`lib/autonomy/policy.ts`, pure and unit-tested).

| Gate | Values | Meaning |
|---|---|---|
| `plan_approval` | `auto` / `ask` / `ask_when_risky` | Risky = a new repository, a large change (default 15 files), or a plan touching auth, secrets/encryption, the git runtime, project users/sandbox or data migrations |
| `session_acceptance` | `auto` / `ask` | `auto` accepts finished work only when the branch has commits, the tree is clean and typecheck, tests and lint (if the project has a `lint` script) pass in the session's worktree; unfinished work (uncommitted changes, failing checks) goes back to the agent first, otherwise it asks |
| `task_dispatch` | per type (`application_update`, `scaffolding_update`, `playbook_update`): `auto`/`ask` + minimum priority | Queued improvement tasks become work. A `playbook_update` also needs the proposal rule |
| `playbook_proposal_apply` | `auto` above a grade (0-100) / `ask` | Never automatic for a budget increase or a schedule that runs more often |
| `merge_to_default_branch`, `deploy` | `ask` / `auto` | Stored and recorded in the audit list only; the app does not merge or deploy yet. With parallel sessions, accepted branches are combined in `rf/integration` and "ready" is surfaced; the merge into the default branch stays with a person |
| `spend` | daily and monthly USD | Anything that would exceed it asks (sum of the Claude cost ledger plus an estimate for the action) |
| `escalation` | N failures in a row | Stop retrying the same session / playbook / task and ask |
| notifications | `digest` or `immediate`, feedback check-ins | In-app only. Digest batches a project's decisions per day. Check-ins off stops the "How is this going?" prompt for the project; "Report a problem" stays |

A policy is a **preset plus per-rule overrides**. Overrides equal to the preset are dropped, so the label is the preset until a rule really differs; then it shows **Custom** (and "based on Balanced"). Out-of-range numbers are clamped and unknown values fall back to `ask`.

## Presets

Each is described to the user as "You will be asked about…" (`PRESET_DESCRIPTIONS`).

- **Guided**: asks at every gate (the old behaviour). Finished work still raises a decision rather than sitting unnoticed.
- **Balanced** (default for new projects and the v7 upgrade): plan approval only when risky; acceptance, dispatch (priority ≥ 40/50/60) and playbook proposals (grade ≥ 60) automatic when checks pass; merge/deploy ask; $20/day, $200/month; stop after 3 failures; digest. `p-recursive-factory` is Balanced with merge and deploy asking (Balanced already asks for both).
- **Autonomous**: everything automatic except hard stops, failed checks and spend/escalation limits; $50/day, $500/month; stop after 5 failures.

## Hard stops

Always ask, whatever the preset or override (`applyHardStops` runs after the gate rule; there is a test per gate):

credentials, secrets or tokens · payments or plan/billing changes · deleting repositories, projects or data · changing user access or roles · force pushes or rewriting history · changing the intervention policy or the host safety list · anything an agent explicitly says needs a human decision.

Detection is keyword-based and deliberately broad (a false positive costs one question). A mention is set aside only when its whole sentence is one of a few closed forms (`lib/autonomy/hard-stops.ts`, listed in full in `decisions/0023-closed-protective-forms.md`): "never force push", "do not log secrets", "no credentials and no payments". There is no free text: every other mention counts, also a clearly protective one such as "never store passwords" or "no auth changes". A credentials mention counts only when the text does something with it, or negates it close by. The limit of this rule: it reads words, not meaning, so a removed protection that names nothing the patterns know, or only names a credential, can pass. The same reading applies to the risky-plan areas; the categories themselves are unchanged. The "agent says it needs a human" phrases are read as written, also when quoted. It runs over the plan text of dispatched work and over the agent's final message (only the "agent says it needs a human" category, so an agent that merely mentions "secrets" in a summary does not stop acceptance). Changing the policy is itself a hard stop: administrators and power users of the project change it directly; anyone else's change becomes a decision for someone who may approve it (the requester cannot approve their own).

**Second check.** At the plan gates, mentions that were set aside, and credentials that a sentence with a negator or protective word only names, are also put to a cheap Claude one-shot, which can only add a stop (`lib/autonomy/policy-intent.ts`; rules in `security/policy.md` §1). It costs at most 0.05 USD per plan version that has such mentions; a failed or over-budget check asks you. It is on by default. `RF_HARD_STOP_JUDGE=0` turns it off; `docker-compose.yml` does not pass this variable through, so set it in the `app` service's environment.

## Decision requests

The only way the app interrupts the user. An attention item of kind `decision` holds the question, what happened and why the app cannot decide, explicit options (some take free text), the rule that required it, a link and an action describing what answering continues.

- **`close_task`** ("is this queued improvement already fixed?", raised by queue triage): Close rejects the task, Keep leaves it queued for good. Only admins, and power users who are members of the project, may answer. A status change on the task withdraws the question.
- **Tool permissions** (`lib/claude/permission-requests.ts`, `../decisions/0031-tool-permission-decisions.md`): a conversation in `manual` mode that waits with no browser attached raises a decision only its owner may answer. It offers Deny only; Allow is given in the conversation. It lapses after about 30 minutes without activity, when the conversation is stopped. A failed send raises it again.
- **Advice** (`lib/autonomy/recommendation.ts`): every question except a tool permission is stored with what approving does, why it is asked, what the owners said and the risk. An answer is suggested only for a plan or finished work where every owner who was asked approved the app found nothing but the person's policy holding it (a plan or diff the owners were not shown in full, finished work they judged at another commit, or an agent message asking for a person all withhold it); otherwise the text says why none is suggested. It is text only: nothing reads it to select or give an answer. The dashboard shows one sentence instead when there is no advice, when the plan was rewritten or the agent ran again since the question, or when the session cannot be read; a commit made without a new agent turn is not noticed.
- **Never twice**: each has a dedupe key (for example `accept:<session>:<turn end time>`); an open or answered decision with the key is returned instead of a new one.
- **Answering** (`answerDecision`): authorization is inside the function (project member or administrator; policy changes need policy rights; a tool permission only the conversation's owner). First answer wins (compare-and-set), a repeat returns it without repeating the side effect. Free text is redacted before it goes to an agent or a log.
- **Continuations** (`lib/autonomy/continuations.ts`): approve a plan → the agent starts in the background (or waits for a free session slot); accept work → session completed and the branch pushed as before; "keep going" / free-text answer → sent to the agent; apply proposal; start tasks; retry a resume; policy change.
- **Batching**: decisions carry a batch id (project and day for digests, unique for immediate) and the dashboard groups them by batch. They never go through the acknowledge/dismiss buttons of informational items.
- **Audit**: every automatic action and human decision is an `AutopilotAuditEntry` (who or which rule, when, outcome), listed on the project page.

## Autopilot

Runs in the app process. The scheduler job `autopilot_scan` (which also advances active workflow runs) runs every 5 minutes, one at a time (`globalThis.__rfAutopilotBusy`), and once ~30 s after boot (`RF_AUTOPILOT_BOOT_DELAY_MS`). Queued work is started by the dispatch controller (below), not by a fixed tick.

1. **Agent without a browser.** `runtime-recorder.ts` is attached to every Claude manager: it records the event log, permission requests, the conversation id, cost and the agent's turn state (`Session.agentTurn`) whether or not a browser is attached. The stream route only forwards frames and attaches to a live process instead of starting a second one. Since section 29 the process is owned by the **agent host** (`docs/AGENT_HOST.md`): the recorder is attached to a `HostSessionLink` that follows the host's event log from a stored cursor, so recording continues across web restarts. `background-runtime.ts` starts or reuses the process exactly as the stream route would (same project user, in the session's own worktree); the execution prompt is only sent to a conversation that never existed.
2. **Finished-work detection** (`finished-work.ts`). When a turn ends successfully (and on every scan), as the project user: current branch, commits ahead of the default branch, clean tree, then `npm run typecheck`, `npm test` and, if the project has the script, `npm run lint`. A finished-work check stopped at its time limit (not an integration check) counts as failed and is reported as timed out, with the elapsed time and host load; it is not run again, and that turn's work is never accepted automatically. Apply `session_acceptance`: complete the session (which pushes the branch for review) or raise a decision with the check results. Under `auto`, unfinished work (uncommitted changes, a failed type check, failed tests or failed lint, with something saved) is first sent back to the agent with the problems, redacted, at most three times per session (fewer if the policy's `maxFailures` is lower; the count never resets, so with the owners' rounds it stays below the workflow's limit); nothing is accepted that way, and the agent is told not to commit leftovers or possibly sensitive files to get a clean copy. A person is still asked when nothing was saved (the agent may have found the task already done), when the agent's message asks for a person anywhere in it or mentions leftovers a person must handle, when the same files are still uncommitted after a hand-back, when the agent cannot be restarted, or after the last round. If the agent's last message asks a question or reports a blocker, a decision with that question replaces acceptance. Each idle turn is evaluated at most once. Reusing a person's acceptance for a later commit is switched off, and stays off until it-812 (s-1450, combining held work) is on `rf/integration`, because a reused acceptance can be held at the combining step again and again (`decisions/0039-acceptance-carries-forward.md`). When on: When a person accepted an earlier commit of the session, the Security owner's escalation does not ask again, for work that touches no protected file, if the new commit is that work merged with `rf/integration` apart from tests and the session's own renumbering and Security finds nothing newly weakened (`security/policy.md` §1, **Carried acceptance**); otherwise the question says why and shows what changed since.
3. **Interrupted-session recovery** (`recovery.ts`). An app restart no longer interrupts anything (the agent host keeps the process), so recovery only applies to conversations the host does not own (a host crash, a lost state file); sessions the host runs or has paused for a host update are skipped (the update flow resumes those, never twice), and while the host is unreachable recovery waits out an exponential backoff without counting a failure. Executing sessions with no live process and no finished turn are resumed with a short message (check `git status`, the branch and `git log`, continue the approved plan; the execution prompt is never re-sent). Each attempt counts as a failure until the agent completes a turn; at the limit, or if it cannot resume, a decision is raised. Before resuming, the budget is checked (see "Budget questions"), counting the sessions already resumed for the project in the same pass. Over budget, no agent is started, nothing counts as a failed resume and the session stays executing while one question is open: Allow it (restarts once), Not now (nothing today; asked again on a later day) or Stop. The question is withdrawn when the resume fits the budget or the agent finishes a turn.
4. **Task dispatcher** (`dispatcher.ts`, run as described under "When the dispatcher looks"). For queued `application_update` / `scaffolding_update` tasks the policy allows (type, minimum priority): group tasks of one type whose predicted areas overlap in batches of at most 4 and 10 code areas (a larger plan of several tasks is split before approval), write a brief from descriptions, proposed changes and source reflections, check the spend guard (again just before the plan is written, also for approved dispatches), plan with the project's agent, apply `plan_approval`, start. Up to the project's parallel-session limit run at once, each in its own git worktree and on unrelated areas (see `docs/PARALLEL_SESSIONS.md`); an approved session waits (`autoStart`) for a free slot or until a session on the same area finishes. Tasks are `testing` while their session runs, `deployed` when it is accepted, and go back to the queue (counted for escalation) when it fails. Tasks the policy only asks about raise one question at a time.
   **Design first** (`design-first.ts`, `decisions/0043-design-first.md`). A task with `designFirst` or the label `design-first` is planned alone, and its session writes only a decision record ending in `## Slices`. Once that session's work is merged, the next dispatcher pass reads the records the merge added from the merge commit and queues one task per slice (at most 8, in build order, each naming the record). Every plan and every finished piece of work is still reviewed as usual.
5. **Playbook proposals** (`proposals.ts`): pending proposals go through `playbook_proposal_apply` (and the `playbook_update` dispatch rule): applied automatically as a new version, or a decision.

Agents still never get GitHub credentials, app secrets, the database or logs; pushes stay branch-only through `lib/git-runtime.ts`. The checks run as the project user with the stripped project environment.

## CI watch

The scheduler job `ci_watch` queues a priority-95 task when GitHub CI fails on `rf/integration` or the default branch (`docs/architecture/flows.md`, "CI watch"). It makes no Claude call. A run GitHub did not start (no steps in any failed job, and its "The job was not started" note on each) is still red and still queues its task; the project page adds "CI did not run" with the reason, and an older failure that did run is still reported (`docs/architecture/flows.md`). The task is not owner-approved and passes the same gates as any queued task, so where the policy allows it starts without a person. Switching the scheduler off stops the watch. CI in this repository runs on every push to `main` and `rf/**`; the watch reads push runs only, so it does not see a run started by hand (`workflow_dispatch`). The operator also runs `scripts/ci-local.sh` on the exact commit before each move of `main`.

## When the dispatcher looks

`lib/dispatch/controller.ts`; deterministic, no Claude calls.

**Events** (`lib/dispatch/events.ts`) run a pass for the project 15 seconds after the first one (later events in that window share it): a session is completed, failed or integrated; a task is queued or returns to the queue (reflection, Feedback Triage, playbooks, owners); a decision is answered; the policy, the project's parallel limit or the global cap changes; the daily budget window rolls over (00:00 UTC, which includes the monthly one); and boot. One pass per project at a time; what arrives during a pass causes one more. Passes, waiting-session starts and approved decisions of a project share one lock (`lib/dispatch/lock.ts`); a session whose start is in progress is not started again, and batches being planned count against the global cap.

**Fallback check.** After each pass (`lib/dispatch/cadence.ts`): 3 minutes when work was just started or is ready with room for it, or after an event; otherwise the previous interval doubled, up to 60 minutes (nothing queued, no free slot, area conflict, pending decision, budget, failures, holds, usage limit, host unreachable, failed start). A known end of a hold, limit or retry delay brings the check forward. Next check time, reason and interval are stored in metadata (`dispatch_status:<project>`) and restored after a restart. With the scheduler switched off in System settings, automatic passes stop.

**Check the queue now** (project page and Autopilot activity; administrators and the project's power users) runs a pass at once in the background. It retries failed session starts immediately but does not override holds or limits.

**Waiting instead of retrying.**
- A failed plan or a failed session holds its tasks for 5 minutes, doubling up to 60; the retry limit is unchanged.
- A failed start of an approved session is retried with the same delays.
- A Claude usage-limit error (`lib/dispatch/usage-limit.ts`) pauses planning and starts until the stated reset time, else 30 minutes, and does not count against any task.

**Rejected plans** (from a decision or the session page): the session is closed as failed with the reason, so it stops holding its areas; no reflection and no failure count. Its tasks return to the queue, held for 24 hours.

**Waiting plans.** A plan that has waited more than 2 hours to start while it holds back more urgent work raises "Let it give way?" (`release_plan`). Nothing is closed without a yes; on a yes the session reads "Closed" and its tasks are queued again behind the urgent work (`decisions/0040-waiting-plans-give-way-on-yes.md`).

**Budget questions.** The budget is checked before a dispatched plan is written, before a plan is revised for the owners and before an interrupted session is resumed. The check is an estimate (the cost ledger plus the average of recent sessions): it does not see paid calls made from a session shell (`security/threat-model.md`, gap 18). One question is open per batch or session, whatever its date.

"Allow it" on a batch records a one-time approval on the tasks and starts the batch at once (if no session comes of that attempt, the retry does not ask again). The session made from it gets an **allowance** for **one** over-budget step: one plan revision or one agent restart, whichever comes first. "Allow it" on a resume question covers that one restart (an unreachable agent host does not use it up). A successful turn ends the allowance, and each use is in the audit list. "Not now" keeps a batch queued and held until the daily or monthly window that is over its limit starts again (raising the budget does not end that hold early); a later day can ask again. A revision that is over budget and not covered is not written: the last plan goes to a person with the reason.

**Not covered by this check:** a person's own plan request on the session page, "Try again" on a repeated-failure resume question, the agent host's resume after its own update, the start of an already approved session that waited for a slot, and messages that send a running piece of work on (hand-backs, "keep going", answers to the agent).

## Owners

Owner playbooks (`docs/OWNERS.md`) take decisions off the user's plate inside their area. They plug into the gates, and on plans into some hard stops:

- **Plan approval**: when a plan is risky, the owners of its area review it first; under Balanced all approving replaces asking. Anything else (objection, escalation, unavailable owner) becomes a decision that carries what the owners said. Under "ask every plan" the user decides. Approving a plan decision takes an optional note of conditions, which the builder gets, redacted and quoted, in its first message.
- **Session acceptance**: after the checks pass, owners whose `ownedPaths`/`reviewPaths` match the diff review it sequentially, all must approve. `request_changes` resumes the session with the reasons (counted against the escalation limit), `escalate` raises a decision, and an unavailable review escalates.
- **Task dispatch**: a task with `ownerApproved` (documentation tasks from a consult, improvement tasks an owner raised) needs no further approval, whatever the preset, unless its text touches a hard stop.
- **Hard stops** reach the user, with the owners' summary and recommendation. One exception, on plans only: a credentials, deletion, access or policy stop is cleared when the Security owner finds the plan only mentions it (or, except for deletion, only makes it stricter) and every owner approves (`docs/security/policy.md` §1 has the rule and the checklist). A plan or diff that touches `docs/security/host-safety-list.md`, the policy engine or the workflow rules is never cleared.
- **Owners still object after the revisions**: the session is closed and its tasks are planned again after 30 minutes with the owners' notes in the brief (`replanAfterOwnerReview`), even when a hard stop, an escalation or a possible weakening would also ask; the notes include those concerns. A planned change to a security document is a possible weakening until the Security owner's review of that plan version gives `does_not_weaken` for it and approves; hard reasons and changes that cannot be compared always are (`security/policy.md` §1). After `MAX_OWNER_REPLANS` (2) such sends for a task, the user is asked. An owner that could not review, or a policy that asks for every plan, asks at once.
- **Weakening** a security policy is escalated even if the owner approved; tightening is the owner's call (`lib/playbooks/policy-diff.ts`).
- Every owner decision is an audit entry (`owner_review`) and a run in the owner's history.
- **Instructions** to planners and builders (`docs/OWNERS.md`): a first version, a removed or reworded rule, or an added line a check finds anything in makes accepting the work ask a person, whatever the preset.
- **Digest measures**: the orchestrator's Daily digest ends with sessions, plan revisions, finished-work send-backs and answered person decisions, per session: before and since the first accepted instruction, or the last 7 days against the 7 before while there is none. It is a plain comparison and shows no cause.

## Team Manager

Every 30 minutes the Team Manager (`PLAYBOOKS.md`) looks for stuck work and, within the caps of `lib/team-manager/operations.ts`, resumes, retries, re-queues or nudges it with nobody asking. A paused project, the usage limit and the budget stop those four. It never answers a decision or changes a gate, preset or hard stop.

## Workflows

Change delivery now runs as a workflow run (`docs/WORKFLOWS.md`): the gates above are its steps, and each batch or session has a thread with its whole history. Gates, hard stops, spend and escalation limits are unchanged. Removing or bypassing a review or check in delivery or release is a change of policy and always a person's decision.

## Data

Schema v11 adds optional task fields (`holdUntil`, `holdReason`, `spendApprovedAt`) and `baseCommit` on sessions, and closes dispatched sessions left `refining` by an earlier rejected plan. Schema v9 adds optional owner fields (no stored record changes; owner templates are installed at start-up); v7 (`lib/mock-db.ts` and `scripts/run-data-upgrades.mjs`, kept equal by a test): `intervention_policy` per project (every existing project gets Balanced), `autopilot_audit`, `autopilot_counter` (consecutive failures), decision fields on attention items, `agentTurn` / `dispatchedTaskIds` / `autoStart` on sessions, dispatch fields on improvement tasks.

## Known limits

See `IMPLEMENTATION_PLAN.md` section 27 for what is not done.
