# Key flows

Owner: Architect. Background: `../AUTONOMY.md`, `../PARALLEL_SESSIONS.md`, `../AGENT_HOST.md`, `../PLAYBOOKS.md`, `../OWNERS.md`.

## Dispatch

`lib/dispatch/controller.ts`, `lib/autonomy/dispatcher.ts`. No Claude calls pick what is dispatched; at the plan gate a Claude one-shot can add a hard stop (below).

- **Events** (`lib/dispatch/events.ts`: session ended, integrated, tasks queued, decision answered, settings changed, spend window, boot) run a pass after a 15 s debounce.
- **Fallback timer** (`lib/dispatch/cadence.ts`): 3 minutes when there is work or after an event, else doubled up to 60; a known end of a hold or limit brings it forward.
- **One pass per project**; passes, waiting-session starts and approved decisions share `lib/dispatch/lock.ts`.
- **Queue triage** (`lib/autonomy/queue-triage.ts`) runs at the start of each project pass; an error is logged and dispatch goes on. A queued task that repeats an older one still going to be worked on (same project, type, approval, security labels and priority; never documentation or playbook tasks) is rejected with `mergedIntoTaskId`; workflow runs follow that link. Already-fixed flags are set before merging. A queued task that a deployed one probably fixed after its source looked at the code is held (`suspectedFixedByTaskId`) until a person answers `close_task`. Matching is by words and named files, so reworded duplicates can slip through. Requeue or Keep sets `triageKept`.
- **Reflection** (`lib/claude/session-reflection.ts`): at most once per session, when it first ends; a later hand-back or resume is not reflected on. It runs on `RF_REFLECTION_MODEL` (default `sonnet`) capped at `RF_REFLECTION_MAX_BUDGET_USD` (default 0.50); a completed session with recorded session spend under 0.25 USD is `skipped`. A failed or interrupted run is only retried by a person.
- **Possibly already done** (`lib/autonomy/prior-work.ts`): at a batch's first plan each task is compared with the project's deployed tasks and, at the commit the plan reads, the ticked `IMPLEMENTATION_PLAN.md` entries and the last 200 commit subjects (high word overlap, or a shared file or function name with moderate overlap). A match only informs: the planner gets the references, the execution prompt also the redacted excerpts, and an audit entry names both. It is stored on the session (`priorWork`), not in the brief or plan, so no gate reads it. It never closes, skips or changes the status of a task: the session still runs and verifies first, and a task the agent finds already done, with no changes, is closed by a person, not by the app.
- **Batches**: queued tasks allowed by `task_dispatch`, grouped by type and area, at most 3 (`MAX_BATCH_SIZE`).
- **Areas** (`lib/dispatch/areas.ts`): the files the plan lists as changing (`changedPaths`) are used first; only when that list is empty, paths or keywords in the brief and plan text. Overlapping areas do not run together; `AGENTS.md`, `CLAUDE.md`, `IMPLEMENTATION_PLAN.md` and `SPEC.md` never collide; an `unknown` batch waits only for another unknown one.
- **Limits** (`lib/parallel/capacity.ts`): the project's `maxParallelSessions` (default 2, factory 3), never above the global cap (default 4). Starts reserve a slot.
- **Waits**: budget guard (`lib/autonomy/guards.ts`; also checked before a dispatched plan is written or revised and before recovery resumes a session, `../AUTONOMY.md` "Budget questions"), failure holds (5 to 60 minutes), usage limit (`lib/dispatch/usage-limit.ts`), host backoff. A rejected plan closes its session and holds its tasks 24 hours.

## Planning

