# Playbooks

Playbooks are reusable agent runbooks for operating and improving an application that is already built. They run on a
schedule (cron, UTC) or on demand, look at the application through **context the app collects for them**, and report
back. A daily orchestrator keeps the human informed. This is phase 1: every playbook is **read-only** and produces a
report, attention items and queued improvement tasks. Nothing starts sessions or changes code.

Playbooks are not part of `SPEC.md`; this document and `IMPLEMENTATION_PLAN.md` section 24 describe them.

## Concepts

**Playbook** (template): id, name, description, category (`orchestrator | monitoring | devops | improvement | feature | meta`),
project, enabled, trigger (`cron` with a 5-field UTC expression, or `manual`), instructions (appended to fixed base
instructions), a prompt template with `{{variables}}`, context collectors, a data window in
hours, a budget (`maxBudgetUsd`, `maxTurns`, `timeoutMinutes`), optional `model` and `effort`, and an optional free-text
input (`requiresInput`, exposed as `{{input}}`).

**PlaybookRun**: trigger (`schedule | manual | event`), status (`queued | running | completed | failed | stopped_budget |
stopped_timeout`), the version number it ran with, turns used, an optional grade, timestamps, cost, token usage (input / output / cache write / cache read), the structured report, the
error, the Claude session id. History is kept and shown on the playbook page.

**AttentionItem** (the inbox): raised by runs for things a human should look at. Severity `info | warning | critical`,
title, detail, recommendation, link to the run report, status `open | acknowledged | dismissed | cleared` (closed by the app, because its own test shows the condition is over). The top navigation shows
the open count (admins: all projects; others: projects they are a member of) and the dashboard has a "Needs your
attention" panel with acknowledge / dismiss. In-app only for now.

## Storage

Everything is stored as records in the generic `records` table through `lib/mock-db.ts` (types `playbook`,
`playbook_run`, `attention_item`, `claude_usage`). The only schema change is a guarded `cron_expression` column on
`scheduled_jobs` (data schema version 4).

## Running a playbook

`lib/playbooks/runner.ts`:

1. `startPlaybookRun` creates a `queued` run (refused while the playbook already has a queued or running run) and
   queues a background job with key `playbook:<id>` (the global cap of 2 concurrent background jobs applies).
2. The collectors run in-process. Their output is redacted, capped and substituted into the prompt template.
3. `runClaudeOneShot` (read-only tools, as the project's Unix user, in the project's shared checkout, which sessions do not work in: each has its own worktree, see `docs/PARALLEL_SESSIONS.md`) runs with `--max-budget-usd`,
   `--max-turns`, `--model`, `--effort`, a wall-clock timeout, and `--json-schema` for the fixed report shape.
4. The result is validated (`lib/playbooks/schema.ts`) and stored with cost, tokens, session id and stop reason.
5. `lib/playbooks/output.ts` maps findings to side effects.

Report schema: `{ summary, health: ok|degraded|failing, findings: [{ severity, title, detail, recommendation, kind }] }`
with `kind` one of `attention | improvement | info` and `severity` one of `info | warning | critical`, for owner playbooks also
`high` (stored as `warning` with `high: true`; "medium" is read as `warning`, and a severity that is missing or unknown is stored as
`info` with `high: true`, so it counts as high for them).

### Checking the schemas against the real CLI

```
docker build -t recursive-factory:check .           # in a checkout of the version to check
RF_SMOKE_IMAGE=recursive-factory:check bash scripts/smoke-in-container.sh  # everything, in a throwaway container: 9 calls
npm run smoke:reviewer-schemas -- --isolation-only  # only what the app's one-shot calls load: 3 calls
npm run smoke:reviewer-schemas                      # that, then the schemas: 9 calls
npm run smoke:reviewer-schemas -- --record          # the same, and write the fixtures
```

**This check is run by a person. Agent sessions must not run it**, with or without `--record`: it makes paid calls that
are not in the app's cost ledger and that the autopilot budgets (`lib/autonomy/guards.ts`) do not limit. The host guards
below do not stop a session. Sessions deny four command patterns for it (`DEFAULT_DISALLOWED_TOOLS`), which do not catch
every way of running it, so the written rule stays.

