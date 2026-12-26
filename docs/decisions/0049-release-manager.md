# 0049. A Release Manager does the operator's routine release work

- **Status:** proposed
- **Date:** 2026-12-25

Task it-890. Design only: nothing is built and no person has accepted any loosening below. **Since 2026-12-26, `0061-unattended-updates.md` replaces the default-branch fast-forward (slices 5 and 6) and the deploy window (slice 2): the project owner accepted that the app moves `main` and that the server updates itself.** Merging this record files its slices as tasks and accepts nothing. Would amend 0032 (merge review) and 0040 (give-way).

## Context

A Claude session outside the app, the operator, does the release work. On 2026-12-24 it stopped for 4 hours and one unanswered decision held 12 sessions (the task's figures).

Already in the code: an unchanged, fully approved merge passes unasked (`reviewMergedChange`), and unfinished work goes back to its agent up to 3 times (`MAX_UNFINISHED_HANDBACKS`). Combining held work (it-812) is not built and there is no delegate, so person-only acceptances go to a person.

## Decision

**Shape.** An owner template, installed off in every project; only an administrator switches it on. It runs `*/20 * * * *` and, like the Team Manager, has no paths, reviews nothing and clears no stop. It makes no model call: code decides from records and git objects. Its operations are a closed list, the duties below; none handles payments, access, force pushes or deletions, or a credential other than the token named under Gates, or writes the delegation, the must-ask list, the change log or others' audit entries. It does nothing when dispatch is paused, an input cannot be read or a check throws. What starts an agent or a model also needs budget, no usage limit, no host backoff and a free slot.

**Switches.** Each "not accepted" row under Gates has its own constant, fixed off in code in a protected file. None implies another, no setting turns one on, and a person reviews the change that does.

### Its answers

It has no account. The store records `answeredBy: "release_manager"`, `answeredByKind: "app"` and no `answeredByUserId` (which becomes optional). So code that asks for a user id or the kind `person` finds none: `latestAcceptance`, the instruction gate, `listPersonPlanApprovals`, `citableAcceptances`, `mayBeTouchedByPerson`, `answeredByPerson`, `countSupervision`. `takesBack` counts it like any answer, which only withdraws approvals. The builder searches again for readers.

`answerDecision` and `runDecisionContinuation` need a user and do not change. `answerAsReleaseManager` (`lib/release-manager/answer.ts`) does the whole answer:

1. Check the constant, the conditions, and that the question is open.
2. Accept only the pairs in the table. Refused: `close`, `stop`, `accept`, `release_plan`'s `keep`, unknown options, every other type. It takes no text.
3. Store the answer (`answerDecisionItem`; the first answer wins).
4. Run the pair's effect (`lib/release-manager/routine.ts`).
5. As `answerDecision` does: store the outcome, send `decision_answered` to the dispatcher and write the audit entry, with actor `release_manager`. If the effect throws, the outcome says so and a notice asks a person.

| Pair | Effect: kept from the person's path | Different |
|---|---|---|
| `close_task`/`keep` | the same still-waiting check; clears `suspectedFixedByTaskId` | never sets `triageKept`, which means a person kept it. The answered question stops this match being asked again (`askToClose`); a match with another fix asks. It may still merge into a duplicate. Adds one to its requeued count, so that a used-up start answer is asked again |
| `release_plan`/`release` | `releaseWaitingPlan` under the project lock, then the `session_changed` signal; if refused, the same "nothing was changed" outcome and no signal | the give-way test runs again inside the lock; actor `release_manager` |
| `accept_work`/`keep_going` | only while the session is `executing`; clears `reviewRecord`; starts the agent with a note | the note is a fixed text; a start adds one to the `unfinished` count and stores the uncommitted file list (`unfinished_dirty`), as the app's own hand-back does and a person's answer does not. If no agent starts, the question is asked again without the failure code, for a person |

Each answer and acknowledgement is labelled "Release Manager" and listed in a daily attention item and the digest.

### When it answers

Never where the matching policy rule asks.

- **Already fixed? Keep:** both tasks name files, and none in common.
- **Give-way, release:** the plan lists its files; every overlap with the blocked work is a file both name (not a keyword guess, `unknown`, `serial:` or shared document); nothing else holds that work; no person approved the plan; it never gave way before.
- **Retry a hand-back:** the question of the session's latest turn carries a code saying only that the agent could not be started. The limit of 3, `maxFailures` and spending still hold. The same files again, an agent asking for a person, or nothing saved ask a person.
- **Duplicate notice:** all but the newest of open findings alike in every shown field, project and visibility. Not decisions, app notices, critical items or Security's. Only `open` to `acknowledged`, through its own store function with `acknowledgedBy`: `resolveAttentionItem` needs a user id.

### Merge review re-run

Once per session, tree and start commit, when an unavailable owner run was the only cause of a hold (stored as a code). The integration worker tries the merge again and asks every owner anew. It needs the same start commit and tree, the question open and no `reacceptanceRequired`. If review and checks pass, it checks the question is still open, withdraws it and finishes as any merge does (state `merged`, hold marks cleared). Any other result changes nothing: no hand-back, no new question, no retry counted. Every other or mixed cause stays with a person.

*The same change after `rf/integration` moved* is a separate loosening in no slice: an old acceptance would count for a merge nobody saw (0048 logs the comparison).

### Default-branch fast-forward

All of these, with its three constants on (`CI_READ` included), or nothing is pushed:

1. The project's `mergeToDefaultBranch` rule is `auto`. Today that is only recorded, so it never suffices alone.
2. The commit is the last merge that passed, and `notWhereChecked` finds nothing.
3. Merge chain: the app records each passed merge (start, result). Every first-parent step down to the default branch must be recorded, or an unreviewed commit could go out (gap 24).
4. Security and Architect owners are on. GitHub's default tip is an ancestor.
5. No protected, `.github`, CODEOWNERS or held-back file is in the range, no derived commit, and no old change-log line is altered.
6. CI: for this exact commit, the newest attempt of each required workflow (a constant, by file path) is a successful `push` run on `rf/integration` in this repository. None found, unfinished, failed or unreadable holds.

Checks and push use the git user's mirror. The push is unforced, as `rf-git`, with the token of `autopilotActorUserId`, to that one ref. An intent record (commit, old tip) is written first. After a restart: GitHub at the commit means done, at the old tip check again, anything else holds and tells a person. A push changes no session; the next merge resets `rf/integration` as after a person's merge. Limit: agent-written tests decide what CI passes.

### Deploy window

Report only: one notice when `rf/integration` is ready and no project is busy by the rules of `scripts/host-updater-state.mjs`.

### Stored data

The fields above, plus metadata for re-runs, merge chain and push intent, removed with the project. Slice 1 bumps the data schema version, because older code would run the template with a model call.

## Gates

| Item | Effect | Constant |
|---|---|---|
| Merge review re-run | loosening, not accepted | `MERGE_RERUN` |
| Same change after a move | loosening, not accepted | none: not built |
| Default-branch push | loosening, not accepted | `DEFAULT_BRANCH_PUSH` |
| GitHub token for that push | loosening, not accepted | `PUSH_TOKEN_USE` |
| CI read with the token | loosening, not accepted | `CI_READ` |
| Keep, give-way, retry | three loosenings, none accepted | `ANSWER_KEEP`, `ANSWER_GIVE_WAY`, `RETRY_HANDBACK` |
| Duplicate notice | loosening, not accepted | `NOTICE_ACK` |
| CI condition; protecting the new folder and `lib/git-network.ts` | tightening | none |
| Deploy window | neither | none |

**Every slice that adds a constant** (3 to 7) also changes four shared files: `lib/autonomy/policy.ts`, `docs/architecture/flows.md`, `docs/security/policy.md` and `docs/security/change-log.md`. Beside its own list it tests: off, the duty does nothing; with only one constant on, only its duty acts (a permanent test with the gates passed in, as `TeamManagerDeps.gates` does, and once in a throwaway copy with the real constant); its switch file is in `GATE_CODE_FILES` and both gate-code checks catch it; and these ways round are closed: an answer read as a person's, an answer for an earlier turn, tree or commit, a second use, an edited playbook, policy or workflow, an unreadable input. Each refusal test reaches its own check and fails with it removed in a scratch copy.

## Alternatives rejected

- **A model that decides:** agent text could steer it.
- **An account, as the operator has (0053):** readers that check only for a user id would take it for a person.
- **Reusing `runDecisionContinuation`:** its Keep sets `triageKept`, and its `keep_going` does not count.
- **Decision rules (0044):** they only reject or ask.
- **GitHub auto-merge:** outside the app's checks.

## Consequences

With all constants off it only reports. Every slice asks a person at plan review, because its plan lists a protected file (`planStops`, `lib/autonomy/dispatcher.ts`); that needs the exact file in the plan (gap 94). Turning on the push must correct the texts that say the app does not merge.

## Slices

### Slice 1: Protected folder, opt-in template, report-only run

Both gate-code checks catch every path under `lib/release-manager/`, and the bare folder. The template is off, also with `enableSchedules`. The runner calls `run.ts`. Schema version bump. Tightening.

**Files:** in `lib/release-manager/`: `operations.ts`, `run.ts`; `lib/playbooks/owner-templates.ts`, `lib/playbooks/runner.ts`, `lib/playbooks/owner-review.ts`, `lib/autonomy/policy.ts`, `lib/mock-db.ts`, `scripts/run-data-upgrades.mjs`, `app/(workspace)/playbooks/actions.ts`, `docs/PLAYBOOKS.md`, `docs/architecture/data-model.md`, `docs/architecture/flows.md`, `docs/security/policy.md`, `docs/security/change-log.md`, `tests/release-manager.test.ts`.

**Tests:** each check catches an unlisted file and the bare folder, not a look-alike; installed off; a power user cannot enable it; a run calls no model and changes nothing.

### Slice 2: Deploy-window report

**Files:** in `lib/release-manager/`: `deploy-window.ts`, `run.ts`; `docs/architecture/flows.md`, `docs/architecture/overview.md`, `docs/security/change-log.md`, `tests/release-manager-window.test.ts`.

**Tests:** each busy reason, in any project, closes the window as in the host script; so does a failed read; one notice, not one per run.

### Slice 3: Answer path, label, digest, duplicate notices

`answerAsReleaseManager` with the three pairs and steps 1 to 5, but no effects yet: an allowed pair without an effect is refused before anything is stored. The type of the failure code. `NOTICE_ACK`. `lib/autonomy/decisions.ts` does not change.

**Files:** in `lib/release-manager/`: `switch-notices.ts`, `answer.ts`, `notices.ts`, `run.ts`; the shared files; `lib/autonomy/labels.ts`, `lib/playbooks/owner-review.ts` (type only), `lib/playbooks/output.ts`, `lib/types.ts`, `lib/mock-db.ts`, `docs/architecture/data-model.md`, `tests/release-manager-answers.test.ts`.

**Tests:** with an allowed type, so that only the option check refuses: `close`, `stop`, `accept`, `release_plan`'s `keep`, and an unknown option the question offers, for each type; every other type; `keep_going` without the code. With a fake effect: outcome, dispatcher event and audit entry are written, also when it throws. Each reader above. Each notice left out stays open.

### Slice 4: Keep, give-way and hand-back retry

The three effects and their conditions; finished work writes the failure code. `lib/autonomy/continuations.ts` only exports its still-waiting check. `releaseWaitingPlan` takes an extra condition, checked in the lock.

**Files:** in `lib/release-manager/`: `switch-questions.ts`, `routine.ts`, `answer.ts`, `run.ts`; the shared files; `lib/autonomy/continuations.ts`, `lib/autonomy/dispatcher.ts`, `lib/autonomy/finished-work.ts`, `docs/architecture/data-model.md`, `tests/release-manager-questions.test.ts`.

**Tests:** after a whole Keep, and the next triage and dispatch pass, `triageKept` is unset, the pair is not asked again and the task can start. Release sends the signal, a refused one does not. A retry clears `reviewRecord`, sends the fixed text, counts one and stores the file list; a failed start counts none and asks a person. With all three kinds of question open and one constant on, the other two stay open. One refusal per condition. A person's answers work as before.

### Slice 5: CI result for an exact commit

Reads workflow runs by commit, with each run's workflow path (confirm both in GitHub's documentation; a real call is a person's step). Nothing acts on it.

**Files:** in `lib/release-manager/`: `switch-ci.ts`, `ci.ts`; the shared files; `lib/github.ts`, `tests/release-manager-ci.test.ts`.

**Tests:** off, no request is made. Holds on each case of condition 6, a right name with a wrong path, and a partial list. No token in logs.

### Slice 6: Default-branch fast-forward

The six conditions, merge chain, intent record and push. `lib/git-network.ts` joins `GATE_CODE_FILES`.

**Files:** in `lib/release-manager/`: `switch-push.ts`, `push.ts`, `run.ts`; the shared files; `lib/git-network.ts`, `lib/git-runtime.ts`, `lib/integration.ts`, `lib/mock-db.ts`, `docs/architecture/overview.md`, `docs/architecture/data-model.md`, `docs/security/threat-model.md`, `tests/release-manager-push.test.ts`.

**Tests:** real git, also as root. One per condition. With any of its three constants off nothing is pushed, and no token is read without `PUSH_TOKEN_USE`. Never forced, no other ref moves, a checkout changed after the check has no effect. Interrupted before and after the push. Project deletion removes the records.

### Slice 7: One merge review re-run

The hold stores its cause; the attempt is counted before the owners are asked, so an interrupted run is not repeated.

**Files:** in `lib/release-manager/`: `switch-merge-rerun.ts`, `merge-rerun.ts`, `run.ts`; the shared files; `lib/integration-review.ts`, `lib/integration.ts`, `lib/types.ts`, `docs/architecture/data-model.md`, `docs/security/threat-model.md`, `tests/release-manager-rerun.test.ts`.

**Tests:** each other cause, alone and beside an unavailable owner, is not re-run. Requested changes, a new hold, a conflict and a failing check change and send nothing. A person's answer during the re-run wins. A moved `rf/integration`, a second re-run and an interruption leave it held.