- Dispatched plans run in their own lane (`runInPlanLane`, `lib/claude/background-jobs.ts`) as a read-only one-shot (`lib/claude/session-plan.ts`).
- The plan reads a detached **plan checkout** of the commit the session will start from (`lib/plan-checkout.ts`, `lib/git-base.ts`): a branch the brief names, else local `rf/integration` when ahead of the default branch, else the default branch.
- The prompt names which of the `test`, `typecheck` and `lint` scripts exist in the root `package.json` of that copy (`lib/package-scripts.ts`; names only, links not followed), and asks the plan to write "verify on the base branch" instead of schema version or plan section numbers. The planner is also told to follow the repository's verification rules, and, when a change limits who can see an item, to cover who is allowed to read and act on it, with a refusal test. It is also told to name any weakened result or widened access as a choice for the approver, with a fail-closed option, and to write into the plan that the builder takes that option when no person has accepted it; this is wording only: nothing checks that the planner did so, and a `Weakening to accept:` line is not itself a reason to ask a person (the gate below reads the plan for its own risk and hard-stop rules). npm scripts named in the plan steps that are not in the plan copy's root `package.json` are noted as assumptions; the plan is not rewritten or blocked. This check runs only when there is a plan copy.
- The planner is asked to check the request's concrete facts that the plan depends on against the code and to list mismatches as assumptions; this is prompt text only and blocks nothing.
- **Gate** (`decidePlanApproval`): `auto`, `ask` or `ask_when_risky`. Risky: a new repository, the file-count limit, or text about sign-in, secrets, the git runtime, the sandbox or data migrations.
- **Second check of hard stops** (`lib/autonomy/policy-intent.ts`): before the gate, mentions the word rules set aside (sentences in a closed protective form, and credentials only named in a sentence with a negator or protective word) go to one `haiku` one-shot per plan version (no file tools, 0.05 USD cap, redacted). It can only add stops, and any failure adds them. `RF_HARD_STOP_JUDGE=0` turns it off (`../decisions/0014-second-check-of-set-aside-stops.md`, `../decisions/0023-closed-protective-forms.md`).
- **Owner consult** (`lib/playbooks/plan-owners.ts`): before the first plan, inside the plan lane; the answers are reused for revisions. An owner that cannot be consulted makes the gate ask.
- **Owner plan review** (`lib/playbooks/owner-review.ts`): for risky or hard-stop plans unless the policy is "ask every plan", and always for plans touching security documents or the policy engine. All approving replaces asking (never on the UX Designer's approval alone), except on a hard stop the Security owner did not find only mentioned (or one that is never cleared; `../security/policy.md` §1). Concrete change requests regenerate the plan, at most `RF_MAX_PLAN_REVISIONS` (2) times; objectors keep reviewing until they approve. Otherwise a decision carries what the owners said (rules: `../OWNERS.md`).

## Owner instructions to planners and builders

Each owner keeps `<first owned directory>/builder-instructions.md`: headings and `- [when: always|area|<globs>] rule (why: reason)` lines (`lib/playbooks/builder-instructions.ts`; `../decisions/0020-owner-builder-instructions.md`).

- **Delivery**: the planner prompt and the execution prompt carry the matching rules of the owners that supervise that step (`always`, or globs or the owner's paths overlapping the batch's areas), redacted, at most 6,000 characters shared equally between the owners (2,000 each at most), `always` first. They are read only from the git blob stored when the owner accepted the file, and its bytes must hash to that id. The playbook also keeps a copy of the accepted text, used only to compare a new version with.
- **Review**: the owner sees its accepted rules as a quoted checklist (plan review checks it first) and, on a change to its file, the exact new text. The pinned blob and commit come from `readSessionChange`, so both review routes use them.
- **Activation**: an approval leaves a candidate on the session; completing the session activates it if the accepted branch still holds that blob, the accepted version is unchanged since the review, and, where a person is needed, the `accept_work` decision that showed its lines was answered "accept" (`lib/session-lifecycle.ts`). Otherwise the old rules stay and an attention item is raised.
- **Feedback**: `request_changes` may carry an `instructionProposal`, kept per owner (`instruction-proposals.ts`). Hit by two sessions within 7 days, or marked recurring, it queues one owner-approved documentation task that adds the line.
- **Measures**: the orchestrator's Daily digest ends with plan revisions, send-backs and person decisions per session (`supervision-metrics.ts`).

## Sessions in worktrees

- `prepareSessionWorkspace` (`lib/session-workspace.ts`) creates `code/<project>/worktrees/<session>` (`lib/git-worktrees.ts`) and records branch and `baseCommit`. Without a worktree the session does not start (legacy conversations keep the shared checkout `code/<project>/repo`).
- A plan records the commit it was written against (`planCommit`). If the base has moved by the time a new conversation starts, the execution prompt lists the changed paths, or says the comparison could not run (`lib/plan-drift.ts`). It only informs: approval and owner review are not run again, and sessions planned before this have no recorded commit and get no notice.
- The app starts the conversation through `HostSessionLink` (`lib/claude/background-runtime.ts`, or `app/api/claude/stream/route.ts` for a browser). The host spawns `claude` as the project user with `withProjectEnv`; only Claude credentials travel in the request.
- The host logs every event with an offset; the app's **runtime recorder** (`lib/claude/runtime-recorder.ts`) applies them to the database from `host_last_offset`. Browsers get them as SSE and replay with `Last-Event-ID`.
- The execution prompt is sent only to a conversation that never existed; the host refuses it otherwise.
- That first message carries the conditions a person typed when approving the plan, read from the decision records and quoted (`lib/playbooks/plan-decisions.ts`). A resumed or sent-back conversation does not get them again.
- Idle conversations stop after 30 minutes; a completed or failed session stops at once (`lib/agent-host/release.ts`).

## Finished work and owner review

`lib/autonomy/finished-work.ts`, at the end of a successful turn and on every autopilot scan; each idle turn once.

1. A final message that asks or reports a blocker becomes a decision.
2. Work handed back from integration must have the session's own branch checked out and contain the current tip of `rf/integration`. The commit named in the send-back only adds a condition while it is still on that branch; no older commit counts instead. Grafts and replace refs are ignored; a listed grafts file, a shallow checkout or any git error means "not contained" (`containsIntegration`; `../decisions/0015-send-back-completion-conditions.md`, `../security/threat-model.md` gap 27).
3. In the worktree, as the project user without a Claude login: commits since `baseCommit`, clean tree, `npm run typecheck`, `npm test`, and `npm run lint` when the project has that script.
4. If all pass, owners whose `ownedPaths` or `reviewPaths` match the diff review it, in parallel (see Workflows); all must approve (changes to the interface get the UX review step, `../decisions/0021-ux-designer-owner.md`). `request_changes` resumes the session with the reasons (counted against the failure limit); `escalate` or an unavailable review asks a person. A change that weakens a security document, or touches the host safety list, `lib/autonomy/policy*.ts` or a mockup (`screens/**`), asks a person (the full list is `diffHardStopPaths`). Security also reviews `lib/mock-db.ts`, the Architect is left out of version-only dependency bumps, and reviewers of sent-back work see the last round (`../decisions/0016-cheaper-owner-review-rounds.md`). Reviewers see each approval note a person typed on the plan decision, from the app's records, redacted and quoted, up to 4,000 characters (the builder's cap); a longer note, or material over its 40,000-character limit, turns an owner's approval into a question to a person. The workflow notes they get leave out what the plan step said, so the plan's text is not handed to them there (threat model known gaps).
5. `session_acceptance` gate: accept (`transitionSession` to completed) or raise a decision. After automatic acceptance of work the Security owner approved, a task to add the security change-log line is queued, unless the session's diff already adds its own; work a person accepts gets no such task.

