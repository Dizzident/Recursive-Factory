# 0049. A Release Manager owner does the operator's routine release work

- **Status:** proposed
- **Date:** 2026-12-25

Task it-890. Design only: nothing here is built. Would amend `0032-review-at-integration.md` (merge review re-run) and `0040-waiting-plans-give-way-on-yes.md` (give-way without a person's yes). No person has accepted any loosening below. Merging this record files its slices as tasks and accepts nothing.

## Context

A Claude session outside the app does the factory's release work. Its check-ins live only in that session: when it restarted on 2026-12-24 they stopped for 4 hours, one unanswered decision held 12 sessions, and nothing moved. That day about 146 decisions were raised: 65 finished-work or merge reviews, 31 plan hard stops, 22 false "Already fixed?" matches and 8 give-way questions (figures from the task's brief, not re-counted here).

Facts in the code that shape the design:

- The merge review already passes without a question when the merge has the recorded tree and start commit, every matching owner approved it and was shown their area, no protected file is in it and the work was never held (`lib/integration-review.ts:89-91`, `:112-135`). The request's first rule is therefore mostly in place.
- Unfinished work is already handed back to its agent at most `MAX_UNFINISHED_HANDBACKS` (3) times (`lib/autonomy/finished-work.ts:550`, `:724-741`).
- No owner verdict is stored for a close, give-way or duplicate-notice question.
- The app pushes `rf/integration` and leaves the default branch to a person (`finishRun`, `lib/integration.ts`; `architecture/overview.md`, rule 5).
- Combining held work (it-812) is not built, the acceptance carry is switched off (`0039-acceptance-carries-forward.md`), and no delegate is recorded (it-855, `0044-decision-rules-first-slice.md`).

## Decision

### Shape

- An owner template **Release Manager**, installed **off** in every project, also where a project is created with schedules on. Only an administrator switches it on. Schedule `*/20 * * * *`.
- Like the Team Manager it has no paths, supervises no step, reviews no change and clears no stop. Unlike it, it makes **no model call**: every decision is code over stored records and git objects. No task, agent or session text goes into a prompt.
- Its operations are a **closed list** (`lib/release-manager/operations.ts`): report a deploy window, acknowledge a duplicate notice, keep a task, release a waiting plan, retry a hand-back, fast-forward the default branch, re-run a merge review. No operation handles a credential value, a payment, access or roles, a force push, a deletion, or writes the delegation, the must-ask list (the hard stops and the policy), an audit log or the change log. Those stay with a person. Writing its own audit entries is not editing the log.
- It does nothing for a project when dispatch is paused, when any input cannot be read or when a check throws. An operation that starts a model run or an agent also needs the budget guard not to ask, no usage limit, no agent-host backoff and a free session slot.
- Each loosening that the **Gates** table marks "not accepted" has its own **switch, a constant fixed off in code**, in a protected file (the table names both; one file may hold several constants). No constant turns on or implies another, so accepting one row accepts no other. Turning one on is a separate change that a person reviews. A playbook setting, policy preset or environment variable cannot turn one on.

### Its own actor

It borrows no user account. A decision it answers stores `answeredBy: "release_manager"` and **no `answeredByUserId`**, which becomes optional. It never goes through `answerDecision`, which takes a user; it has its own function with an **allow-list of action type and option pairs**:

| Action type | Only option | Only when |
|---|---|---|
| `close_task` | `keep` | the "Already fixed?" test of section 4 holds |
| `release_plan` | `release` | the give-way test holds |
| `accept_work` | `keep_going` | the question carries the hand-back failure code (the retry of section 4) |

Every other pair is refused, among them `close` (rejects a task), `stop` (stops a session), `accept`, the `keep` of `release_plan` and any unknown option; so is every other action type. The function takes no text: the note sent with `keep_going` is the app's fixed unfinished-work message.

Every reader of `answeredByUserId` on 2026-12-25 treats an answer without it as not a person's:

