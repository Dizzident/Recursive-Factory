# Data model

Owner: Architect. Code: `lib/mock-db.ts` (all access), `lib/db/connection.ts`, `lib/types.ts`.

## Rules

1. All database access uses `better-sqlite3` (`AGENTS.md`), synchronously, through `getDb()`.
2. A new kind of entity is a new record type in `records`, not a new table, unless it needs real columns or constraints.
3. New ids come from `nextSequentialId`; never count records.
4. A change to stored data needs a data schema version bump in **both** `lib/mock-db.ts` and `scripts/run-data-upgrades.mjs`.
5. Stored secrets are encrypted (`lib/security/secrets.ts`); see `../security/policy.md`.

## Database

One file: `RF_DB_PATH` (default `<data root>/recursive-factory.sqlite`); tests use `RF_TEST_DB_PATH` and refuse to share the path. WAL mode, `foreign_keys = ON`, `synchronous = NORMAL` (`lib/db/connection.ts`).

### The `records` table

`(type, id, json, created_at, updated_at)`, primary key `(type, id)`, index on `type`, and partial expression indexes `idx_list_*` for the lists (below). Objects are stored as JSON; most queries read all records of a type and filter in code, except the paged lists and their counts. Record types (the `TYPE_*` constants in `lib/mock-db.ts`):