The review material lists every changed file with its status and how much of its diff follows (`full`, `truncated`, `not shown`), owned paths first; names that do not fit are counted and the reviewer is told to escalate. An owned security document whose diff is missing, cut or binary escalates, and so does a file list cut at the command output limit (`lib/playbooks/owner-review.ts`; `full` means all that git printed, `../security/threat-model.md` gap 32).

When a new conversation starts, the app (not an owner) queues one documentation task per owner that has no document at all, once (`queueOwnerBootstrapTasks`). It is not owner-approved and follows the normal approval rules.

## GitHub traffic

`lib/git-network.ts`, called by `lib/git-runtime.ts`.

- **In** (clone, refresh, base fetch, submodules): `rf-git` fetches from GitHub into the project's private mirror, then streams a bundle that the project user unpacks into the checkout.
- **Out** (session, integration and parent pushes): the mirror fetches the default branch; the project user streams a bundle of one branch; `rf-git` verifies it, fetches that refspec and pushes it without force.
- **Protected files** (`lib/git-protected-paths.ts`, `../decisions/0019-held-back-protected-files.md`): a review branch whose unpublished commits change `.github/**` or a `CODEOWNERS` file is not pushed as it is. In the mirror, without the key, the app applies the branch's other changes (three-way, renames off) to the default branch's tip, keeps that tip's protected files and commits as `Recursive Factory Bot` on top of it (with GitHub's review branch as a second parent, so the push is never forced). If that conflicts, or there is not exactly one merge base, nothing is pushed. The session records what was held, a record-only decision asks a person to apply it, and the local branch keeps the full copy.
- **After a filtered push is merged:** the app database records each derived commit and its source (`lib/git-derived-records.ts`). Before a review push is compared, the mirror refs are rebuilt from those records, so a restart or deploy does not lose them; GitHub's review branch is fetched first if the mirror lacks its tip. A tip the push branch does not contain and the app did not record is refused, never forced. Once the default branch contains the derived commit, its source counts as common history, so later pushes carry only newer work. This needs a **merge commit**: after a squash or rebase merge, a push that overlaps it is refused. The way out is a session that merges `origin/<default>` (and `rf/integration` if relevant) into its branch, resolves and pushes again; for `rf/integration`, such a session that is then integrated.
- **The parent repository's default-branch push** is refused whole when it would change a protected file; nothing is derived.
- **Worktree:** a session with held files keeps its worktree until the default branch, as the mirror last fetched it, has them (or had them since the branch left it). The release can lag until the next fetch.