On the server, use the first form: the guards below refuse every account there that can list the app's data folder. Build
the image under its own tag. Never build over `recursive-factory:local`: the running app and agent host use that tag, so
the next time either is recreated it would run the version being checked. Without `RF_SMOKE_IMAGE` the script checks
`recursive-factory:local` as it is; it refuses any image that does not hold the isolation code. It prints the cost, asks
for the token (from `claude setup-token`; it is not shown) and starts a container from the image. The container gets no volume, `.env` file or port and is on
Docker's default network, not the app's, so the app has no name there; what the server publishes on its network can
still be reached. The token goes in through standard input only. Inside, the check runs as a new account with an empty
home, under the same guards, and the container is removed at the end or on Ctrl-C.

It is the only script that is given a Claude login outside the app. The script passes `CLAUDE_CODE_OAUTH_TOKEN` or
`ANTHROPIC_API_KEY` only to the `claude` child process and never logs them or writes them to a file.

Run it by hand after changing `lib/playbooks/schema.ts`, `doc-change.ts`, `joint-review.ts` or `verdict-schema.ts`, the
Playbook Reviewer or Feedback Triage collectors, or after a Claude Code upgrade, and before switching on the Owners'
review workflow. Run it, or `--isolation-only`, after changing `lib/claude/one-shot.ts` or
`lib/claude/one-shot-isolation.ts` too. It is not part of `npm test` or CI: it needs a Claude login in the environment
(`CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`) and costs money. It prints the cost first: 9 small Haiku calls with
made-up data, each capped at $0.05, so about $0.45 at most, or 3 calls and $0.15 with `--isolation-only` (the CLI checks
the cap between steps and can overshoot slightly).

Before any paid call it stops unless `claude --help` lists the options the app uses that it documents, and unless the
installed binary contains the names of the variables and settings that the CLI would ignore without a word (that they are
there does not show that they work). Then come three isolation calls (`lib/claude/isolation-smoke.ts`) with production's
arguments, environment and private home: one without tools in an empty folder, the same call in a folder with planted
settings, hooks, MCP server, skill, agent, command, `AGENTS.md` and git config, and one with the read tools and an added
folder (`--add-dir`), where `CLAUDE.md` is planted. In the container the account's own home is planted too. Whether an
instruction file was loaded is read from the size of the prompt that the CLI reports, compared with the empty folder;
what a tool could read, from the results it reports. Neither rests on what the model says. Each check has its own line,
and the first call with a failed check is the last isolation call. A line that begins with `NOT CONFIRMED` was not
checked, and the run then ends with an error, as for a failure: outside the container the account's own home always is
one. They do not cover: settings an administrator installs, plugins, a short
text loaded without the model naming it (under about 500 tokens, or 8,000 in the call with tools), or later versions of
the CLI. The remaining six calls, one per playbook and
four for the owners' schemas, get no file, shell or web tool and no MCP server, which the CLI's init event must confirm.
Their answers must pass the app's parser with no entry dropped. They check schema shapes, not whether a full-size prompt
fits the production budget.

It refuses to start, with no override, when: it runs as root; `/srv/recursive-factory/data`, `/srv/recursive-factory/logs`
or `/run/secrets` can be listed or traversed; `SESSION_SECRET`, `APP_ENCRYPTION_KEY`, `GITHUB_CLIENT_SECRET`,
`GITHUB_TOKEN` or `GH_TOKEN` is set; the repository's `.env` or `/proc/1/environ` can be opened; or a check fails
unexpectedly. The Claude CLI receives only `PATH`, `CLAUDE_CODE_OAUTH_TOKEN` and `ANTHROPIC_API_KEY`, and the home and
variables every one-shot gets (`isolatedEnv`, `lib/claude/one-shot-isolation.ts`), not your own home.

`--record` writes `result-reviewer-report.json` and `result-triage-report.json` in `tests/fixtures/claude-cli/`, only
when every case passed. Only the final result object is kept. Account, organization, email, user id, billing and
subscription fields are dropped; ids, local paths and user and project names become placeholders. Nothing is written if
either file has a line that looks like it holds a secret or an email address (only file and line are reported). A new
token counter added by a CLI upgrade is refused until it is added to `USAGE_COUNTER_KEYS` and its test.

### Models and effort

`/playbooks/models` ("Models and Effort" on the Playbooks page) shows which model and effort every role of a project runs on. The planner and the builder are set there; every playbook, owners included, on its own page. The choices are in `lib/claude/models.ts`; any other full model id can be typed. "Not set" passes no flag, so Claude Code's own default applies.

