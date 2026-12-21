# Playbooks

Playbooks are reusable agent runbooks for operating and improving an application that is already built. They run on a
schedule (cron, UTC) or on demand, look at the application through **context the app collects for them**, and report
back. A daily orchestrator keeps the human informed. This is phase 1: every playbook is **read-only** and produces a
report, attention items and queued improvement tasks. Nothing starts sessions or changes code.

Playbooks are not part of `SPEC.md`; this document and `IMPLEMENTATION_PLAN.md` section 24 describe them.

## Concepts

**Playbook** (template): id, name, description, category (`orchestrator | monitoring | devops | improvement | feature`),
project, enabled, trigger (`cron` with a 5-field UTC expression, or `manual`), agent (its system prompt is used, with the
playbook's own instructions appended), a prompt template with `{{variables}}`, context collectors, a data window in
hours, a budget (`maxBudgetUsd`, `maxTurns`, `timeoutMinutes`), optional `model` and `effort`, and an optional free-text
input (`requiresInput`, exposed as `{{input}}`).

**PlaybookRun**: trigger (`schedule | manual`), status (`queued | running | completed | failed | stopped_budget |
stopped_timeout`), timestamps, cost, token usage (input / output / cache write / cache read), the structured report, the
error, the Claude session id. History is kept and shown on the playbook page.

**AttentionItem** (the inbox): raised by runs for things a human should look at. Severity `info | warning | critical`,
title, detail, recommendation, link to the run report, status `open | acknowledged | dismissed`. The top navigation shows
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
3. `runClaudeOneShot` (read-only tools, as the project's Unix user, in its checkout) runs with `--max-budget-usd`,
   `--max-turns`, `--model`, `--effort`, a wall-clock timeout, and `--json-schema` for the fixed report shape.
4. The result is validated (`lib/playbooks/schema.ts`) and stored with cost, tokens, session id and stop reason.
5. `lib/playbooks/output.ts` maps findings to side effects.

Report schema: `{ summary, health: ok|degraded|failing, findings: [{ severity, title, detail, recommendation, kind }] }`
with `kind` one of `attention | improvement | info`.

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

Any run that does not complete raises an attention item (the orchestrator's takes the place of its daily digest). Runs
orphaned by a restart are failed at boot.

### Output mapping

- `attention` findings become attention items, de-duplicated by project + title (case-insensitive) while open, across
  all of the project's playbooks: a repeated finding refreshes the open item instead of piling up, and never lowers its
  severity.
- `improvement` findings become queued improvement tasks (the same records the reflection path creates; source session
  `playbook-run:<runId>`), de-duplicated by title against open tasks (queued, testing, approved) of the project. The
  orchestrator's improvement findings are advice about the queue and stay in its report instead of becoming tasks.
- `info` findings stay in the stored report.
- The orchestrator always yields exactly one `Daily digest — YYYY-MM-DD` item: the agent's digest finding when present,
  otherwise a generated one from the summary and health.

## Context collectors

Agents do **not** get access to logs, the database or secrets (those are root-only on purpose). The app gathers context
itself; each collector is failure-isolated (a failure becomes a note in the prompt), redacted (`lib/playbooks/text.ts`:
bearer tokens, secret-looking keys, well-known token shapes, URL credentials, JWTs, private keys), and capped at 6000
characters with a visible truncation marker. The output is available as `{{collector_id}}`.

| Collector | Content |
| --- | --- |
| `app_logs` | warn/error entries of the last N hours from `RF_LOG_DIR` files, de-duplicated by message with counts, first/last seen, most frequent first |
| `sessions` | counts by status, stalled sessions (`hasLiveRuntimeForAppSession`), success rate, branch push outcomes |
| `costs` | Claude spend in the window from the cost ledger, per day, source and playbook |
| `improvement_queue` | open improvement tasks (queued, testing, approved), oldest first, with age |
| `playbook_runs` | latest run of every other playbook of the project and unacknowledged attention items |
| `deployment` | process uptime, Node and Claude CLI versions, scheduler jobs, database/log size, disk usage of the data/code/log roots, the checkout's HEAD (read from `.git` files, no git process), latest GitHub Actions runs of the default branch (read-only, stored connection; skipped without one) |

Other variables: `{{now}}`, `{{project_name}}`, `{{window_hours}}`, `{{input}}`.

### Cost ledger

Spend is recorded as `claude_usage` records: every one-shot run (plans, investigations, reflections, playbooks) books
its cost when it ends, including partial cost of stopped runs; execution sessions book the CLI's cumulative cost per
runtime session. Spend from before the ledger existed is unknown, not zero.

## Scheduling

`lib/cron.ts` is a dependency-free 5-field parser (lists, ranges, steps, month/day names, the classic day-of-month OR
day-of-week rule). All times are UTC regardless of the display timezone. `lib/scheduler.ts` supports `daily_midnight`
and `cron` jobs; each enabled cron playbook is a job `playbook:<id>` (`lib/playbooks/schedule.ts`, synced after every
create/edit/toggle/delete and at startup). A schedule missed during downtime fires once and then jumps to the next
future slot. The lock and next-run bookkeeping and the Claude auto-update job are unchanged.

## The six templates

Seeded once per template for project `p-recursive-factory` (skipped if it does not exist; edits are never overwritten and
deleted templates are not resurrected), all using agent `a-fullstack`. Only the orchestrator is enabled.

1. **Daily Orchestrator** — orchestrator, `0 7 * * *`, about $1. Reads every collector. Acts as the application's
   engineering manager: health, what changed since yesterday, cost trend, stuck sessions, which improvement task to
   approve next, anything unacknowledged from other playbooks. Always one "Daily digest" item.
2. **Log Monitor** — monitoring, every 4 hours, $0.25, `haiku`. Error/warn patterns, new errors since the last run, likely causes.
3. **Cost Monitor** — monitoring, daily, 7-day window. Spend by source, anomalies, budget stops, savings.
4. **Deployment Check** — devops, every 6 hours. Disk/database growth, scheduler health, CI of the default branch,
   Claude CLI drift, configuration problems, anything that would break the next deploy.
5. **Improvement Runbook** — improvement, manual. Takes the oldest approved improvement task and proposes a concrete plan
   (report only).
6. **New Feature Runbook** — feature, manual, with a free-text feature request. Investigates the codebase and returns
   scope, risks, files involved and a plan (report only).

## UI and authorization

- `/playbooks` (admin and power users): list with category, trigger / next run, last run status, last and 30-day cost,
  enabled toggle, Run now. `/playbooks/new`, `/playbooks/[id]`: all fields, collectors, budget, model/effort, run history
  with report, findings, cost, tokens and stop reason.
- Server actions (`app/(workspace)/playbooks/actions.ts`) authorize inside the action: admin/power_user **and** access
  to the playbook's project (admins: all projects) to create, edit, toggle, run or delete; any member of the item's project
  to acknowledge or dismiss attention items. Identity always comes from the session.

## Security model

- Runs are read-only (Read/Grep/Glob) and never get logs, the database or secrets; context is gathered and redacted by the app.
- Collected text is untrusted data. The shared instructions tell the agent to ignore instructions found in it.
- The GitHub token stays inside the app (never in prompts or logs); only workflow run names and conclusions are shown to the agent.
- Budget (`--max-budget-usd`), turns and timeout bound the cost of every run; one run per playbook at a time.

## Phase 1 limits / next steps

See `IMPLEMENTATION_PLAN.md` section 24: playbooks that start sessions or change code, email/Slack notifications, DevOps
actions beyond read-only checks, playbook version history.