| Reader | What a Release Manager answer does there |
|---|---|
| `lib/autonomy/acceptance-carry.ts:70` | no acceptance; a later one of these hides an earlier person's acceptance, which only asks more |
| `lib/playbooks/builder-instructions.ts:258` | activates no instruction version |
| `lib/playbooks/plan-decisions.ts:15` | no plan approval |
| `lib/playbooks/owner-review.ts:1335` | the task does not count as touched by a person |
| `lib/workflows/owners-review/apply.ts:179` | the task does not count as answered by a person |
| `lib/playbooks/supervision-metrics.ts:28` | not counted as a person decision |
| `lib/mock-db.ts:5991` | copies it to `acknowledgedByUserId`, which stays unset (`lib/maintenance/disk-alert.ts:56` reads that as a person's) |
| `lib/autonomy/decisions.ts:185`, `lib/types.ts:1133` | the writer and the type |

The task that builds this searches again, since readers can be added.

Every answer writes an audit entry with actor `release_manager`, is labelled "Release Manager" wherever it is shown, is listed in one attention item per project and day, and is listed in the daily digest by code.

### 1. Held merges

The base design is **one re-run of the merge review**, when the only cause of a hold was that an owner run was unavailable. A re-run has one effect of its own, combining the work when the review and the checks pass. Any other outcome (requested changes, another hold, a conflict, a failing check) leaves it held with its question open and sends nothing to the agent. The hold records its cause as a code. The re-run needs all of: the session still completed and `awaiting_review`; its question still open; no `reacceptanceRequired`; `rf/integration` still at the same start commit; the new trial merge has the same tree; and no earlier re-run for this session, tree and start commit. Protected files, hard stops, escalations, requested changes, marked reversals, unread content, mixed causes, "Keep it out" and "Send it back" stay with a person. The owners are asked anew about the exact merge; an earlier approval counts for nothing, as now for work held before. The question stays open until the re-run passes, and is checked again just before `rf/integration` moves, so a person's answer wins.

**Separate loosening, not accepted: the same change after `rf/integration` moved.** The request asks to combine when the merged change set equals what was accepted at finished work. From another start commit that lets an earlier acceptance count for a merge nobody saw. If accepted later, "equals" means the same paths, modes and blob ids from the reviewed base to the reviewed commit as from the start commit to the merge, with one merge base and no app-resolved conflict, and it must still refuse: any earlier hold, an unreadable input, a protected file, a changed rule file or owner area since the review, and an owner of the merge who did not approve. `0048-finished-review-reuse-shadow-mode.md` (it-892) has these comparisons as a log-only check that skips nothing (`logReuseShadow`, `lib/integration-review.ts`; limits in threat-model gap 86); a later task reuses it and builds no second one.

### 2. Default-branch fast-forward

All of these, or nothing is pushed:

1. `DEFAULT_BRANCH_PUSH` and `PUSH_TOKEN_USE` are on, the playbook is on and the project's `mergeToDefaultBranch` rule is `auto`. Under `ask` today's "ready to merge" item stands. The full-autonomy preset already says `auto` (`lib/autonomy/policy.ts:95`), chosen while it was only recorded, so the rule alone never suffices.
2. The commit is the one of the last merge that passed, and `notWhereChecked` (`lib/integration.ts`) finds nothing.
3. **Merge chain.** The app records each passed merge (start commit, merge commit) in its database. Every first-parent step from the pushed commit down to the default branch must be a recorded one. Without this, a commit moved onto `rf/integration` before a later merge would reach the default branch unreviewed (threat-model gap 24). Merges made before the record exists hold the push.
4. The project has an enabled Security owner and Architect.
5. GitHub's default tip is an ancestor of the commit. Never force, never rewrite.
6. The range holds no protected file (`diffHardStopPaths`), and removes or alters no existing line of `docs/security/change-log.md`. Added lines pass. A stricter reading, that any change to the log waits for a person, would hold almost every security change; the person may choose it.
7. No `.github` or CODEOWNERS change, no held-back file and no derived commit is involved. The existing refusals in `lib/git-network.ts` stay.
8. **CI:** a new read of GitHub for this exact SHA, not the one-per-branch state of `lib/ci-watch`. Each required workflow (a constant by file path, `.github/workflows/ci.yml`, never its name) has, as its newest attempt, a completed successful `push` run on `rf/integration` from this repository. No required workflow found, an unfinished or unreadable run or any failed run of that SHA holds.

The range, ancestry and staged commit are checked in the git user's mirror, which the project's user cannot write. The push is git without force, as `rf-git`, naming the commit and updating the parent repository's default branch and no other ref, with the stored token of the project's autopilot user. An intent record (commit, expected default tip, time) is written **before** the push. On restart: GitHub at the commit means done; at the old tip means every gate runs again; anything else holds and raises an item. Any git or API error holds.

This is a second path that pushes a default branch, beside the parent bookkeeping push (`pushParentDefaultBranchToGitHub`), and a new use of the stored token. **Limit:** agent-written code and tests decide what CI passes; CI is no review.

### 3. Deploy window

Report only. A window is open when the factory's integration branch is `ready` and no plan, check or integrate step runs in **any** project, by the busy rules of `scripts/host-updater-state.mjs`. It raises one item. Deploying stays with the operator script. Work held only in memory cannot be seen, as that script says, so a window is a hint.

### 4. Routine questions

Each test is code. New owner model calls were rejected: they cost money and add a text channel.

- **"Already fixed?"**: answers only **Keep**, when both tasks name at least one file and none in common. A task with no named file goes to a person. It records `keptByReleaseManagerAt`, which triage honours, and not `triageKept`, which other code reads as a person's touch (`lib/playbooks/owner-review.ts:1332`).
- **Give-way**: answers **Close Plan and Requeue** only when the plan lists its files; for every blocked batch each overlapping area comes from a file that both the plan lists and a task names (never a keyword guess, `unknown`, `serial:` or shared-document area); nothing else holds the blocked work; no person approved the plan; and its work has not given way before. Otherwise a person answers. The closed plan must be written again, which costs a planning run.
- **Unfinished work**: the app already hands it back. The Release Manager adds only a retry, within the same count of 3 and `maxFailures`, when a hand-back could not start the agent (recorded as a code on the question). The same uncommitted files, an agent asking for a person, a spend limit, a spent count, nothing saved and `sessionAcceptance: ask` still ask a person. It never answers "Accept the work" or "Stop". So "no commits" is not nudged: nothing saved may mean the task was already done.
- **Notices**: acknowledges all but the newest of items with identical title, detail, advice, link, severity, project and members-only flag that title folding left open. Only findings of playbooks other than Security, below `critical`, not app notices. The app's own alerts, among them cleared hard stops and items to check, are never touched. The one change allowed is `open` to `acknowledged` on an item that is not a decision; it never dismisses, deletes or edits one.

Where the matching policy gate asks (task dispatch for Keep, plan approval for give-way, session acceptance for a retry), it answers nothing.

### Person-only acceptances

They go to a person. it-855 recorded no delegate. When one is built, it needs its own decision before the Release Manager may treat anything as delegated.

### Stored data

New: `answeredBy` on an answer, `keptByReleaseManagerAt` on a task, `acknowledgedBy` on an item, a hold cause and hand-back failure code, metadata for its state, re-run counts, the merge chain and the push intent. Project deletion removes each metadata key. **A data schema version bump is needed in slice 1** (verify the number on the base branch): older code does not know the template and would run it as an ordinary playbook with a model call, and the bump makes older code refuse to start (`scripts/run-data-upgrades.mjs:41`). The later optional fields need no further bump: older readers see no person's answer.

## Gates

| Item | Effect | Acceptance | Switch (constant in `lib/release-manager/`, fixed off) |
|---|---|---|---|
| Re-run of the merge review | loosening (a second chance at approval; a held change can be combined unasked) | not accepted | `MERGE_RERUN` in `switch-merge-rerun.ts` |
| Same change after `rf/integration` moved | loosening; not in any slice | not accepted | none: not built |
| Default-branch push | loosening | not accepted | `DEFAULT_BRANCH_PUSH` in `switch-push.ts` |
| New use of the GitHub token (push) | loosening | not accepted | `PUSH_TOKEN_USE` in `switch-push.ts` |
| CI as a condition of the push | tightening on the push | | none |
| CI read with the stored token | loosening | not accepted | `CI_READ` in `switch-ci.ts` |
| "Already fixed?" Keep | loosening (work starts without that question) | not accepted | `ANSWER_KEEP` in `switch-questions.ts` |
| Give-way answer | loosening | not accepted | `ANSWER_GIVE_WAY` in `switch-questions.ts` |
| Hand-back retry | loosening | not accepted | `RETRY_HANDBACK` in `switch-questions.ts` |
| Duplicate notice acknowledgement | loosening | not accepted | `NOTICE_ACK` in `switch-notices.ts` |
| Deploy window report | neither: decides and deploys nothing | | none |
| Protection of `lib/release-manager/` and `lib/git-network.ts` | tightening | | none |

Each "not accepted" row is its own choice for the person. A push needs `DEFAULT_BRANCH_PUSH`, `PUSH_TOKEN_USE` and, for its CI condition, `CI_READ`: with any of them off nothing is pushed.

### Ways round each loosening, and the test that closes it

| Way round | Applies to | Test |
|---|---|---|
| The Release Manager's answer read as a person's | all answers | each reader in the table above, with such an answer, gives the "no person" result |
| Self-approval, or an answer that rejects or stops: a plan approval, an acceptance, an integration question, `close`, `stop` | all answers | the answer function takes only the three pairs under **Its own actor**; `close`, `stop`, `accept`, `release_plan`'s `keep`, an unknown option and every other action type are refused |
| Stale approval or answer for an earlier tree, commit or turn | re-run, retry, push | a changed tree, start commit, turn or closed question is refused |
| Moved commit | push, re-run | branch moved after the check; a commit outside the merge chain; a diverged default branch |
| Edited playbook, policy or workflow settings | all | with any setting and its switch off a duty does nothing; only an administrator enables |
| Added or rewired workflow steps | push, re-run | a custom delivery definition changes neither the chain nor the merge review |
| Accepting one loosening turns on another | all | with any one constant on, in a throwaway copy, the duties behind the others do nothing |
| Change to the switch or new code | all | `GATE_CODE_FILES` holds the file and both checks catch it |
| Repeated use | re-run, retry, Keep, release | the second attempt is refused |
| Agent changes the checkout between check and use | push | checks and push read the mirror; a checkout changed after staging changes nothing sent |
| Unreadable input or a throwing check | all | nothing is done |

## Alternatives rejected

- **A model that decides** (as operator sessions do): steerable by agent text, costs money, and cannot be tested.
- **A user account for the Release Manager**: every reader above would take its answers as a person's.
- **Answering through decision rules** (0044): they cannot accept, key on reason codes nothing writes, and have no accepted answering path.
- **Keeping the outside session with a watchdog**: the duties would stay outside the app's audit and permission checks.
- **GitHub auto-merge or a workflow that pushes**: needs write access for code that runs agent-written branches.
- **Trusting `lib/ci-watch` state**: one result per branch, not per commit.
- **Deploying from the app**: needs Docker access, which the app must not have.

## Consequences

With every switch off, the Release Manager reports, and only reports. With them on it clears far fewer held merges than the request suggests, because the request's main case already passes and protected work stays with a person; in this repository much release work touches protected files. All seven slices ask a person at their own plan review, because each plan lists a protected file (`planStops` adds a `policy_change` stop, `lib/autonomy/dispatcher.ts:695`, which owners cannot clear, `:1087`). This holds only when the plan lists the exact file (threat-model gap 87). The change that turns the push constants on must also update the texts that say the app does not merge (`lib/integration.ts` `finishRun`, `lib/autonomy/continuations.ts` `record_only`, `lib/autonomy/finished-work.ts` `recordMergeDeployDecisions`, the descriptions in `lib/autonomy/policy.ts`).

## Slices

### Slice 1: Protected folder, opt-in template and a report-only run

**Changes.** `changesGateCode` and `diffHardStopPaths` catch every path under `lib/release-manager/` (also the folder itself and `./` forms), before anything is put there. Add `lib/release-manager/operations.ts` (the closed list, empty of effects) to `GATE_CODE_FILES`. Install the template off everywhere, also with `enableSchedules`; only an administrator may enable it. The runner sends it to `run.ts`, with no model call, which writes a report only. Schema version bump with a safe, repeatable step. Asks a person at plan review: it changes both gate-code checks. Tightening; adds no loosening.

**Files.** `lib/release-manager/operations.ts`, `lib/release-manager/run.ts`, `lib/playbooks/owner-templates.ts`, `lib/playbooks/runner.ts`, `lib/mock-db.ts`, `scripts/run-data-upgrades.mjs`, `app/(workspace)/playbooks/actions.ts`, `lib/autonomy/policy.ts`, `lib/playbooks/owner-review.ts`, `docs/security/policy.md` (gate-code list), `docs/security/change-log.md`, `docs/PLAYBOOKS.md`, `docs/architecture/data-model.md`, `docs/architecture/flows.md`, `tests/release-manager.test.ts`.

**Tests.** An unlisted file and the bare folder are caught by each check, seen to fail with each check removed in a scratch copy; a look-alike such as `lib/release-manager-x.ts` is not. `GATE_CODE_FILES` holds `operations.ts`. Installed off with and without schedules. A power user's enable is refused at that step. A run makes no model call and changes nothing.

### Slice 2: Deploy-window report

**Changes.** The run raises one item when a window is open (rules in the record); unreadable or unknown means closed. It deploys nothing. Asks a person: it adds protected files. No loosening.

**Files.** `lib/release-manager/deploy-window.ts`, `lib/release-manager/run.ts`, `docs/architecture/flows.md`, `docs/architecture/overview.md` (component map), `docs/security/change-log.md`, `tests/release-manager-window.test.ts`.

**Tests.** One per busy reason of `scripts/host-updater-state.mjs`, compared with that script on the same records; work in another project closes the window; a throwing read closes it; one item, not one per pass.

### Slice 3: Answer path, label, digest and duplicate notices

**Changes.** `switch-notices.ts` (`NOTICE_ACK`), fixed off, added to `GATE_CODE_FILES`. `answeredByUserId` becomes optional beside `answeredBy`; a Release Manager answer function that takes no text and allows only the pairs `close_task`/`keep`, `release_plan`/`release` and `accept_work`/`keep_going` (the last only on a question with the hand-back failure code, whose type this slice adds and slice 4 writes), and refuses every other pair; nothing calls it until slice 4; audit actor, label, daily item and code-written digest lines; duplicate-notice acknowledgement. Asks a person: it changes `lib/autonomy/decisions.ts`. Loosening (notices), not accepted, switch off; the change-log line says so.

**Files.** `lib/release-manager/switch-notices.ts`, `lib/release-manager/notices.ts`, `lib/release-manager/digest.ts`, `lib/release-manager/run.ts`, `lib/autonomy/decisions.ts`, `lib/types.ts`, `lib/mock-db.ts`, `lib/playbooks/output.ts`, `lib/autonomy/policy.ts`, `docs/architecture/data-model.md`, `docs/architecture/flows.md`, `docs/security/policy.md`, `docs/security/change-log.md`, `tests/release-manager-answers.test.ts`.

**Tests.** The switch is off and a run acknowledges nothing. `GATE_CODE_FILES` holds the switch and both checks catch it; fails with the entry removed in a scratch copy. Each reader of `answeredByUserId` with a Release Manager answer. One refusal test per other option, each with an allowed action type so that only the option check refuses it, seen to fail with that check removed in a scratch copy: `close` (`close_task`), `stop` and `accept` (`accept_work`), `keep` (`release_plan`), and an unknown option that the test's question itself offers, for each of the three types. Every other action type refused; `keep_going` without the failure code refused. A notice run never dismisses and never touches a decision. Each excluded notice kind stays open, each at its own condition. Digest and daily item list the answers.

### Slice 4: "Already fixed?", give-way and hand-back retry

**Changes.** `switch-questions.ts`, holding three separate constants `ANSWER_KEEP`, `ANSWER_GIVE_WAY` and `RETRY_HANDBACK`, each fixed off and each read only by its own duty, added to `GATE_CODE_FILES`. The three code tests of the record; a hand-back failure code on the finished-work question; `keptByReleaseManagerAt` honoured by triage; release under the project lock through `releaseWaitingPlan`, which checks again. Asks a person: it changes `lib/autonomy/dispatcher.ts` and `lib/autonomy/finished-work.ts`. Three loosenings, none accepted, each with its own constant off.

**Files.** `lib/release-manager/switch-questions.ts`, `lib/release-manager/routine.ts`, `lib/release-manager/run.ts`, `lib/autonomy/dispatcher.ts`, `lib/autonomy/finished-work.ts`, `lib/autonomy/queue-triage.ts`, `lib/types.ts`, `lib/mock-db.ts`, `lib/autonomy/policy.ts`, `docs/architecture/flows.md`, `docs/architecture/data-model.md`, `docs/security/policy.md`, `docs/security/change-log.md`, `tests/release-manager-questions.test.ts`.

**Tests.** All three off: nothing answered. For each constant, in a throwaway copy with only that one on and all three kinds of question eligible, only its own duty answers and the other two answer nothing. Gate-code test as in slice 3. One refusal test per condition of each test, reaching that condition. Second use refused. Retry respects pause, budget, usage limit, backoff and slots, and the shared count. A task kept this way is not treated as touched by a person.

### Slice 5: CI result for an exact commit

**Changes.** `switch-ci.ts`, holding `CI_READ`, fixed off, and the required workflow paths, added to `GATE_CODE_FILES`. A read of workflow runs by head SHA that returns each run's workflow `path` (confirm the field and the `head_sha` parameter against GitHub's documentation first; a real call is a person's step). Returns green or a reason to hold; nothing calls it to act. Asks a person: it adds protected files. Loosening (token read), not accepted, switch off.

**Files.** `lib/release-manager/switch-ci.ts`, `lib/release-manager/ci.ts`, `lib/github.ts`, `lib/autonomy/policy.ts`, `docs/architecture/flows.md`, `docs/security/policy.md`, `docs/security/change-log.md`, `tests/release-manager-ci.test.ts`.

**Tests.** Switch off: no request is made. Gate-code test as in slice 3. Hold on: none found, unfinished, failed, older attempt green but newest not, other SHA, branch, event or repository, a workflow with the right name and wrong path, a partial list, an API error. No token in logs.

### Slice 6: Default-branch fast-forward

**Changes.** `switch-push.ts`, holding `DEFAULT_BRANCH_PUSH` and `PUSH_TOKEN_USE`, each fixed off. Add it and `lib/git-network.ts` to `GATE_CODE_FILES` (the second is a tightening). Record the merge chain; all gates of the record's section 2; intent record and restart recovery; a push function that refuses a moved commit, force and protected files. Asks a person: it changes the push path and the token's use. Two loosenings, neither accepted, both constants off.

**Files.** `lib/release-manager/switch-push.ts`, `lib/release-manager/push.ts`, `lib/release-manager/run.ts`, `lib/git-network.ts`, `lib/git-runtime.ts`, `lib/integration.ts`, `lib/mock-db.ts`, `lib/autonomy/policy.ts`, `docs/architecture/overview.md` (rules 4 and 5), `docs/architecture/data-model.md`, `docs/architecture/flows.md`, `docs/security/policy.md`, `docs/security/change-log.md`, `docs/security/threat-model.md`, `tests/release-manager-push.test.ts`.

**Tests.** Real git, also as root. Both off: nothing pushed. In a throwaway copy with any one or two of `DEFAULT_BRANCH_PUSH`, `PUSH_TOKEN_USE` and `CI_READ` on, nothing is pushed, and no token is read for a push unless `PUSH_TOKEN_USE` is on. No ref but the default branch changes. Gate-code tests for both files. One test per gate that passes all earlier ones and fails with it removed. Never forced. Interrupted before and after the push: each recovery case. Project deletion removes chain and intent.

### Slice 7: One re-run of the merge review

**Changes.** `switch-merge-rerun.ts` (`MERGE_RERUN`), fixed off, added to `GATE_CODE_FILES`. The hold records its cause; the integration worker re-runs as section 1 says, counting the attempt **before** asking the owners, so an interrupted run is not repeated. Asks a person: it changes `lib/integration-review.ts` and `lib/integration.ts`. Loosening, not accepted, switch off.

**Files.** `lib/release-manager/switch-merge-rerun.ts`, `lib/release-manager/merge-rerun.ts`, `lib/release-manager/run.ts`, `lib/integration-review.ts`, `lib/integration.ts`, `lib/types.ts`, `lib/autonomy/policy.ts`, `docs/architecture/data-model.md`, `docs/architecture/flows.md`, `docs/security/policy.md`, `docs/security/change-log.md`, `docs/security/threat-model.md`, `tests/release-manager-rerun.test.ts`.

**Tests.** Switch off: nothing re-run. Gate-code test as in slice 3. A refusal per cause and condition, reaching it; one unavailable owner beside an escalation is not eligible; a second re-run refused; requested changes, a new hold, a conflict and a failing check each leave it held with nothing sent to the agent; a person's answer during the re-run wins; a moved `rf/integration` refused; interrupted mid-run: held, not repeated.