- The planner and builder are not playbooks: they have no schedule, prompt or budget to edit and nothing to review, so their setting is on the project (`roleModels`), not on a made-up playbook record that the scheduler and the reviewers would see. New projects start both on Opus 5.6 at high effort, and the Architect and Security too.
- The planner's setting is read for each plan, revisions included (`generateSessionPlan`). The builder's is read whenever a Claude process of a session starts, whoever starts it (`attachOrStart`, `lib/agent-host/session-link.ts`): a new session, or one resumed or sent back after its process ended. A running session, and one paused for an update of the agent host, keeps what it was started with.
- Only a person can raise what a playbook costs: the operator or a delegate cannot create one with a budget, turns, time or schedule above its template's (without a template, above what the form for a new one starts with), raise these on an existing one, also by restoring a version, or make a playbook an owner, or give an owner its first documents, while its limits are above that default (`createPlaybook`, `updatePlaybook`).
- Only a person can change a model or effort (`setRoleModel`, `createPlaybook` and `updatePlaybook` in `lib/mock-db.ts`), and a proposal that changes one is never applied automatically (`proposalRaisesSpend`). `approveProposal` (`lib/playbooks/proposals.ts`) checks this again: it applies such a change, or a higher budget or a more frequent schedule, only when its caller says that somebody answered, and that account is a person's. An edit made in code without naming an author is not refused; its version says "system".
- When Claude refuses the planner's or builder's model, the run fails with a message that names the setting, an attention item is raised, and that role starts nothing until a person saves the setting again. Nothing is counted against tasks or sessions. A refused session's process is stopped and resumed after the save. A playbook's run fails with the same message, and the usual failure limit applies. The app passes no fallback model.
- The refusal is recognised by its text (`modelRefusal`, `lib/claude/models.ts`); text that is not recognised is an ordinary failure. What a one-shot run (a plan or a playbook run) wrote when it crashed counts only when it names the asked model or "selected model". When the text points at a settings file (`availableModels`, `modelOverrides`), which an agent can write in its working folder (a one-shot is told to ignore those there, a session reads them), the message says so and one run fails alone: a session is marked failed, a plan or playbook run is an ordinary failure. After two such planner runs in a row, or two different sessions in a row, the cause is likely one that every run reads (a merged file, or a refusal worded like one), so the role is held with that message until a person saves the setting again (`noteRoleSettingsRefused`, `lib/role-models.ts`). The session that caused the hold is kept and goes on then. A run that worked starts the count again if it started after the last failure.
- The session page and the cost ledger record what each run was started with. A plan also records the model Claude Code reports, the one that cost most when there were several, also when nothing is set. If it reports another model than the one asked for, the session page says so.
- An agent host from before this setting would drop it unseen, so no session with a model or effort is started on one: sessions wait, without a counted failure, until the host is updated ([AGENT_HOST.md](AGENT_HOST.md)).
- A plan may take 50 turns, 10 minutes and $5 (`PLAN_MAX_TURNS`, `PLAN_TIMEOUT_MS`, `PLAN_MAX_BUDGET_USD`); one that reaches the $5 or the 50 turns ends without a plan and says so and what it cost. It is not tried again at the same size: several tasks go back to the queue to be planned one by one, and for a single task a person is asked at once (`afterPlanCap`, `lib/autonomy/dispatcher.ts`). A manual plan that reached it is proposed again only by a person. Claude Code checks the cap between steps, so it can go slightly over. Building has no cap: when a session has cost $40, plans made for it included, a notice is raised once for that session, and nothing is stopped (`SESSION_COST_NOTICE_USD`, `lib/claude/runtime-session-service.ts`).

## Replaying an owner's reviews on another model

`scripts/replay-owner-reviews.mjs` (bundled to `dist/replay-owner-reviews.js`) answers "what would this owner have said on
that model?" before its setting is changed. A person or the operator runs it inside the app container; sessions cannot
read the app's database, so it stops there. Defaults: the Security owner, `claude-opus-5-6` at high effort, the 50 most
recent reviews of finished work with every round of s-1395, s-1440, s-1484 and s-1492 among them.

```
docker compose exec -T app node dist/replay-owner-reviews.js --check      # rebuild only: free, no Claude call
docker compose exec -T app node dist/replay-owner-reviews.js              # the next 5 reviews (--batch N)
docker compose exec -T app node dist/replay-owner-reviews.js --report     # the comparison so far
docker compose exec -T app node dist/replay-owner-reviews.js --delete     # remove this replay's files
```