| Group | Types |
|---|---|
| People and projects | `user`, `project`, `project_member`, `project_settings`, `system_settings` |
| Work | `agent` and `agent_version_note` (unused since agents were removed, except the id and active and draft flags that `hasUsableSetupRecord` reads; `../decisions/0042-agents-removed.md`), `session`, `session_touchpoint`, `improvement_task`, `investigation`, `documentation_node`, `feedback`, `feedback_prompt_state` |
| Repositories | `service_repository`, `parent_repository`, `repository_generated_file`, `git_derived_commit`, `github_authorization`, `github_org`, `github_remote_repo` |
| Playbooks | `playbook`, `playbook_run`, `playbook_version`, `playbook_proposal`, `reference_example`, `instruction_proposal`, `attention_item`, `claude_usage` |
| Autopilot | `intervention_policy`, `autopilot_audit`, `autopilot_counter`, `decision_rule`, `delegate_proposal` |
| App's records | `app_log_entry` (one entry of the app's change log as rendered, with its status: pending, written, not landed or kept in the database only) and `app_log_note` (what the app noted for a session's entry); deleted with the project's audit list (`../decisions/0060-app-writes-its-records.md`) |
| Workflows | `workflow_definition`, `workflow_version`, `workflow_run`, `workflow_message`, `owners_chat_message` (a project's owners' chat; deleted with it) |

A decision request is an `attention_item` of kind `decision`.

A `user` has a `kind`: `person`, `operator` or `delegate` (`../decisions/0053-account-kinds.md`). The store writes the kind of the account that acted next to its id: `answeredByKind` on a decision's `answer` and `actorKind` on an `autopilot_audit` entry, where the app itself is `app` and an id without an account is `unknown` (`answerDecisionItem`, `appendAutopilotAudit`). It reads the stored account and overwrites a kind the caller passes. A record without the field was made before version 33: who made it is not known, and nothing fills it in.

A `decision_rule` record (`dr-<n>`; `../decisions/0044-decision-rules-first-slice.md`) holds `projectId`, `choice` (`reject` or `always_ask`), `actionType`, `ruleId` (the `DecisionRecord.ruleId` it covers), sorted `reasonCodes`, optional `requireAllOwnersApproved`, `createdByUserId`, `createdAt` and, once revoked, `revokedAt`, `revokedReason` (`person` or `project_deleted`) and, for a person's revoke, `revokedByUserId`. It holds ids and codes only. Nothing answers a question from it. Project deletion keeps the records and marks every active one revoked with reason `project_deleted`, in the deleting transaction, also when the code folder is kept. A later project of the same name can reuse the id: those rules never match and a list of rules must not show them.

A `delegate_proposal` record (`dp-<decision id>`; `../decisions/0058-delegate-trial.md`) holds what the delegate's trial would have answered to one question: `projectId`, `decisionId`, `proposedByKind` (always `delegate`, written by the store), `status` (`proposed`, `ask_person`, `failed`, `not_offered`), `kind`, `proposal` (`optionId`, redacted `reason` and `note`), `subject` (the must-ask subject an `ask_person` named), `why` (a code), `calls` (when each call started, written before it; the ledger books call n as `<decision id>#<n>`), `unstarted` (when and why Claude could not be started, the newest ten), `mustAskMark` (a person marked the answered question as must-ask; `markDelegateQuestion`), `looks` (how often a question that was not offered was read), `model`, `effort` and the times. It is not an answer, and only `lib/delegate` reads it. A `project` may hold `delegateTrial` (`on`, when and by whom); absent means off. Both are optional and older code ignores them, so there is no upgrade step and no version bump. Proposals are deleted with their project; if an older version deleted the project, a later project with the same id drops them the next time its trial looks at its questions (`dropOrphans`, `lib/delegate/shadow.ts`).

A decision may hold `reasonCodes` and `ownersAllApproved`. Both are optional and **no code writes them**: a missing value means unknown and never satisfies a rule's condition.

An `improvement_task` may hold `planTimeoutHoldUntil`: it equals `holdUntil` while the hold follows a planning timeout. It is optional, so there is no upgrade step, and it is on the task, so project deletion needs no separate cleanup.

Two more optional parts without an upgrade step: `design.goOnWithout` on a slice task (the earlier slices the answer to a question said to go on without, each with the state it was in; `lib/autonomy/slice-order.ts`), and the metadata `holds_before_rollback:<projectId>` (the holds queued tasks had before a rollback step; `lib/dispatch/pause.ts`), which is deleted with the project.

An item a playbook raised again (`../decisions/0033-attention-repeats.md`) may hold `seenCount`, `lastSeenAt`, `seenRunIds` (the last 20), `textUpdatedAt`, `versionCount` and `history`: at most 10 earlier wordings, each with title, detail and recommendation together at most 2,000 characters, redacted. `history` and `seenRunIds` are removed when the item is acknowledged, dismissed or answered. `sourceRunId` is the newest run, so run quality signals credit the item to that run and do not read `seenRunIds`.

An app alert may hold `key`, which names the condition it reports (today only the disk alert, `disk/<volume label>`; `../decisions/0052-disk-alert-per-filesystem.md`). A keyed alert that changes also gets `textUpdatedAt`, `versionCount` and `history`, within the same limits. `key` needs no data version bump or upgrade step: it is optional, stored records without it stay valid (the disk alert takes over an open one), and it is deleted with its item when the project is deleted.

A `session` may hold `planJob` (a queued, running or failed manual plan proposal, `lib/plan-job.ts`; removed when a plan is saved), `dependencyInstall` (outcome, duration and time of the last `npm ci` the app ran in its worktree) and `integrationState.retried` (a person retried its integration). On held work that was in `rf/integration` already, `integrationState.acceptedCommit` is the commit a person accepted, and `integrationState.mergedByHand` a person's own statement that it was merged by hand (commit, `rf/integration` then, account, time, question); an `integration_review` action has `present` when that can be stated. It may also hold `carriedEscalations`: what owners left for a person while the work went back for other requests or a person answered another question (owner, kind, redacted text, the commit judged, time; `lib/autonomy/carried-escalations.ts`), or the agent's own request for a person that no person has answered, and an `accept_work` action the ids of those its question showed (`escalations`), what they said (`waiting`), all that the review behind it left open (`points`), any other reason it was asked for, redacted (`otherReason`), whether the agent itself asked for a person (`agentAsked`; there and on an `agent_question` action `request`, its whole message, redacted: an answer settles them only when the question's text holds them), and whether an answer to another question has handed its points to the session (`pointsKept`). A question asked again because an answer did not reach the agent names the first one (`reopens`). `agentTurn.id` is new for every turn and when an ended session is opened again, `agentTurn.finished` says that the turn ended by itself while the session was executing, and `agentTurn.lastText` is the end of the agent's message, or all of it when it asks for a person or says that the agent is stuck (`lib/autonomy/turns.ts`); `reviewRecord.recheck` marks an approval whose commit is being reviewed again, and `reviewRecord.acceptedDuringRecheck` one that was accepted meanwhile while that review found nothing new. `completedByDecisionId` names the finished-work question whose yes completed the session (null when none did, absent when older code completed it; removed when the session leaves `completed`). `reviewRecord.personAccepted` is written for a person's yes only, and `reviewRecord.operatorAccepted` for the operator's; records from before 2026-12-26 have the first for any account, so readers ask `acceptedBy` (`lib/autonomy/who-accepted.ts`), which looks at the stored answer. `reviewRecord.method` says how the owners' reviews were made (`REVIEW_METHOD`, `lib/playbooks/review-reuse.ts`): where it is absent or another version's, no owner's approval in the record spares that owner at the merge (`reviewMergedChange`, `lib/integration-review.ts`). `reviewRecord.approvedBy` names the owners that approved exactly this commit and saw all of it, also where another did not. A carried entry or shown point that only a person settles has `needsPerson`, and an owner's own ordinary question `ownQuestion`. An attention item with `personOnly` can be acknowledged or dismissed by a person's account only (`resolveAttentionItem`, `lib/mock-db.ts`). All are optional, so there is no upgrade step; what code from before them ignores after a rollback, and how to list the sessions that matter first, is in `../decisions/0046-marked-reversals-and-commit-match.md`.

Builder instructions (`../decisions/0020-owner-builder-instructions.md`): a playbook may hold `supervises` (`plan`, `build`; absent on an owner means both) and `builderInstructions` (path, accepted git blob id, when, session); a session holds `instructionCandidates` until it is completed; an `accept_work` action may name `instructionVersions`. `instruction_proposal` records (`ip-<n>`, one owner each) are deleted with their playbook, and so with the project. Such a record may hold `concernsSecurity?: boolean`, which `recordInstructionCorrection` (`lib/playbooks/instruction-proposals.ts`) saves as true when a report's rule, paths or reason, or the stored reason, concern something Security reviews (read before this file shortens or replaces them; the verdict parser has already limited a rule to 1,000 characters and a reason to 600), and never unsets; the field is optional with no data schema version bump, and a record without it is judged from its stored fields.

`git_derived_commit` records (`../decisions/0019-held-back-protected-files.md`) are read and written by `lib/git-derived-records.ts` itself, not `lib/mock-db.ts`, which imports the git code. The id is `<projectId>:<owner/name in lower case>:<derived commit id>`, so saving again is safe; the JSON holds `projectId`, `repository`, `derived`, `source` and `branch`. They are deleted with the project, and with a repository when no other entry of the project names the same GitHub repository.

A review run's `verdict` and a finished-work owner decision may hold `weakeningVerdicts` (file, verdict, redacted reason), and a delivery run's saved plan facts may hold `owners.unknown` and `owners.documents` (the redacted lines of planned security document changes; `../decisions/0038-security-verdict-on-weakenings.md`). All are optional, so there is no upgrade step; plan facts saved without them keep every weakening finding. A verdict entry may also hold `changeLog` and `acceptedDecision`, and a planned document holds `said`, its change-log lines saying weaken or loosen (`../decisions/0056-change-log-words.md`). They too live on existing records, with no upgrade step or project cleanup. Older code does not know `said`: after a rollback, a plan review saved by newer code could clear such a line at the plan gate. Those plan facts may also hold `advice` (the owners' verdicts and summaries, whether nothing else blocks, why the person is asked and the assessed risk; `lib/autonomy/recommendation.ts`, `reviewBatchPlan` in `lib/autonomy/dispatcher.ts`), and a decision's attention item stores the advice text in `recommendation` (every question except a tool permission; absent when building it failed). Both are optional, so there is no upgrade step, and they need no cleanup of their own: they live on the run and the item, which are deleted with the project. Delivery run data may also hold `partial` as a value of `owners.unavailable[].why` (an owner consulted on only part of the work), `advice.owners[].partial`, and `forParts` on the saved review gate (what a split carries to its parts). They are optional values inside existing run JSON, with no new record, decision action type or project cleanup, so there is no upgrade step: older code would still ask for a partial consult, printing "(undefined)" as its reason, count that owner as missing, show it as "could not review it" and carry the full gate reason to parts. The stored `recommendation` is passed through `redactText`; `advice` on the run is not redacted again (owner summaries were redacted when the verdict was read, the reason and risk are stored as the app wrote them).

An `accept_work` action may also hold `reviewedCommit`, `base` and `weakenings`: the commit both checked and reviewed; the `rf/integration` tip at that time, only when it equalled the metadata value `integration_head:<project>` (the commit the app's last integration merge left the branch at); and the files the question showed as weakening a security policy, or possibly. A finished-work owner decision may hold `security` (Security's own answer, whether all was shown, the weakened files and its answer about what changed since an acceptance), and a review verdict `sinceAcceptance`. All are optional, so there is no upgrade step; an acceptance without `reviewedCommit` is never carried. A `request_changes` verdict and an owner decision may hold `reversal` (the words that mark a reversal were found), and an owner decision `judgedCommit` (the commit whose change the owner was shown). A delivery run's saved plan facts may hold `reversal` (the plan is then not split and planned again by itself). All are optional fields inside playbook run and workflow run records, which project deletion already removes, so there is no version bump, upgrade step or cleanup; a decision without `judgedCommit` does not count as having seen the checked commit, so the work is asked about (`../decisions/0046-marked-reversals-and-commit-match.md`). The metadata keys `integration_head:<project>` and `carried_acceptance_digest:<project>` (the carried acceptances a daily digest has listed) are deleted with the project (`../decisions/0039-acceptance-carries-forward.md`).

An `accept_work` action may also hold `securityReview`: per Security-owner review, the owner and run ids, Security's own answer, the final decision, redacted file names (all, weakened, seen only by the code rule) and whether it was not shown all, already logged or sensitive; no owner's or diff text. It is read when a person accepts, to queue the change-log record (`flows.md`, finished work). No data schema version bump: the field is optional, and older code ignores it and records nothing, as before. No extra cleanup: it is deleted with its decision item, and deleting a project deletes those.

A `developer_profile` record (id: the project id; `../decisions/0034-developer-profile.md`) holds `version`, `languages` (name, patterns, rules) and `unmatched`. Each save adds a `developer_profile_version` (`<project>@<n>`: content, note, author, `loosened`). Both are deleted with the project, with the metadata key `developer_profile_digest:<project>` (the newest loosenings a daily digest has listed).

### Paged lists

Screens, counts and list APIs of record types that grow (tasks, sessions, audit, playbook runs and proposals, instruction proposals, workflow runs and threads, attention items, investigations, feedback, developer profile versions) and the two list APIs filter, sort, count and limit in SQLite (`pageSegments` in `lib/mock-db.ts`; `../decisions/0017-paged-lists-in-sqlite.md`):

- Keyset pagination on the sort values and id; a cursor carries the position only (`lib/list-query.ts`). Newest first by `created_at`, except: attention items by severity first, then by `textUpdatedAt` where a repeat changed the text and `created_at` otherwise; threads by `seq`; proposals by grade priority; the pipeline shows queued playbook updates first by grade priority (that segment sorts the queued updates).
- Indexes (`listIndexStatements`) are partial per type and lead with `type`, so SQLite prefers them to the plain type index. A query must write the type as a literal and each `json_extract` expression exactly as the index does.
- `tests/list-scale.test.ts` checks with 20,000 records per busy type that a page is one bounded, indexed read.

### Other tables

| Table | Holds |
|---|---|
| `metadata` | key/value: schema version, when instructions accepted without a person were listed (`builder_instructions_without_person_listed`), id counters, dispatch status, waiting batches, integration state, pending and kept-folder records of deleted projects (`project_cleanup:<project>`, below), change counters (`changes:<project>`, `changes_members:<project>`, deleted with the project and on a creation rollback), latest CI result per branch (`ci_state:<project>`, deleted with the project), test results finished-work checks saw per commit (`test_reruns:<project>`, the newest 200, a run stopped at its time limit marked `timedOut`, deleted with the project and on a creation rollback), the end time of the last turn whose finished-work check timed out (`check_timeout:<session>`, deleted with the project; below), the owners' last counted answer per session with a hash of all it was judged by (`owner_reviews:<session>`, `lib/playbooks/review-reuse.ts`, deleted with the project, along with any whose session is gone) and the CI watch's place in the project list (`ci_watch_cursor`), the Team Manager's record (`team_manager_state:<project>`: findings, attempts per target, actions, two weeks of history and policy proposals; deleted with the project and on a creation rollback) |
| `secure_settings` | encrypted settings (GitHub app client id, client secret, callback URL) |
| `repositories` | project repositories (one `parent` per project, any number of `module`) |
| `claude_runtime_sessions` | one row per user, project, app session and browser tab; host state and `host_last_offset` |
| `claude_permission_requests` | open tool permission requests (tool name; the input is not stored) |
| `scheduled_jobs`, `job_runs`, `scheduler_locks` | the scheduler (`lib/scheduler.ts`) |
| `oauth_records` | authorization codes, access and refresh tokens (created by `lib/oauth.ts`) |

Tables are created by `initializeSchema()` with `CREATE TABLE IF NOT EXISTS`, except `oauth_records`. Columns added later use a guarded `ALTER TABLE` (`ensureScheduledJobColumns`, `applyUpgradeToV10`).

`check_timeout:<session>` is written the moment a finished-work check is stopped at its time limit (`inspectCheckout`, `lib/autonomy/finished-work.ts`). While it names the session's current turn, `concludeFinishedTurn` does not accept that turn's work on its own. The next check leaves it in place: a later turn has another end time, so it does not match, and a later timeout overwrites it. It is deleted only with the project.

`autopilot_counter` records are keyed by the thing counted, not by project. Project deletion removes `failures:<kind>:<id>`, `release-asked:<session>` (how often a "Let it give way?" question for that plan was withdrawn or left unused, `../decisions/0040-waiting-plans-give-way-on-yes.md`) and `requeued:<task>` (how often a closed plan put the task back in the queue).

### Deleted projects

`deleteProjectWithOptions` writes `project_cleanup:<project>` (the derived user name, uid and gid, the home, code and log paths, whether the code is to be removed, and the finished steps) in the transaction that deletes the project's rows. `createProject` never gives out an id that has such a record. The record goes when the cleanup finishes, except when the code folder was kept: then it stays for good (`../decisions/0028-durable-project-cleanup.md`). The runtime session rows (`claude_runtime_sessions`, `claude_permission_requests`) and their log folders are deleted by the cleanup, not by that transaction.

### GitHub connections

A `github_authorization` record is one user's connection to one account or organisation (token encrypted; one token is usually shared by several records). `revokeFailedAt` is set when revoking it at GitHub failed and allows "Remove without revoking"; connecting again drops it. Each such removal writes an `autopilot_audit` entry with an empty `projectId`, which no project page shows.

## Files next to the database

| Path under the data root | Writer | Content |
|---|---|---|
| `runtime-sessions/<id>/` (`events.ndjson`, `stdin.ndjson`, `stdout.ndjson`, meta) | agent host and app | conversation logs, folders 0700, files 0600 (`lib/claude/runtime-session-log.ts`). `events.idx` is a root-only sidecar (0600 in the 0700 session folder) holding byte offsets only (`lib/claude/event-log-index.ts`) |
| `agent-host/state.json` | agent host | conversation states and the pause set; optionally `tempFolders`, the private temp folders made and not yet removed (name, conversation, app session and project ids, uid, gid, time of a failed removal; `../decisions/0054-private-temp-folders.md`) |

A `session` may hold `reflectionRuns` (every reflection run started: requested `model`, `startedAt`, `failed`; entries are added or marked failed, never removed) and a `claude_usage` record may hold `model`. Both are optional, so they came with no upgrade step or version bump: no stored record is rewritten, and older code, which does not read them, behaves as before and keeps them when it copies a session (the `...session` spread, `lib/mock-db.ts:4193` and `:4221`). Both are fields on records project deletion already handles.

A `project` holds `roleModels` (`planner`, `builder`: optional `model` and `effort`, who saved it and when, `refusedAt` while the role waits because Claude refuses the model, `refusedBySettings` when a settings file is the likely cause, and `settingsFailures` (which runs in a row such a file stopped, and when the last failed); `setRoleModel`, `setRoleModelRefused`, `countRoleSettingsFailure` and `clearRoleSettingsFailures`, `lib/mock-db.ts`). A `session` may hold `planModel` and `agentModel` (what the current plan was written with, and what the agent's latest process was started with, each with the model Claude Code reported; `agentModel` also `startedAt`), and `costNoticeAt` (when a person was told that it has cost $40; told once). A session's `planJob` may hold `stoppedAtCap`, and an improvement task's `requeuedAfter` may be `plan_cap`, when a plan reached the planner's spending cap or turn limit. An improvement task may hold `startApproval` (a hash of what it asked for when an approved start question was raised, the kind of account that approved it as `by`, a hash of the project's policy at that time as `policy`, and `unused` until a plan is started on it), and such a question's decision holds those hashes as `taskTexts`; both are optional, and without them the app asks. A `claude_usage` record may hold `effort`, and `earlierModels` when a session's one entry adds up processes started with different settings. A run without a model or effort was started without the flag.

## Data schema version and upgrades

The version is `CURRENT_DATA_SCHEMA_VERSION` (currently `"35"`) in `lib/mock-db.ts`, stored in `metadata.data_schema_version`.

- `runDataUpgrades()` runs when `lib/mock-db.ts` is first imported. It applies one `applyUpgradeToV<n>` step at a time and records the version with each step. Each step runs in an immediate transaction, which holds the write lock, and re-reads the version under it, so processes opening the same database at once (the build's page-data workers, the app and the agent host) apply each step once.
- A database **newer** than the code is refused. `scripts/run-data-upgrades.mjs` makes the same check at container start of the app and **does not migrate**; it carries its own copy of the number.
- `tests/data-schema-version.test.ts` fails when the two numbers differ (a bump on one side once crash-looped a deploy).
- Upgrade steps must be idempotent and safe on a fresh database (version 0 runs every step, including seeding).
- There is no downgrade path and a step is not wrapped in one transaction.

| Version | Change |
|---|---|
| 1 | schema, seed data, `repositories` backfill |
| 2, 3 | system settings normalised |
| 4 | `scheduled_jobs.cron_expression` |
| 5 | GitHub access tokens encrypted |
| 6 | playbook versions, feedback defaults |
| 7 | intervention policy per project |
| 8 | parallel session limits |
| 9 | owner playbooks (no stored change) |
| 10 | agent host columns |
| 11 | dispatch holds, `baseCommit`, rejected sessions closed |
| 12 | workflows (no stored change) |
| 13 | queue triage and reflect-once (no stored change: `mergedIntoTaskId`, `closedAsFixedByTaskId`, `suspectedFixedByTaskId` and `triageKept` on improvement tasks, the `close_task` decision action and the `skipped` reflection status are optional) |
| 14 | list indexes (`idx_list_*`); no stored record changes |
| 15 | installed Security owners get `lib/git-network.ts` in their review paths; where the list is full, the playbook is unchanged and an attention item is raised |
| 16 | owners' builder instructions (no stored record changes: the `instruction_proposal` type and the fields above are new and optional); adds the list index `idx_list_instruction_owner` |
| 17 | saved change-delivery workflows get the `ux_review` step, which acceptance waits for, as a new workflow version (the UX Designer owner) |
| 18 | derived review commits are recorded in the database (the `git_derived_commit` type is new, so no stored record changes) |
| 19 | the owners' chat (`owners_chat_message`, new) and optional `askBeforeStart` and `reviewKey` on improvement tasks: no stored record changes; adds the list index `idx_list_owners_chat_project` |
| 20 | optional `reflectionRequestedByPerson` on sessions (a person's reflection retry); no stored record changes |
| 21 | change counters, the optional session field `planJob` and `project_cleanup:<project>` metadata records; no stored record changes |
| 22 | saved change delivery workflows get the Quality review step and release workflows the Quality Manager release review; unedited names of the other owners' review are updated; `test_reruns:<project>` metadata records |
| 23 | the `tool_permission` decision action; no stored record changes |
| 24 | the review at integration: optional `reviewRecord` on sessions, `reviewRequests`, `heldTree`, `personMustAccept` and `reacceptanceRequired` on `integrationState`, statuses `changes_requested` and `awaiting_review`, decision type `integration_review` (no stored record changes) |
| 25 | repeats in the attention inbox: optional `appNotice`, `seenCount`, `lastSeenAt`, `seenRunIds`, `textUpdatedAt`, `versionCount` and `history` on attention items (no stored record changes); the two attention list indexes are replaced by ones ordered by the last text change |
| 26 | record types `developer_profile` and `developer_profile_version` and the index of the paged version history; no stored record changes |
| 27 | the Team Manager: a daily cycle whose "Team Manager pass" slot is as shipped gets a playbook step, as a new version; optional `outcomeCheck` on playbook proposals, `noModelCall` on playbook runs, `policy` on reports (no stored record changes for these) |
| 28 | `check_timeout:<session>` metadata records; no stored record changes. Bumped so older code, which would not read them, does not run on the database |
| 29 | plans the app closes before they start: optional `closedReason` and `waitingSince` on sessions; `askPlanApproval`, `planAlone`, `gaveWayAt`, `requeuedAfter` and the hold reason `gave_way` on improvement tasks; the `release_plan` decision action (no stored record changes). Bumped so older code, which would restart or miscount a closed session and drop a carried question, does not run on the database |
| 30 | the session status `pending_input` is removed (only the seed data set it): existing rows become `refining`, keeping `updatedAt`. Older code would read them as an ordinary `refining` session; bumped because the step rewrites stored records |
| 31 | agents removed: new sessions and playbooks carry no `agentId` (no stored record changes; agent records and version notes are left unused, not deleted). Bumped so older code, which expects an agent on every record, does not run on the database |
| 32 | the `decision_rule` record type and the optional decision fields `reasonCodes` and `ownersAllApproved`; no stored record changes. Bumped so older code, which would not revoke a deleted project's rules, does not run on the database |
| 33 | accounts have a `kind` (existing ones become `person`) and the operator's account `u-operator` is added, with membership of `p-recursive-factory` where that project exists; an operator account that exists is left as it is. Optional `answeredByKind` and `actorKind`: no stored answer or audit entry changes. Bumped because the step rewrites stored records, and so that older code, which records no kind, does not run on the database |
| 34 | every project gets `roleModels`: model and effort of its planner and builder, `claude-opus-5-6` at `high` for a role that has no entry; an entry that exists, an empty one included, is kept, and no playbook changes. Bumped because the step rewrites stored records, and because older code would start both roles without the setting |
| 35 | optional `endReason` (`rejected` or `stopped`) on sessions: why a failed session ended, when it was not an error; the status stays `failed`. It is backfilled as `rejected` only for a failed session with no `closedReason`, `endReason` or `reflectionStatus` that has a `plan_approval` audit record of a release by someone other than the autopilot; `updatedAt` is kept. It sits on the session record, so project deletion needs no new cleanup. Bumped because the step rewrites stored records |

## Id allocation

`nextSequentialId(type, prefix, floor)` returns `<prefix><n>` (for example `s-…`, `u-…`, `it-…`). It takes the larger of the highest existing id and a stored counter `metadata.id_counter:<prefix>`, adds one and stores it. Ids are therefore not reused after a deletion (`tests/record-ids.test.ts`).

## Backups

**The app makes no backup of the database, the data root or the volumes**, and no backup is taken before an upgrade step. Backing up the `rf_data` volume is outside this repository. This is a gap (`../security/threat-model.md`). The git "rescue" branches protect uncommitted code only (`lib/git-worktrees.ts`, `lib/git-runtime.ts`).