## Integration and hand-backs

`lib/integration.ts`, only when the project's parallel limit is above 1.

- One worker per project merges accepted branches in acceptance order, `--no-ff`, in `code/<project>/integration`, then runs typecheck, tests and lint (missing scripts are skipped). It does **not** run its own owner review.
- Before merging, a branch whose `CURRENT_DATA_SCHEMA_VERSION` bump (`lib/mock-db.ts`) collides with one on `rf/integration` is handed back as a conflict to renumber.
- Right before each merge the app looks for settings that could replace how files combine: merge drivers, `merge.default`, merge options of any branch or `attr.tree` in any config git reads, or an active line in `info/attributes`, `info/grafts` or `shallow` (`findMergeOverrides`, `lib/git-runtime.ts`). If it finds one, or cannot look, nothing is merged or pushed: the session stays queued (no hand-back, no retry counted), the project shows `attention` with the key names, and one attention item says where to look. The autopilot scan tries again (`../security/threat-model.md`, gap 21).
- The merge uses the `ort` strategy with rerere off and the other settings that decide how files combine given on the command line; `.gitattributes` is read from the commit merged into (`--attr-source`, needs git 2.41 or newer). The worker's git commands read history without replacement refs, commit-graph or multi-pack index, and run no garbage collection. Before preparing the worktree the app checks that git there works on that directory with the git directory the shared checkout keeps for it, and that `rf/integration` is not a symbolic ref (otherwise: attention, nothing merged), and checks the branch out again if another is.
- A conflict only in the append-only logs `docs/security/change-log.md` and `IMPLEMENTATION_PLAN.md` is resolved when every hunk is two additions (no line of the common base in it): both blocks are kept, the merged branch's above in the change log and below in the plan, and the checks run as for any merge (`lib/integration-additions.ts`). Edits, deletions, add/add, mode or link changes, text that is not UTF-8 with LF endings and a final newline, marker-like lines, content attributes, renames, or any other conflict git reports (in another file, or a directory rename) leave the whole merge to the session. A session's own `git merge rf/integration` is not affected. In this repository git union-merges both files itself (`../PARALLEL_SESSIONS.md`, "Union merge of the plan file"), so they never conflict here and edits to them are kept from both sides; the rule above applies to projects without those attributes. The rule does not guard against an agent changing the repository during the merge (`../security/threat-model.md`, gap 24).
- Any other conflict, or failing checks: `rf/integration` is restored and the session is resumed with a message to merge `rf/integration` into its branch. After 3 hand-backs (`MAX_INTEGRATION_RETRIES`) a person is asked.
- The message names the `rf/integration` commit read just before sending and, for a conflict, the files a trial merge (`git merge-tree`) with that commit reports, cleaned, redacted and at most 30 (`lib/integration-handback.ts`). If the branch moves meanwhile it is read again, at most 3 times. The repeated request of finished work and the restart message do the same. Failing checks and schema collisions name the commit only; without a readable commit the message has no such section.
- When the queue is empty, `rf/integration` is pushed (no force) and reported as ready. A person merges it.

## Restart recovery