- **What it runs**: the app's own review code (`lib/playbooks/review-replay.ts` calls `readSessionChange` and
  `reviewChangeAsOwner`) on a private database and a private clone without a remote, at the commit that was reviewed.
  Records written after the review (thread messages, plan approvals, rule proposals) are left out.
- **What it changes**: the app's ledger gets one row per run with the source `review_replay`; they count towards the
  project's Claude budget. Nothing else in the app's database or repository is written. The reviewer has the usual
  read-only tools and the isolation every one-shot has now (`lib/claude/one-shot-isolation.ts`); runs from before
  2026-12-26 loaded the project's settings and instruction files.
- **What it spends**: at most `--ceiling-usd` (40) over all batches and `--per-run-usd` (1.50) a run. A run starts only
  when its whole cap still fits; the CLI checks the cap between turns, so the last run can go slightly over. A run whose
  cost is not known (a timeout, a stop) counts as its whole cap and has no ledger row.
- **Stopping**: every batch stops by itself; so do Claude's usage limit and three failed reviews in a row. The same
  command goes on where it stopped. The selection is frozen at the first run, in `<data>/replays/<name>/`.
  A second start of the same replay is refused while one runs (`<name>.lock` beside that folder, which `--delete` leaves).
- **What is not exact**: prompts were never stored. The app's prompt text is today's; the reviewed commit is recorded only
  for the last round of a session and told from commit times otherwise; what a merge review had asked for is rebuilt from
  the owners' verdicts; the second check of a changed instructions file is not replayed, so that one always needs a
  person. A review whose rebuilt change has other files than the original's is not replayed.

### Stop reasons

| CLI / process outcome | Run status |
| --- | --- |
| success with a valid report | `completed` |
| `error_max_budget_usd` | `stopped_budget` (partial cost and tokens are kept) |
| `error_max_turns`, wall-clock timeout | `stopped_timeout` |
| auth/process error, invalid output, crash, restart while running | `failed` |

The parsing is tested against real CLI results recorded with Claude Code 2.1.353 (`tests/fixtures/claude-cli/`). A
budget-stopped result reports zero tokens in its top-level `usage` block, so token counts are read from the per-model
`modelUsage` totals. The CLI checks the budget between steps, so a run can overshoot its cap slightly.

A run stopped at its turn limit (`error_max_turns`) has no report or health. The app, with no further Claude call, adds
a short partial record to the run's error and its attention item: turns used and the limit, cost, which collectors ran
without error, had no data or failed (ids only, never their output), and that no report was written, so findings are
unknown. A collector has no data when it says so itself (`markUnavailable`: `npm_audit` when the audit cannot run or
gives no usable output, `app_logs` when no log file covers the window). Other collectors may report part or all of their
data as unavailable in their text, so the record says that data may still be incomplete. Budget and wall-clock timeout
stops get no such record. The run is not told its turn limit.

Any run that does not complete raises an attention item (the orchestrator's takes the place of its daily digest). Runs
orphaned by a restart are failed at boot.

### Output mapping

- `attention` findings become attention items. A repeat by the same playbook, with the same title apart from
  free-standing numbers, is added to its open item, whose text stays, and never lowers its severity. Its text is shown
  below, unless it is word for word the same. The prompt lists the playbook's open notices that a finding can join; a
  finding under another title may name one (`sameNotice`), and the app decides. Everything else is a new item. At most
  10 open items of a playbook, and all critical and high ones, stand on their own; one notice of the app lists the rest
  (`decisions/0059-notices-by-condition.md`).
- `improvement` findings become queued improvement tasks (the same records the reflection path creates; source session
  `playbook-run:<runId>`), de-duplicated by title against open tasks (queued, testing, approved) of the project. The
  orchestrator's improvement findings are advice about the queue and stay in its report instead of becoming tasks.
  Owner playbooks' runs that nobody started by hand share 5 new tasks a day per project (`RF_OWNER_TASKS_PER_DAY`);
  that number never keeps a high or critical finding from its task, and what a limit leaves out is offered to the owner's next
  runs until one that finished has judged it, however long that takes (`architecture/flows.md`).
- `info` findings stay in the stored report.
- The orchestrator always yields exactly one `Daily digest — YYYY-MM-DD` item: the app's own lines, then the agent's digest
  finding with every line marked, or its summary when there is none.

## Context collectors

Agents do **not** get access to logs, the database or secrets (those are root-only on purpose). The app gathers context
itself; each collector is failure-isolated (a failure becomes a note in the prompt), redacted (`lib/playbooks/text.ts`:
bearer tokens, secret-looking keys, well-known token shapes, URL credentials, JWTs, private keys, email addresses except the user `git` in an SSH remote with a repository path), and capped at 6000
characters with a visible truncation marker. The output is available as `{{collector_id}}`.

| Collector | Content |
| --- | --- |
| `app_logs` | warn/error entries of the last N hours from `RF_LOG_DIR` files, de-duplicated by message with counts, first/last seen, most frequent first |
| `sessions` | counts by status, executing sessions with no live process, each labelled interrupted, held by the agent host, or went quiet moments ago, and those idle after a successful turn listed separately, longest wait first, with the time since that turn ended; only interrupted ones count as stalled, by the same function recovery uses (`executingSessionState`, `lib/autonomy/interruption.ts`), success rate, branch push outcomes. Plans closed without work (rejected, sent back for replanning, released after interrupted planning, or closed by the v11 upgrade, and not put back to work since; or closed with a `closedReason` because it gave way or was split) are counted as `closed_without_work`, not `failed`, and left out of the success rate. "Put back to work" means a later move to `completed` or `failed`, which queues a reflection; an agent conversation alone, which opening the session's page connects, does not count |
| `costs` | Claude spend in the window from the cost ledger, per day, source and playbook |
| `improvement_queue` | open improvement tasks (queued, testing, approved), oldest first, with age |
| `playbook_runs` | latest run of every other playbook of the project and unacknowledged attention items |
| `playbook_review` | for the reviewer's target playbooks: current version, recent runs with objective signals, grades, reports, linked feedback, attention outcomes, reference examples, pending/rejected proposals, outcome checks (redacted; own 24000-character cap: each playbook's header, proposals and ungraded runs with their signals are placed first, space a short section does not need goes to longer ones, and instructions and prompt template get what is left, an excerpt when nothing is ungraded, labelled when shortened or omitted) |
| `feedback` | new application-level user feedback with the session / investigation it concerns (playbook-run feedback is left to the reviewer) |
| `deployment` | process uptime, Node and Claude CLI versions, scheduler jobs, database/log size, disk usage of the data/code/log roots, the shared checkout's HEAD (read from `.git` files, no git process), latest GitHub Actions runs of `rf/integration` and the default branch (read-only, stored connection; skipped without one) |

### Where `redactText` is applied

Check this list when changing a redaction pattern. It covers collectors only: plans, owner reviews, workflows, feedback
storage and other paths also redact.

- **Every collector:** `runCollectors` (`lib/playbooks/collectors/index.ts`) passes the whole output through `redactText`,
  and failure messages too.
- **Also per value, through `oneLine`** (redacts, collapses to one line, shortens): `app_logs`, `deployment`, `feedback`,
  `improvement_queue`, `playbook_review`, `playbook_runs`, `sessions`, and from `security.ts` `npm_audit` and
  `host_safety`.
- **Also calling `redactText` directly:** `playbook_review` and `owned_documents`.
- `costs` and the other `security.ts` collectors (`secrets_scan`, `authz_scan`, `container_config`, `isolation_check`,
  `claude_permissions`) rely on the final pass only.

The token shapes and secret key names (`lib/logging/redaction-patterns.ts`) are shared with the server logger, so a change
there also changes what is logged. The email and free-text `key=value` patterns in `text.ts` apply to `redactText` only.
The email pattern keeps one form, so push errors stay readable: `git@host:owner/repo` (at the start of the text, after
whitespace or `url=`, or inside quotes or brackets that do not follow a word) and `ssh://git@host[:port]/owner/repo`. Any other user, and `git@host`
without a repository path, is redacted.

Other variables: `{{now}}`, `{{project_name}}`, `{{window_hours}}`, `{{input}}`.

### Cost ledger

Spend is recorded as `claude_usage` records: every one-shot run (plans, investigations, reflections, playbooks) books
its cost when it ends, including partial cost of stopped runs; execution sessions book the CLI's cumulative cost per
runtime session. The assistant trial's calls (`lib/delegate`) have the source `delegate`. Spend from before the ledger existed is unknown, not zero.

## Scheduling

`lib/cron.ts` is a dependency-free 5-field parser (lists, ranges, steps, month/day names, the classic day-of-month OR
day-of-week rule). All times are UTC regardless of the display timezone. `lib/scheduler.ts` supports `daily_midnight`
and `cron` jobs; each enabled cron playbook is a job `playbook:<id>` (`lib/playbooks/schedule.ts`, synced after every
create/edit/toggle/delete and at startup). A schedule missed during downtime fires once and then jumps to the next
future slot. The lock and next-run bookkeeping and the Claude auto-update job are unchanged.