- Web restart: conversations keep running in the host; the app resubscribes (`lib/agent-host/reconcile.ts`, every 15 s and before each scan).
- Host update: drain pauses at a turn boundary; the app resumes with `claude --resume` (`lib/agent-host/update.ts`).
- A conversation still paused after 5 minutes alerts the project's members (`lib/agent-host/paused.ts`, `../AGENT_HOST.md`).
- Conversations the host does not have (crash, lost state): `lib/autonomy/recovery.ts` resumes executing sessions with a short message; repeated failures ask a person.
- Background jobs: pending reflections are re-queued; running reflections, running investigations and orphaned playbook runs are failed, worktrees of missing sessions are removed after a rescue commit (`lib/startup.ts`).

## CI watch

`lib/ci-watch/`, scheduler job `ci_watch` every 10 minutes; no Claude call (`../decisions/0018-ci-watch.md`).

- For each project with a parent repository and a stored GitHub connection that can read it, GET requests only: completed push runs on `rf/integration` and the default branch from the project's own repository, then the jobs and job logs of a failed run.
- Per workflow the newest run that concluded `success`, `failure`, `timed_out` or `startup_failure` counts; `cancelled` and `skipped` change nothing. A branch is red while any workflow is red. A failed read keeps the last known result (metadata `ci_state:<project>`), which the project page shows.
- A failed run queues one task (priority 95, not owner-approved, never merged or held by triage) per branch and set of failing tests; without failing tests, the failed job and step names. The same commit of a workflow is not reported again; the same set on a later commit adds a note to the open task; after the task is deployed or rejected, only a run created later queues a new one. Green adds a note and closes nothing. The task dispatches under the project's normal intervention policy.
- A log that cannot be read (rate limit, over 20 MB, an unknown redirect host) queues nothing and is tried again. A pass stops after about 60 seconds or 6 logs; projects take turns. Switching the scheduler off stops the watch.
- **Text from outside the app (CI logs) never steers branch or base choice.** Excerpts, test, step and workflow names are redacted, capped and marked line by line (`lib/untrusted-text.ts`); `parseBriefBranches` ignores marked lines.
- The improvement pipeline shows a CI task's text (excerpts, run and commit) to members of its project only, and its search matches only id and title. Not covered: a plan-approval question, and owner consult and review summaries, about a session working on such a task can quote it to administrators outside the project, as they can for any session.
- A run created before its failure's task was closed is not queued again, even when it was first read afterwards; the next failing push is.

## Playbooks and scheduler

- `lib/scheduler.ts`: polls every 60 s, takes a lock in `scheduler_locks`, runs due jobs (`cron` in UTC, or `daily_midnight`). Jobs: `claude_auto_update`, `autopilot_scan` (every 5 minutes), `ci_watch` (every 10 minutes), `playbook:<id>`.
- Autopilot scan (`lib/autonomy/autopilot.ts`): reconcile the host, recover, check finished work, route proposals, start waiting sessions, resume integration, sweep worktrees.
- A playbook run (`lib/playbooks/runner.ts`) collects redacted context, runs a read-only one-shot with budget and turn limits, and turns findings into attention items or queued tasks.
- Owner runs (`lib/playbooks/owner-run.ts`) answer consults and reviews, with owned documents loaded first (12,000 characters per file, 36,000 per owner: `lib/playbooks/collectors/owned-documents.ts`).

## Workflows

`lib/workflows/`; details in `../WORKFLOWS.md`, decision `../decisions/0009-playbook-workflows.md`.

- A definition is a per-project, versioned graph of steps; a run stores the state of each step and one shared thread. The run page lists the thread a page at a time; its replay graph covers the first 500 messages and says when there are more. The live view and its stream take the runs list's filters and re-check access before every push.
- The engine asks each running step's handler again on every advance, so a restart needs no replay. Signals, dispatch events and the autopilot scan advance runs.
- **Change delivery** is the run behind planning, execution, checks, owner review, acceptance and integration above; the **daily cycle** orders the daily playbooks by dependency.
- **Owners' review** (`lib/workflows/steps/owners-review.ts`, `lib/workflows/owners-review/`): each owner's one-shot (`joint_review`) → one reply each (`joint_reply`, a second round for open objections) → the chair (`joint_chair`) → code applies the limits (`apply.ts`): priority changes, and `createImprovementTaskFromPlaybook` with `reviewKey` and, where needed, `askBeforeStart` in the same write. The dispatcher asks about a task with `askBeforeStart` whatever its approval or priority. The start question of such a task shows its proposed change, and is asked again after each answer. See `../decisions/0025-owners-joint-review.md`.