While the project's daily cycle workflow is active it replaces the once-a-day crons of its member playbooks and orders them by dependency, so the clock times below no longer decide who sees whose report (`docs/WORKFLOWS.md`). Playbooks that run more often keep their schedule.

## The templates

Seeded once per template for project `p-recursive-factory` (skipped if it does not exist; edits are never overwritten and
deleted templates are not resurrected; nothing is seeded while the stored `a-fullstack` setup record is missing). Only the orchestrator and the Playbook Reviewer are
enabled; the first six are the original templates, the last two are the self-improvement loop's meta playbooks.

1. **Daily Orchestrator** — orchestrator, `0 7 * * *`, about $1. Reads every collector. Acts as the application's
   engineering manager: health, what changed since yesterday, cost trend, stuck sessions, which improvement task to
   approve next, anything unacknowledged from other playbooks. Always one "Daily digest" item.
2. **Log Monitor** — monitoring, every 4 hours, $0.25, `haiku`. Error/warn patterns, new errors since the last run, likely causes.
3. **Cost Monitor** — monitoring, daily, 7-day window. Spend by source, anomalies, budget stops, savings.
4. **Deployment Check** — devops, every 6 hours. Disk/database growth, scheduler health, agent host health (reachability, version/protocol mismatch, draining, paused conversations), CI of `rf/integration` and the default branch,
   Claude CLI drift, configuration problems, anything that would break the next deploy. For the Recursive Factory project only, its summary also totals that project's own code folders and home by category (no paths; other projects are not measured).
5. **Improvement Runbook** — improvement, manual. Takes the oldest approved improvement task and proposes a concrete plan
   (report only).
6. **New Feature Runbook** — feature, manual, with a free-text feature request. Investigates the codebase and returns
   scope, risks, files involved and a plan (report only).

7. **Playbook Reviewer** — meta, `30 6 * * *` (before the orchestrator's 07:00), about $1, enabled. See below.
8. **Feedback Triage** — meta, `0 6 * * *`, $0.25, `haiku`, disabled. See below.

## Team Manager

`lib/team-manager/`, decision `decisions/0036-team-manager.md`. A playbook of `p-recursive-factory` only, installed enabled, every 30 minutes and in the daily cycle. It is not an owner playbook.

- **Finds** (code, `detect.ts`): approved sessions not started for 2 hours; interrupted or idle sessions (1 hour); work sent back more than twice; integration that failed twice or more; failed plans; tasks that lost their session; tasks held or re-planned repeatedly; workflow runs that failed in the last day; queued work with free slots whose dispatcher reason is unchanged for 2 hours; decisions open for a day.
- **Acts** in its own runs only through the list in `operations.ts`, when the choice for it is accepted (`gates.ts`; as workflow owner and chair it works through the workflow engine instead): resume an interrupted session, retry a failed plan once, re-queue a task that lost its session, send a fixed nudge to an idle session the autopilot started (only when a session slot is free), queue one owner-approved `team-manager` fix task for a cause seen on two records, file a policy proposal for Security or Architect for a kind seen on three records (a person is asked before anyone works on it), and change the priority of a waiting task (never above 80, never one already above it, and never across the line, in either direction, at which the task would start by itself). It leaves alone a session or task a person's decision is about, and every task while an owners' review dispute is open. Operations that start agent work also check the pause, the usage limit and the budget. It answers no decision, approves no plan, accepts no work, clears no stop, deletes and pushes nothing.
- **Model**: one call with no tools, only when what is stuck or the Playbook Reviewer's latest report changed, and only after the budget and usage limit are checked. A failed or skipped call leaves the code's findings; after two failed calls for the same situation it stops asking until that changes. Its answer can name only the findings and open tasks it was given; duplicates are suggested, never closed.
- **Reports** its findings as information only (no inbox item, no task, no workflow signal). Findings quote no decision title, and nothing from a CI watch task or work a person's chat message reached. Other session and task titles, error texts and the model's wording do appear, in the run report and the digest, which administrators outside the project can read. The Daily Orchestrator's digest has a "Team Manager" section: stuck, done in the last 24 hours, needs a person.
- **Its record** is `team_manager_state:<project>`. If that cannot be read, it performs no operation, makes no call and does not overwrite it; a person has to remove the record.

## The self-improvement loop

Not in `SPEC.md`; see `IMPLEMENTATION_PLAN.md` section 26. Playbooks review other playbooks' runs, grade them, collect user
feedback and propose changes that a human approves. Nothing is ever applied automatically.

```
runs → objective signals + grades + feedback → Playbook Reviewer → proposals (playbook_update tasks)
     → human approval → new playbook version → outcome check on the next runs → (restore if worse)
```

### Versions

Every edit of instructions, prompt template, budget, schedule, model, effort or collectors (plus the window, review targets
and reference-example setting) creates a `PlaybookVersion`: number, full config snapshot, change note, author (a user id,
`proposal:<id>`, or `system` for seeding/migration) and time. Renames, descriptions and the enabled flag are not versioned.
Each run records the version it started with. The playbook page shows the history with a line diff of the prompt fields and
**Restore this version**, which creates a *new* version with the old configuration (history is never rewritten). Data schema
v6 seeds version 1 for existing playbooks and stamps their runs.

### Grades and signals

- **Run grade**: integer scores 1–5 for groundedness, actionability, signal-to-noise, completeness and cost efficiency, an
  overall 1–5 and a one-line justification, with the grader (`reviewer:<runId>` or `user:<id>`). A human can set or override
  the grade on the run page; the reviewer only grades ungraded runs and never overwrites a grade.
- **Objective signals** (`lib/playbooks/signals.ts`, computed in code for every run): finished / stopped (budget, turn or time
  limit) / failed, cost as a share of the budget, turns used, duration, findings count, attention items acknowledged vs.
  dismissed (dismissed = noise) vs. open, duplicate findings (title repeated in the report or the last ten runs) and linked
  feedback.
- **Proposal grade**: expected impact, evidence strength, risk and effort (1–5). Priority 0–100 =
  `impact 35% + evidence 30% + (6 − risk) 20% + (6 − effort) 15%`, scaled; the Improvement Pipeline sorts pending playbook
  updates by it.
- **Outcome check**: after a proposal is applied, the finished runs on the new version (up to 5, at least 2) are compared
  with the 5 runs before it: average grade (±0.5), completion rate (±25 points), dismissed share and cost share. The verdict
  is `helped`, `no change`, `worse` or `pending` (not enough runs); `worse` recommends restoring the previous version. It is
  shown on the proposal and handed to the reviewer.

### Playbook Reviewer

Collector `playbook_review`; target selector (`reviewTargets`): all playbooks of the project, a category, or a list of ids
(so per-category reviewers can be made from the template). It reviews itself and the orchestrator too. Output
(`grades`, `proposals` in the report schema, only offered to playbooks that have the collector): grades for ungraded runs and
at most 3 proposals per run. A proposal targets one playbook and one field with its **full new value**, a rationale tied to
run or feedback ids and its grade. The app drops proposals for a playbook with a pending proposal, one repeating a rejected
change (the reviewer also sees rejection reasons), invalid values (same validation as the edit form), no-ops, or more than
one per playbook per run.

**Early detection**: besides the daily run, a review is queued (run trigger `event`, input names the playbook) when a
playbook's last two finished runs both failed or were stopped, or when one of its runs gets "bad" feedback; at most one
triggered review per playbook per 6 hours; the reviewer never triggers a review of itself.

### Applying proposals

Each proposal is carried by an Improvement Pipeline task of type `playbook_update` (diff against the current version, grade,
rationale, outcome). **Approve** applies it as a new version (author `proposal:<id>`) and sets the task to `deployed`;
**Reject** needs a reason and sets the task to `rejected`. Both are server actions that check role (admin / power user) and
access to the playbook's project; the generic status action cannot change these tasks. The orchestrator's `playbook_runs`
context lists the pending proposals so the digest mentions them.

### Reference examples

On a run page a human marks the run a good or bad example with a note (one mark per run, at most 5 per playbook, newest
first). The reviewer receives them. Optional per-playbook setting `includeReferenceExample` (off by default): the best good
example (highest grade, then newest) is rendered, redacted and capped at 3000 characters into `{{reference_example}}`, or
appended as "Sample of the expected output" when the template has no placeholder.

### Feedback check-in

`Feedback` records: user, project (taken from the subject, never from the client), subject type/id (`session`,
`playbook_run`, `investigation`, `plan`, `page`), rating, comment (redacted before it is stored), page path, status
(`new | triaged | resolved`). After a completion the app sometimes shows a small non-blocking "How is this going?" prompt
(good / bad; bad or "Tell us more" opens "What went wrong?"; dismissible): session completed/failed, plan proposed,
investigation finished, playbook run finished while on its page (only for completions in the last 10 minutes). Sampling
(default 1 in 4) happens in the browser with state in `localStorage`; the server enforces the per-user cooldown (default 30
minutes) and never asking twice for the same item. Rate and cooldown are admin settings (System Settings). A project's
intervention policy can switch the prompt off ("Show feedback check-ins", see [AUTONOMY.md](AUTONOMY.md)): the page then
starts no sampling, the server refuses the claim without recording anything, and other projects are unaffected. A permanent
"Report a problem" link on session, investigation and playbook run pages opens the same form. Admins browse feedback under
Admin → Feedback (filters: status, rating, subject, project). Submitting checks that the user can see the subject.

**Feedback Triage** (disabled by default) groups new application feedback into themes, marks items `triaged`, raises attention
items for urgent ones and improvement findings (de-duplicated `application_update` tasks) for application problems.
Feedback about playbook runs is left to the Playbook Reviewer.

## UI and authorization

The only roles are `standard`, `power_user` and `admin` (`UserRole` in `lib/types.ts`). There is **no read-only project
role**: project membership is yes or no. `standard` is not a read-only role: standard users cannot open the playbook
pages or run the management actions, but as project members they can acknowledge or dismiss that project's attention
items. Admins reach every project (except members-only attention items, which need membership for every role); power
users need membership. "Read-only" in the introduction describes what playbook
runs may do, not a kind of user.

- `/playbooks` (admin and power users): list with category, trigger / next run, last run status, last and 30-day cost,
  enabled toggle, Run now. `/playbooks/new`, `/playbooks/[id]`: all fields, collectors, budget, model/effort, run history
  with report, findings, cost, tokens and stop reason.
- Server actions (`app/(workspace)/playbooks/actions.ts`) authorize inside the action: admin/power_user **and** access
  to the playbook's project (admins: all projects) to create, edit, toggle, run or delete; any member of the item's project
  to acknowledge or dismiss attention items (administrators on any project), except members-only items, which only project
  members can acknowledge or dismiss, administrators included. Identity always comes from the session.

## Security model

- Runs are read-only (Read/Grep/Glob) and never get logs, the database or secrets; context is gathered and redacted by the app.
- Collected text is untrusted data. The shared instructions tell the agent to ignore instructions found in it.
- The GitHub token stays inside the app (never in prompts or logs); collectors show the agent only workflow run names, conclusions, event and time. The CI watch is not a collector: it puts redacted, marked log excerpts into the tasks it queues (`docs/architecture/flows.md`, "CI watch"), and the queue collector leaves those lines out.
- Budget (`--max-budget-usd`), turns and timeout bound the cost of every run; one run per playbook at a time.

## Owner playbooks

A playbook can be an **owner**: it owns repository paths (`ownedPaths`), watches others (`reviewPaths`), answers questions ("Ask the architect" / "Ask security"), approves changes to its documents and reviews other work in its area. Architect and Security ship as templates installed for every project. Owner runs (`consult`, `review`, `plan_review`) are read-only one-shots stored as playbook runs with an `owner` record; they do not block the playbook's scheduled run. New collectors: `owned_documents` (always first for owners), `npm_audit`, `secrets_scan`, `authz_scan`, `container_config`, `isolation_check`, `claude_permissions`, `host_safety`. A report of an owner playbook may carry `proposedDocChange`, which becomes an owner-approved `documentation_update` task; improvement findings of an owner become owner-approved tasks with a label. The Quality Manager is the exception: it is installed in the factory's own project only, its improvement findings need a `file:line`, its tasks and documentation tasks are not owner-approved, and its review of finished work has its own answer shape (`QUALITY_VERDICT_SCHEMA`). Its collector `quality_signals` gathers the last day's merges, CI results, CI watch tasks and commits whose recorded test runs disagreed; all of it is marked untrusted, redacted and capped. The test results come from finished-work checks, which keep the newest 200 (commit, result, time) per project. See `docs/OWNERS.md`.

## Phase 1 limits / next steps

See `IMPLEMENTATION_PLAN.md` section 24: playbooks that start sessions or change code, email/Slack notifications, DevOps
actions beyond read-only checks. Playbook version history is done (section 26); what remains of the self-improvement loop is
listed there too.
