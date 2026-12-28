# Recursive Factory Implementation Plan

<!-- app-written status: start. The app writes this part from its task records at each merge; a change to it is refused. -->
## Status

Written by the app from its task records at each merge (decision 0060); a change to this part is refused. Sections whose every item was done are kept, unchanged, in `docs/records/plan-archive/`.

The app writes the task counts and the open tasks here at the next merge.
<!-- app-written status: end -->

## User Context
- Source of truth is `SPEC.md`.
- Repository contains a functional Next.js implementation plus Mowgli screen mockups under `screens/*.tsx`.
- The screen `.tsx` files are static visual references and must be matched closely while preserving implemented behavior from `SPEC.md`.
- User requested direct implementation from spec without additional discovery questions.

## Technical Stack Summary
- Runtime: Node.js 24 LTS (container base `node:24-trixie-slim`, Debian 13)
- Framework: Next.js 16 (App Router) + React 19 + TypeScript 7 (native compiler)
- Styling: Tailwind CSS 4 (CSS-first `@theme` config in `app/globals.css`)
- Persistence: SQLite via `better-sqlite3` 13 (separate app/test databases, versioned data upgrades); data layer lives in `lib/mock-db.ts` (name is historical)
- Auth: internal credential login + session cookie, plus an internal OAuth 2.0 server (PKCE, refresh rotation); no third-party identity provider
- Access control: route-level role checks and project-scope membership checks in app-layer guards
- Claude integration: Claude CLI `stream-json` runtime sessions (resume, tool permissions) and a project-scoped `claude auth login` PTY terminal (xterm + node-pty)
- Git: real parent/submodule checkout, commit, and push via `lib/git-runtime.ts`; GitHub OAuth app credentials encrypted at rest
- Logging: winston + daily rotation, 14-day retention (`lib/logging`)
- Testing: Vitest 5
- Deployment: Docker image + docker compose; GitHub Actions CI builds the image and runs tests in it

## File Structure Plan
- `app/`
- `app/(auth)/login/page.tsx`
- `app/(workspace)/layout.tsx`
- `app/(workspace)/dashboard/page.tsx`
- `app/(workspace)/projects/page.tsx`
- `app/(workspace)/projects/[projectId]/page.tsx`
- `app/(workspace)/projects/[projectId]/sessions/page.tsx`
- `app/(workspace)/projects/[projectId]/sessions/[sessionId]/page.tsx`
- `app/(workspace)/projects/[projectId]/repositories/page.tsx`
- `app/(workspace)/projects/[projectId]/repositories/[repoId]/page.tsx`
- `app/(workspace)/projects/[projectId]/docs/page.tsx`
- `app/(workspace)/investigations/page.tsx`
- `app/(workspace)/agents/page.tsx`
- `app/(workspace)/improvement-pipeline/page.tsx`
- `app/(workspace)/admin/page.tsx`
- `app/globals.css`
- `components/` (layout, nav, cards, modals, tables, status badges)
- `lib/types.ts`
- `lib/mock-db.ts`
- `lib/auth.ts`
- `lib/access-control.ts`
- `lib/session-sim.ts`

## Implementation Tasks (By User Journey)

### 9) UI Parity Remediation (Mockups -> Implemented App)
- [ ] Create route-to-screen parity matrix (all screens and mock states)
- [x] Add global visual tokens for terminal theme (colors, typography, borders, glow, clip corners)
- [x] Build shared UI primitives for mock-consistent shell/cards/modals/badges
- [x] Refactor workspace layout header/footer to match mock global chrome
- [x] Refactor main navigation and project sub-navigation to mock style and active states
- [x] Update `/login` to match `LoginScreen.tsx` visual structure
- [x] Update `/dashboard` to match `DashboardScreen.tsx` layout and cards
- [x] Update `/projects` to match `ProjectListScreen.tsx` list + modal presentation
- [x] Update `/projects/[projectId]` to match `ProjectOverviewScreen.tsx` layout
- [x] Update `/projects/[projectId]/sessions/new` to match `SessionCreatorScreen.tsx`
- [x] Update `/projects/[projectId]/sessions` to match `ProjectSessionsListScreen.tsx`
- [x] Update `/projects/[projectId]/sessions/[sessionId]` to match `SessionRunnerScreen.tsx` states
- [x] Update `/projects/[projectId]/repositories` to match `RepositoryListScreen.tsx`
- [x] Update `/projects/[projectId]/repositories/[repoId]` to match `ServiceRepositoryDetailScreen.tsx` tabs
- [x] Update `/projects/[projectId]/docs` to match `DocumentationWikiScreen.tsx`
- [x] Update `/investigations` to match `InvestigationViewScreen.tsx` states
- [x] Update `/improvement-pipeline` to match `ImprovementPipelineQueueScreen.tsx` states
- [x] Update `/agents` to match `AgentManagementScreen.tsx` states
- [x] Update `/admin` to match `AdminDashboardScreen.tsx` tabs/modals
- [ ] Add visual regression snapshots (desktop + mobile) for critical screens

### 20) Replace Simulated Features With Real Claude Calls
- [x] Add reusable read-only one-shot Claude runner (`lib/claude/one-shot.ts`): project cwd + Unix identity + auth resolution, read-only tools, timeout, structured logs
- [x] Generate session plans with Claude (`lib/claude/session-plan.ts`): JSON plan schema, tolerant parsing, explicit new-repository proposals, assumptions list
- [x] Persist `planSummary` and `refinement` on sessions; legacy template plans still summarized via `parsePlanSummary`
- [x] Session runner: real plan generation, pending state, error banner with Claude sign-in link on auth failure, refinement prefill after rejection; rejected plan fed back into regeneration
- [x] Hand the approved plan + refinement notes to the execution run (`buildExecutionPrompt`)
- [x] Authorize session-runner server actions inside the action (project access, session/project match, status allow-list) with request lifecycle logs
- [x] Remove the unused template plan generator and sample execution logs from `lib/session-sim.ts`
- [x] Tests for one-shot runner (args, parsing, auth gate, timeout, crash) and session planning (prompt, parsing, formatting, execution prompt, persistence)
- [x] Session reflection via Claude on completed/failed transition (replace `buildReflection()`), feeding real improvement tasks
  - Background job queue (`lib/claude/background-jobs.ts`, concurrency 2, per-key dedupe, restart recovery)
  - Reflection resumes a fork of the execution Claude session (`--resume --fork-session`) for full context
  - One categorized ImprovementTask per improvement (`scaffolding_update` targets the session's agent)
  - `transitionSession()` (`lib/session-lifecycle.ts`) is the single Session End hook entry point; runner shows pending/failed states with retry
- [x] Investigations via Claude searching the project checkout (replace hard-coded `runInvestigation()` results)
  - Persisted `Investigation` records, project selector, background run with auto-refresh, recent list
  - Parent checkout sync before analysis (spec 5.1.2); findings mapped to owning submodule with GitHub blob links
  - Unsafe/absolute paths outside the checkout are dropped; interrupted runs fail on restart
- [ ] Project initialization kickoff chat and generated `CLAUDE.md` / `AGENTS.md` / `implementation_plan.md` via Claude
- [ ] Agent test-suite runs via Claude
- [ ] Pass the agent's system prompt and tool list to execution runs (stream route currently uses defaults)

### 21) Server Action Authorization Hardening
- [x] Move inline server actions into per-route `actions.ts` modules (testable, one place per route)
- [x] Add in-action guards matching each page's render guard: admin (`admin`), agents + improvement pipeline (`power_user`/`admin`), project-scoped actions (project membership), others (signed-in session)
- [x] Stop trusting identity from form fields: project creator, session owner, and GitHub-settings role now come from the session; hidden `userId`/`userRole` inputs removed
- [x] Validate enumerated inputs (user roles, improvement task statuses) and referenced records (agents, tasks, linked sessions/repositories scoped to the project)
- [x] Enforce session status transitions offered by the runner UI (no skipping plan approval, no duplicate terminal transitions)
- [x] Add `runLoggedAction` helper so every server action emits request lifecycle logs (redirect/not-found recorded with status, not as errors)
- [x] Tests that unauthorized callers cannot invoke privileged actions or forge identity (`tests/server-action-auth.test.ts`), verified to fail when guards are removed
- [ ] Rate-limit or audit-log denied privileged actions (optional follow-up)

### 23) Self-Hosting: the factory working on its own repository (2026-12-21)
- [x] Import an existing GitHub repository as a project (no remote created; deleting the project never deletes the remote)
- [x] Persist checkouts on the code volume (`RF_SOURCE_CODE_ROOT` etc. pin deployment paths); `docker:test` isolated from live volumes
- [x] Deployment-wide Claude login via `CLAUDE_CODE_OAUTH_TOKEN` (`claude setup-token`) when a project has no login of its own
- [x] Execution sessions run in Claude Code auto permission mode (admin setting; "manual" restores per-action approval)
- [x] Account security: password change page, admin banner for accounts still on default passwords, seeded accounts hidden from the production login page
- [x] Dashboard: stalled sessions, real pending approvals, recent investigations
- [x] Never overwrite files in a real git checkout (stored AGENTS/CLAUDE templates were replacing the repo's own)
- [x] First self-hosted session (s-1206) replaced the hard-coded uptime tile with a real session success rate
- [x] Session environment: app secrets, `NODE_ENV`, `npm_config_*` and `RF_*` stripped from project processes; agents commit as "Recursive Factory Agent"
- [x] Plans, investigations and reflections use schema-validated output (`claude --json-schema`)
- [x] Branch publishing: completing a session pushes the branch the agent worked on, with the completing user's GitHub connection (agents never hold GitHub credentials). Never the default branch (work committed there moves to `rf/session-<id>`), never forced, explicit GitHub URL, hooks disabled. "Push again" on the session page
- [x] Git hardening: the token is only sent on network commands; hooks, fsmonitor, credential helpers and askpass disabled; authenticated commands refused when the checkout's config reroutes or downgrades traffic or runs programs
- [x] Checkout refresh never loses agent work: uncommitted changes are stashed and unpushed default-branch commits kept on `rf/rescued-*`; no refresh while a session's agent is live
- [ ] Host safety list (agreed to define later): resource limits per session, outbound network policy, GitHub token scope (drop `delete_repo`), per-project vs deployment-wide Claude account
- [ ] Goal after validation: sessions update the live application directly instead of publishing branches for review (needs the safety list, a deploy pipeline with rollback, and a test gate)
- [ ] Improvement tasks queued by s-1206's reflection (agent instructions: pre-flight `git status`, sandbox setup notes)


### 24) Playbooks (phase 1) (2026-12-21)
See `docs/PLAYBOOKS.md`. Not part of `SPEC.md`.
- [x] Data model as generic records: Playbook, PlaybookRun, AttentionItem, Claude cost ledger; validation (cron, budget bounds, collectors, project, agent); guarded `cron_expression` column on `scheduled_jobs` (schema v4)
- [x] Dependency-free UTC 5-field cron parser (`lib/cron.ts`) with tests for rollover, leap day, DOM/DOW rule and invalid input
- [x] Scheduler generalized: one job per enabled cron playbook, edits/toggles/deletes synced, missed runs fire once, auto-update job unchanged
- [x] `runClaudeOneShot`: `--max-budget-usd`, `--model`, `--effort`, token usage, budget/turn/timeout stop reasons, partial cost on failure
- [x] Cost ledger for plans, investigations, reflections, playbook runs and execution sessions
- [x] Collectors: app_logs, sessions, costs, improvement_queue, playbook_runs, deployment (redacted, size-capped, failure-isolated; GitHub Actions skipped without a connection)
- [x] Runner on the background job queue (one run per playbook, global cap of 2), fixed report schema, stop-reason mapping, orphan recovery at boot
- [x] Output mapping: attention items (de-duplicated), improvement tasks (de-duplicated by title), daily digest, failure items
- [x] Inbox: nav badge, dashboard "Needs your attention" panel, acknowledge/dismiss (any project member)
- [x] `/playbooks` list, create and detail/edit pages with run history, report, findings, cost, tokens and stop reason
- [x] Server actions with in-action authorization; tests per role, project access and validation
- [x] Six seeded templates for `p-recursive-factory` (only the orchestrator enabled)
- [x] Verification: typecheck, `npm test`, `npm run build` (no Docker build or deploy from the session; the operator deploys after review)
- [x] Verified against the real CLI after deploy: `--max-budget-usd` exits 1 with subtype `error_max_budget_usd` and partial cost (parsed); the cap is checked between steps, so a run can overshoot it slightly; `--model` / `--effort` and the `usage` block work. First real runs: Deployment Check $0.09, Log Monitor (haiku) $0.005, Daily Orchestrator $0.07
- [x] Fixes from the first real use: inbox items de-duplicate by title across the project's playbooks (the orchestrator re-raised Deployment Check's warning) and never lower severity; the orchestrator's queue advice stays in its digest instead of becoming tasks about tasks; nav labels no longer wrap
- [x] GitHub access tokens encrypted at rest with APP_ENCRYPTION_KEY (schema v5 upgrade encrypts existing plain-text tokens; a token from a rotated key counts as not connected). SESSION_SECRET / APP_ENCRYPTION_KEY moved from docker-compose.yml to `.env`
- [x] Startup check (`scripts/run-data-upgrades.mjs`) accepts schema v4; the session bumped only the app's version, so the second restart crash-looped. A test now keeps the two versions equal
- [ ] Next: playbooks that start sessions or change code automatically (needs the host-safety list from section 23)
- [ ] Next: email / Slack notifications for attention items (in-app only for now)
- [ ] Next: DevOps actions beyond read-only checks (restart, rollback, cleanup)
- [x] Playbook version history: done in section 26

### 26) Playbook self-improvement loop (2026-12-21)
Not part of `SPEC.md`; see `docs/PLAYBOOKS.md` ("The self-improvement loop"). Branch `rf/playbook-self-improvement`, built on `rf/it-510-cli-fixtures`.
- [x] Data schema v6 (`lib/mock-db.ts` and `scripts/run-data-upgrades.mjs`, kept equal by a test): playbook versions (v1 seeded for existing playbooks, runs stamped), feedback settings, `meta` category, `playbook_update` task type, new records
- [x] Playbook versions: snapshot on every config edit, author and note, restore creates a new version, line diff of prompt fields, each run records its version
- [x] Run grades (rubric 1–5 x5, overall, one-line justification, grader), human set/override on the run page
- [x] Objective signals computed in code: finished/stopped/failed, cost share of budget, turns, duration, findings, acknowledged vs dismissed attention items, duplicates, linked feedback
- [x] Proposal grade (impact, evidence, risk, effort, derived priority), priority-sorted pipeline view, outcome check (helped / no change / worse, restore recommendation)
- [x] Collectors `playbook_review` (target selector: all / category / ids; redacted, size-capped) and `feedback`
- [x] Playbook Reviewer template (meta, 06:30 UTC, ~$1, enabled) and Feedback Triage template (meta, 06:00 UTC, disabled); the original six templates unchanged
- [x] Reviewer output: grades for ungraded runs, at most 3 proposals per run, none for a playbook with a pending proposal, none repeating a rejected change; reviews itself and the orchestrator
- [x] Proposals become `playbook_update` Improvement Pipeline tasks with diff and grade; approve applies a new version (`proposal:<id>`), reject records a reason the reviewer sees; nothing applied without a human; orchestrator context lists pending proposals
- [x] Reference examples (good/bad with note, max 5 per playbook, newest first), given to the reviewer; optional per-playbook sample in the prompt (off by default, 3000 characters)
- [x] Feedback check-in: sampled non-blocking prompt (client sampling + localStorage; server-side cooldown and never-twice; admin settings), "Report a problem" links, `Feedback` records with in-action authorization and redacted comments, admin Feedback tab with filters
- [x] Feedback Triage output handling: themes, `triaged` status, urgent attention items, de-duplicated `application_update` tasks; playbook-run feedback left to the reviewer
- [x] Early detection: review queued after two failed/stopped runs in a row or bad feedback on a run, debounced to one per playbook per 6 hours
- [x] Tests: versioning and restore, signals, grade validation, proposal → task → apply/reject, outcome comparison, sampling/cooldown and action authorization, review collector redaction and caps, trigger debounce, seeding, schema-version equality
- [x] Verification: `npm run typecheck`, `npm test`
- [ ] Not done: no production build, Docker build or deploy from this session (the operator deploys after review); the Playbook Reviewer is seeded enabled, so the first real run happens at 06:30 UTC after deploy and its cost/quality is unverified against the real CLI
- [ ] Not done: the `--json-schema` shapes for `grades` / `proposals` / `triage` have still not been accepted or rejected by the real CLI. it-520 added `npm run smoke:reviewer-schemas` (see `docs/PLAYBOOKS.md`), tested with a fake CLI; the session had no Claude login, so no case ran and no fixture is recorded. Exercised with Claude Code 2.1.354: the flags in `--help`, and that `--tools ""` with `--strict-mcp-config` leaves only the structured-output tool (init event). Next: a person (not an agent session) runs it with `-- --record` and commits the two fixtures. A full-size reviewer prompt (a long `value` string may need a higher turn/budget limit) is not covered by it
- [ ] Not done: the feedback prompt's browser behaviour (localStorage, dismiss, text box) is covered by logic tests and server-rendered markup only; no browser test was run
- [x] Next: the outcome check is computed by the app and shown to the reviewer; the reviewer's findings about it are not persisted separately
- [x] Next: "Report a problem" is on session, investigation and playbook run pages only (the form accepts `page` subjects for other pages)
- [ ] Next: auto-applying low-risk proposals (needs the host-safety list from section 23 and a track record of outcome checks)

### 27) Intervention policies and autopilot (2026-12-21)
Not part of `SPEC.md`; see `docs/AUTONOMY.md`. Branch `rf/autonomy-autopilot`, built on `rf/base-for-autonomy`.
- [x] Data schema v7 (`lib/mock-db.ts` and `scripts/run-data-upgrades.mjs`, kept equal by a test): intervention policy per project (existing projects get Balanced, new projects too), autopilot audit, failure counters, decision attention items, session turn state / dispatch fields
- [x] Policy engine (`lib/autonomy/policy.ts`, pure): presets Guided / Balanced / Autonomous with plain-language descriptions, per-rule overrides ("Custom"), gates for plan approval, acceptance, task dispatch, proposals, merge/deploy, spend, escalation, notifications; hard stops applied after overrides; risky-plan detection
- [x] Seeding: Balanced by default; `p-recursive-factory` Balanced with merge and deploy asking
- [x] Decision requests (`lib/autonomy/decisions.ts`): dedupe keys, batching, idempotent in-function-authorized answers that continue the flow, redacted free text, audit list
- [x] Guards: spend (Claude cost ledger) and escalation (consecutive failures per session / playbook / task)
- [x] Agent without a browser: runtime recorder on every Claude manager, background start/resume (`lib/claude/background-runtime.ts`), the stream route attaches to a live process
- [x] Finished-work detection: inspect the checkout as the project user (branch, commits ahead, clean, typecheck + tests), apply `session_acceptance`, plain-language decision for an agent question or blocker
- [x] Interrupted-session recovery at boot (~30 s after) and every 5 minutes, with the escalation limit and a decision when it cannot resume
- [x] Task dispatcher every 30 minutes and after acceptance: grouping, brief, plan, plan gate, one executing session per project, tasks testing/deployed
- [x] Playbook proposals routed through `playbook_proposal_apply` (never auto for budget or schedule increases)
- [x] UI: project "Autonomy" tab (preset cards, rule table, preview), dashboard "Needs your decision" before "For your information", "Autopilot activity" on the project page; non-members/standard users' policy changes become decisions
- [x] Tests: policy per preset and override, hard stops, risky plans, finished-work detection with mocked checkout, dispatcher grouping and one-session rule, decisions (create, answer, idempotence, authorization), guards, recovery and the background runtime with a fake process, proposals, action authorization, seeding, schema equality
- [x] Verification: `npm run typecheck`, `npm test`, `npm run build` (no Docker build or deploy from the session; the operator deploys after review)
- [ ] Not done: nothing here was run against the real `claude` CLI (no login inside a session): plan generation by the dispatcher, background start/resume, the restart message and the agent-question detection are covered with fakes only
- [ ] Not done: in manual permission mode an agent that asks for a tool permission with no browser attached just waits; the autopilot does not raise a decision for it
- [x] The policy's "feedback check-ins" switch turns the check-in prompt off for its project (server claim and page render); "Report a problem" stays
- [ ] Not done: merge and deploy are recorded in the audit list only; decisions are in-app only (no email/Slack); the spend guard checks dispatches, not resumes or plan generation
- [ ] Not done: finished-work checks need `typecheck` and `test` npm scripts in the project; without them the app asks. Per-project check commands are a follow-up
- [ ] Not done: deleting a project does not remove its policy, audit and counter records
- [ ] Next: the default Balanced limits ($20/day, $200/month, 3 failures) are guesses; confirm them after watching real spend


### 28) Parallel sessions (2026-12-21)
Not part of `SPEC.md`; see `docs/PARALLEL_SESSIONS.md`. Branch `rf/parallel-sessions`, built on `rf/base-for-parallel`. Priority order: settings and worktrees, then the dispatcher, then integration.

Settings and caps
- [x] Data schema v8 (`lib/mock-db.ts` and `scripts/run-data-upgrades.mjs`, kept equal by a test): `maxParallelSessions` per project (default 2, `p-recursive-factory` seeded 3), admin `globalMaxParallelSessions` (4), `backgroundJobCap` (2), `planLaneSize` (1); session fields `worktreePath`, `baseBranch`, `integrationState`
- [x] Validation and clamping (integers >= 1; project value clamped to the global cap at dispatch time)
- [x] "Parallel sessions" panel next to the Autonomy panel (numeric input, plain-language note), global cap and background-job cap on the admin page
- [x] Background job cap read from the admin setting; separate lane for plan proposals so dispatched plans never wait behind long playbook runs

Worktrees
- [x] `lib/git-worktrees.ts`: create (idempotent, from the freshly fetched default or base branch), per-worktree `npm ci --prefer-offline`, remove with rescue branch for uncommitted work, boot reconcile
- [x] Session working directory = its worktree (stream route, background runtime, finished-work checks); the prompt names the worktree's branch
- [x] Mark Completed's branch push runs in the session's worktree; the plan-time refresh never moves a worktree
- [x] Interrupted-session recovery resumes in the session's own worktree (recreated from the pushed or rescued branch when missing)
- [x] Cleanup when a session is accepted or failed and its branch is pushed; reconcile at boot

Dispatch
- [x] Area predictor (`lib/dispatch/areas.ts`): paths in task text and reflections, keyword-to-directory map, unknown = exclusive
- [x] Dispatcher starts up to min(project limit, global capacity) sessions; batches with overlapping areas never run together, waiting reason recorded
- [x] Project page: sessions running vs the limit, waiting batches with the reason, integration branch state

Integration
- [x] `lib/integration.ts`: serialized worker in a dedicated worktree, `rf/integration` recreated from the default branch when empty or stale, merge in acceptance order, typecheck and tests after each merge
- [x] Conflict or failing tests: abort the merge and resume the session in its worktree with an update message; capped retries, then an attention item
- [x] `merge_to_default_branch` stays governed by the policy: "rf/integration ready" is surfaced, never auto-merged for "ask"

Docs and tests
- [x] `docs/PARALLEL_SESSIONS.md`; AGENTS.md, `docs/AUTONOMY.md`, `docs/PLAYBOOKS.md` updated where they assume one shared checkout
- [x] Tests: settings and caps, worktree lifecycle with real git, refresh never touching another worktree, commands in the worktree, dispatcher concurrency and area separation, integration order and conflict hand-back, recovery in the worktree, schema-version equality

Remaining (nothing in sections 1-3 of the brief was dropped; these are what was not done or not verified)
- [ ] Not verified with the real thing: no real Claude run, no real GitHub fetch/push and no real `npm ci` (tests use real git against local repositories, fake runners for npm and fake processes for Claude). The first real parallel run will show how long `npm ci --prefer-offline` takes per worktree and how much disk the `node_modules` copies use
- [ ] Not done: no production build, Docker build or deploy from this session (the operator deploys after review)
- [ ] Decision for the user: the project limit governs what the autopilot starts; a person starting an approved session from the browser is not blocked (it counts as running for everything else)
- [ ] Decision for the user: integration runs only for projects whose limit is above 1 (nothing to combine with a limit of one); tests run once per merge, which costs minutes on every acceptance
- [ ] Decision for the user: the retry cap for hand-backs is 3 (`MAX_INTEGRATION_RETRIES`); tasks with no recognisable area run exclusively
- [ ] Known limit: a squash merge of `rf/integration` into the default branch leaves the old commits unmerged on it, and pushing a recreated `rf/integration` over an old remote one is not a fast-forward (never forced): delete the remote branch then
- [ ] Known limit: area prediction is heuristic (paths, keyword map); two tasks that touch the same code without naming it can still run together and meet at integration
- [ ] Known limit: a failed session's worktree is removed after a rescue commit even if its branch was never pushed (the branch itself stays in the shared checkout); deleting a project does not remove its worktrees
- [ ] Next: show the integration state and waiting reason on the session page, and a "retry integration" button after an escalation


### 29) Agent host (2026-12-21)
Not part of `SPEC.md`; see `docs/AGENT_HOST.md`. Branch `rf/agent-host`, built on `rf/base-for-lanes`. Order: A (host, client, stream, web-restart survival), B (pause/resume, drain), C (deploy scripts, health).

Phase A: host, client, stream
- [x] Protocol (`lib/agent-host/protocol.ts`): versioned JSON lines, request ids, typed ops (hello, start, send, permission, interrupt, stop, pause, resume, status, subscribe, unsubscribe, drain, undrain), stream framer (partial lines, size limit, malformed / unknown-version frames rejected)
- [x] Host core (`lib/agent-host/host.ts`, `scripts/agent-host.mjs`): root-only socket (dir 0700, socket 0600, verified at start), spawns Claude as the project user in the session worktree with `withProjectEnv`, persists every output line and event with monotonic offsets, tracks state (starting, running, idle, paused, exited) and cost, state file on the data volume
- [x] Client (`lib/agent-host/client.ts`): connect, timeouts, backoff, typed errors (`HostUnreachable`, `ProtocolMismatch`), subscribe from an offset
- [x] App rewired: session start, follow-ups, permission answers, Mark Completed and the stream route go through the host; the in-process manager is a host-backed link; stream route replays from an offset (SSE `id` / `Last-Event-ID`) and then tails
- [x] "Agent host unreachable" state in the stream and the session screen; autopilot recovery treats an unreachable host as retryable with backoff
- [x] Compose service `agent-host` (same image, shared data/code/homes/run volumes, no app secrets), entrypoint role, app startup never signals host-owned children
- [x] Tests: protocol, framer, socket permissions, start/send/subscribe/replay with a mock CLI, web-restart survival, host unreachable

Phase B: pause, resume, drain
- [x] `pause` at a turn boundary (interrupt after a timeout), Claude session id and state recorded, process stopped
- [x] `resume` with `claude --resume <id>` in the same worktree and a short continuation message; the execution prompt is never re-sent
- [x] `drain`: refuse new work, pause everything, persist the pause set; app orchestrator (`lib/agent-host/update.ts`) resumes when the host is back; admin action "Update agent host", CLI `scripts/agent-host-ctl.mjs`
- [x] Section 27 recovery does not resume conversations the host owns (running or paused)
- [x] Tests: turn boundary, interrupt after timeout, resume without the execution prompt, drain-and-update with a host restart, no double resume, pause state across a host crash

Phase C: deploy and health
- [x] `scripts/deploy-web.sh` and `scripts/deploy-agent-host.sh` (operator only)
- [x] Deployment collector and Deployment Check playbook report host version, protocol, uptime, running / paused counts, socket reachability; admin deployment UI shows it
- [x] Data schema v10 (`lib/mock-db.ts` and `scripts/run-data-upgrades.mjs`, kept equal by a test): runtime session columns `host_owned`, `host_state`, `host_last_offset`, `paused_at` (the Claude session id column already existed), additive and idempotent, with a migration test
- [x] `docs/AGENT_HOST.md`; `docs/AUTONOMY.md`, `docs/PARALLEL_SESSIONS.md`, `AGENTS.md` updated

Remaining (what was not done or not verified)
- [ ] Not verified with the real thing: no real Claude CLI ran (no login in a session). The `interrupt` control request (`{"type":"control_request","request":{"subtype":"interrupt"}}`) is the one the Claude SDK uses but was not tried against the CLI; if it is ignored, `pause` falls back to stopping the process after the grace period (the running turn is lost, the conversation resumes from its last saved state)
- [ ] Not verified: the compose service, the entrypoint role, the healthcheck and both deploy scripts were never run against a real Docker stack (agents cannot; the operator runs them). Project user creation inside the host container and the `rf_run` volume's permissions (the host's start check refuses a wrong mode or owner) are untested in Docker
- [ ] Not verified: the check that a non-root project user cannot connect to the socket runs only when the test suite runs as root (`it.skipIf(!root)`); here the mode/owner checks stand in for it
- [ ] Not done: no production build (`npm run build`), Docker build or deploy from this session (the operator deploys after review)
- [ ] Decision for the user: the "Update agent host" button only drains (pauses every conversation); the host cannot restart its own container, so the operator runs `scripts/deploy-agent-host.sh` (the conversations resume by themselves once a host is up and not draining)
- [x] The host and its control tool are bundled at image build (`scripts/build-agent-host.mjs`, Rolldown) into `dist/agent-host.js` and `dist/agent-host-ctl.js` and run with plain `node`; the type-stripping flags and loader are gone. Not verified in Docker; the first rollout is `deploy-web.sh`, then `deploy-agent-host.sh`
- [ ] Known limit: the host does not use the database: the app records everything from the host's event stream (at-least-once, idempotent), so the app's records lag while the app is down and catch up from the stored cursor
- [ ] Known limit: the host's own crash loses running conversations' processes (state `exited`, reason `host_restarted`); section 27 recovery resumes those sessions through the host
- [ ] Known limit: a conversation paused for a drain is resumed only if its session is still `executing`; otherwise it is stopped
- [ ] Known limit: the 30-minute idle expiry now stops the idle process through the host (best effort; an unreachable host keeps it until the next maintenance pass)
- [x] Replay of long conversations: `events.ndjson` has a checked byte-offset index (`events.idx`), the host replays in pages, and the chat opens on the latest 1000 events with "Load earlier messages" (`docs/AGENT_HOST.md`)
- [x] Paused/resuming notice on the project and session pages, and an alert (attention item) when conversations stay paused longer than 5 minutes (it-554)
- [ ] Next: show the host health on the project and session pages beyond the stream banner

### 30) Owner playbooks (2026-12-21)
Not part of `SPEC.md`; see `docs/OWNERS.md`. Branch `rf/owner-playbooks`, built on `rf/base-for-lanes`. Order: ownership and data, consult, templates, review gate, audits and installation, docs.

Ownership and data
- [x] `ownedPaths` / `reviewPaths` / `owner` on playbooks; CODEOWNERS-style matcher (`lib/playbooks/ownership.ts`: `*`, `**`, `?`, normalised repo-relative paths, `..`, absolute and empty patterns refused), `findOwnersForPaths`, overlap detection
- [x] Validation at intake, edit and approve (shared `validatePlaybookInput` + project-level overlap check); overlapping `ownedPaths` refused, `reviewPaths` may overlap; form fields on the playbook page
- [x] Data schema v9 in `lib/mock-db.ts` and `scripts/run-data-upgrades.mjs` (kept equal by the existing test). Shape-only: all new fields optional; the upgrade step is self-contained (`applyUpgradeToV9`) so a renumber after merging with the agent-host session's bump is trivial
- [x] New task type `documentation_update` with `ownerApproved`, `ownerPlaybookId`, `labels`, `docChange`; policy presets carry a rule for it

Consult
- [x] `owned_documents` collector (redacted, capped, first); consult run kind; structured answer (answer, sources, confidence, proposedDocChange); proposed paths outside `ownedPaths` dropped and recorded
- [x] `askOwner` (structured, awaited, access-checked) and `startConsult` (background) in `lib/playbooks/consult.ts`; proposed change becomes an owner-approved documentation task; dispatcher runs it without asking unless a hard stop applies
- [x] Project page: Ask the architect / Ask security, answers with sources and confidence, owner decisions

Templates and agent instructions
- [x] Architect and Security templates (`lib/playbooks/owner-templates.ts`), bootstrap from the code through a documentation task
- [x] Session execution prompt and `AGENTS.md` tell agents to read owner documents and that owned documents need the owner's approval

Review gate
- [x] `lib/playbooks/owner-review.ts` hooked into finished-work detection: sequential reviews, all must approve; `request_changes` hands back to the session, `escalate` is a plain-language decision, unavailable review escalates
- [x] Plan review for risky plans; under Balanced the owners' approval replaces asking; hard stops always reach the user with the owners' summary and recommendation
- [x] Policy-diff classifier (documents and policy rules): weakening is escalated even when approved, tightening passes; host safety list / policy engine changes are hard stops
- [x] Every owner decision in the audit list and the owner's run history

Audits and installation
- [x] Collectors `npm_audit`, `secrets_scan`, `authz_scan`, `container_config`, `isolation_check`, `claude_permissions`, `host_safety`; secrets reported as presence/length/age only; test plants secrets and asserts none reach any output
- [x] Security daily audit (03:30 UTC, Haiku) and Architect weekly check (Mon 05:00 UTC); findings become owner-approved, `security`/`architecture`-labelled tasks; accepted security changes recorded in the change log by a documentation task
- [x] Installed for new projects (schedules enabled) and for existing ones at start-up (disabled, consultable); idempotent, no clobbering

Tests and docs
- [x] `tests/owners-ownership|consult|review|security.test.ts`; `docs/OWNERS.md`, `docs/PLAYBOOKS.md`, `docs/AUTONOMY.md`, `AGENTS.md`
- [x] `npm run typecheck`, `npm test`

Remaining
- [ ] Not verified with the real `claude` CLI (no login in a session): the consult / verdict `--json-schema` shapes, a real read-only investigation and the Haiku audit cost are exercised with fakes only
- [ ] Not done: the integration step (section 28) does not run its own owner review; owners review at finished-work detection, so work that conflicts at integration is reviewed again only after the agent's update turn
- [ ] Not done: an accept by a person (decision answer) does not record the security change log entry; only automatic acceptance does
- [x] The dispatcher and manual planner call `askOwner` before planning (it-546), with budget and failure limits (`lib/playbooks/plan-owners.ts`)
- [x] Owner `request_changes` on a plan re-plans up to `RF_MAX_PLAN_REVISIONS`; objectors, hard stops and unavailable owners keep the user in the loop (it-561)
- [x] Plans and session worktrees start from the same commit (`resolveSessionBase`, it-556: already in place, parity test added)
- [ ] Not done: the Architect weekly check sees recent work through the `sessions` collector only (no merge/commit log collector); the `npm audit` collector needs network from the app container
- [ ] Not done: the container check reads the repository's compose file, not the live container; Claude Code permission settings are read from the repository's `.claude/settings*.json`, not from the project users' homes
- [ ] Known limit: `request_changes` hand-backs count against the policy's failure limit, then a person is asked; ownership of a path by one playbook is exclusive per project but `reviewPaths` of the templates are fixed defaults (editable per project)
- [x] Schema numbering: the agent-host session took v10 (`applyUpgradeToV10`) after this merge; this session keeps v9
- [ ] Not done: no production build, Docker build or deploy from this session

### 31) Event-driven dispatch (2026-12-21)
Not part of `SPEC.md`; see `docs/AUTONOMY.md` and `docs/PARALLEL_SESSIONS.md`. Branch `rf/event-dispatch`.

- [x] Data schema v11: task holds and one-time spend approval, `baseCommit` on sessions, stuck rejected sessions closed
- [x] A rejected plan closes its session and returns its tasks (held 24 hours); budget answers keep or start the work
- [x] Hard stops and plan risk ignore clearly negated or protective mentions
- [x] New work and plans start from the latest accepted code (`rf/integration` when ahead)
- [x] Dispatch on events (debounced, one pass per project) with an adaptive fallback check; usage-limit waits and backoff
- [x] "Check the queue now" and the dispatcher status on the project page
- [x] Docs

Remaining (what was not done or not verified)
- [ ] Not verified with the real thing: no real Claude call ran. The wording of usage-limit errors in `lib/dispatch/usage-limit.ts` is assumed; unrecognised ones count as ordinary failures with backoff
- [ ] Not done: no production build, Docker build or deploy from this session; the project page was checked by rendering in tests, not in a browser
- [ ] Known limit: hard-stop reading is rule-based and errs towards asking; a plan that quotes an agent-requested phrase ("cannot proceed without") still asks
- [ ] Known limit: a usage limit that ends an agent's turn inside a running session is not detected by the dispatcher (only failed plans, starts and failed sessions)
- [ ] Known limit: answering a decision that starts work waits for a pass of the same project that is already planning
- [ ] Known limit (unchanged): if the work of an approved "Start work on queued improvements" question fails to plan, the same question is not asked again

### 33b) Owner documents (2026-12-22)
Documentation only; see `docs/OWNERS.md`. Branch `rf/owner-docs`.

- [x] it-562, it-575, it-566, it-578: the Architect's and Security owner's starting documents (`docs/architecture/**`, `docs/decisions/**`, `docs/security/**`), written from the code

Remaining
- [ ] Not verified on the live host or with the real `claude` CLI: statements describe the repository's code only

## 33. Workflows

Playbook workflows: ordered, dependent steps across playbooks, owners and sessions, each run with an owner and one shared thread. See `docs/WORKFLOWS.md`.

- [x] Model: definitions, validation, versioned per-project copies, data schema v12
- [x] Thread: ordered, redacted, capped messages per run
- [x] Engine: dependencies, joins, hand-back loops, retry limit, owner escalation, budget, cancel
- [x] Resume and triggers (cron, event, finding, completion, manual)
- [x] Daily cycle template
- [x] Change delivery on the engine, with parity tests and in-flight upgrade
- [x] Other templates: feedback to work, release, incident, new feature, process improvement
- [x] Live change counter, SSE stream, Workflows pages
- [x] Animated workflow view and dashboard overview
- [x] Editing: enable/disable, limits, admin graph edits, loosening as a user decision
- [x] Docs and final verification

Not done or not verified:

- [ ] Run the workflows with real Claude (sessions have no Claude login; all tests use fakes)
- [ ] Check the pages and the animation in a browser (only unit and markup tests and a production build)
- [ ] Build the Docker image and deploy (operator)
- [ ] New feature: split the design into dependent tasks and start the release
- [ ] Process improvement: verify, close and reopen proposals
- [ ] Deliver a run's final report to the Daily Orchestrator
- [ ] Team Manager and Quality Manager steps (added by their own work; slots today)
- [ ] Cancel also stops the run's session and playbook runs
- [ ] Prune or index old runs and thread messages

## Improvement tasks from s-1251: owner notes and shared-log conflicts

- [x] it-670: owner review text is cut between sentences with a visible marker, one reason may be 2,000 characters and a task keeps 36 owner notes (`truncateAtSentence`, `tests/owner-notes-truncation.test.ts`). The s-1251 cut is assumed to be the old 600-character limit; not reproduced from that run
- [x] it-675: integration keeps both sides' additions to `docs/security/change-log.md` and this file; anything else goes back to the session, except that this repository now union-merges both files in git itself, so the app's rule acts only in projects without those attributes (`lib/integration-additions.ts`, `tests/integration-branch.test.ts`, real git, skipped as root). Not live until the operator redeploys the web app
- [ ] it-653: non-root app user and published port. Proposal only (`docs/proposals/non-root-app.md`): a person and the Security owner decide; the port is the operator's change
- [ ] it-671: unprivileged user for the Claude update and npm audit. Task plan only (`docs/proposals/maintenance-user.md`): someone has to queue it

## Improvement tasks from s-1287: integration conflicts, reflection cost, queue triage

- [x] it-646 / it-650: the conflict log entry names the session, branches and files (playbook log summaries pass a restricted subset), worktree sessions merge `rf/integration` before reporting done, and `run-data-upgrades.mjs` shares the schema dispatch area. The merge step is a written rule only
- [x] it-647: reflection at most once per session, on `sonnet` with a 0.50 USD cap, skipped under 0.25 USD of session work; the cost summary compares it with the tasks reflections filed. Not tried in a real Claude run
- [x] it-672: duplicates merge before dispatch; likely already-fixed tasks wait for a person (`close_task`). Matching is by words and files, without a model call
- [x] Owner notes: every task status change requires membership of the task's project
- [ ] A person: merge `rf/integration` into main once it is clean and deploy; compare real reflection cost and accepted tasks before and after

## Improvement tasks it-674, it-678, it-679, it-683 (s-1303)

- [x] it-674: send-back messages name the `rf/integration` commit and, for conflicts, the files as of that commit; the completion check also refuses grafts, shallow checkouts, replace refs and a missing saved commit (`lib/integration-handback.ts`, `tests/integration-handback.test.ts`)
- [x] it-678: an operator check runs the Claude auto-update once in the deployed container and confirms the npm prefix (`scripts/maintenance-check.mjs`, README, `tests/maintenance-check.test.ts`)
- [x] it-679, it-683: queued tasks that look already done get a verify-first note from deployed tasks, ticked plan entries and commit subjects; nothing is closed or skipped (`lib/autonomy/prior-work.ts`, `tests/prior-work.test.ts`). Closing without a session needs a person's written confirmation, as a separate change
- [ ] A person: after deploying, run `docker compose exec app node dist/maintenance-check.js`
## Application update it-712 (s-1322): GitHub CI watch

- [x] it-712: scheduled read-only CI watch of `rf/integration` and the default branch, one deduplicated fix task per failing test set with marked excerpts, result on the project page, deployment collector reads both branches (`lib/ci-watch/`, `lib/untrusted-text.ts`, `tests/ci-watch*.test.*`)
- [ ] it-712, for a person: after deploy, check the watch against real GitHub (nothing was tried against it), including that the log redirect host is one `lib/github.ts` allows

## Application update it-697 (s-1328): held-back protected files

- [x] it-697: review pushes leave out `.github/**` and CODEOWNERS changes, a person is asked to apply them, and the worktree is kept until the default branch has them (`lib/git-protected-paths.ts`, `lib/held-files-decision.ts`, `tests/git-protected-push.test.ts`, `tests/held-files.test.ts`). Not tried against real GitHub
- [ ] it-697, for a person: after deploy, re-run `scripts/check-git-token-isolation.mjs` (not run) and confirm GitHub accepts the first real filtered push
## Application update it-713 (s-1323): UX Designer owner

- [x] it-713: UX Designer owner (`docs/design/**`, weekly check, UX review step, data schema v17, mockup hard stop, route-path plan routing; `tests/ux-designer-owner.test.ts`, `tests/ux-designer-workflow.test.ts`, `docs/decisions/0021-ux-designer-owner.md`). Tested with fakes only
- [ ] it-713, later: the owner's first real run proposes `docs/design/**` (needs a real Claude call); visual checks of rendered pages and the joint owners' review are separate tasks

## Application update it-730 (s-1349): derived-commit records survive a restart

- [x] it-730: derived review-commit records are kept in the app database and the mirror refs are rebuilt from them before a review push is compared (`lib/git-derived-records.ts`, `tests/git-protected-push.test.ts`, `tests/git-derived-records.test.ts`)
- [ ] it-730, for a person: after deploy, confirm the token isolation check passed (`scripts/check-git-token-isolation.mjs`) and that GitHub accepts a real filtered push; a branch whose tip is already an unrecorded derived commit may need one more "ours" merge
## Application update it-714 (s-1330): Owners' joint review

- [x] it-714: owners' chat record, storage (data schema v19) and members-only panel on the project page
- [x] it-714: ask-before-start tasks, owners' review notes in the brief, dispute decision
- [x] it-714: joint review, reply and chair owner calls; `owners-review` workflow (ships switched off), limits in code
- [x] it-714: tests with fakes, documents and security records
- [ ] it-714, for a person: run `npm run smoke:reviewer-schemas`; only after it passes switch the workflow on, then read the first run's output
## Application updates it-534, it-535, it-536, it-617 (s-1346): live lists, deletion cleanup, GitHub disconnect, planning in the background

- [x] it-534: open pages refetch when sessions, decisions, attention items or runs change (`tests/change-counters.test.ts`, `tests/live-refresh.test.tsx`; not checked in a browser)
- [x] it-617: manual plan proposals run as background jobs in the plan lane (`tests/plan-job.test.ts`; no real Claude planning run)
- [x] it-535: deleting a project removes its server artifacts (`tests/project-cleanup.test.ts`, fake users and groups)
- [ ] it-535, person: after deploy, delete a throwaway project and check as root that its user, group and home are gone, and a kept code folder is root 0700
- [x] it-536: a user can disconnect their own GitHub accounts (`tests/github-disconnect.test.tsx`, fake `fetch`)
- [ ] it-536, person: after deploy, disconnect a throwaway GitHub connection and check at GitHub that the token was revoked
## Application updates it-738, it-742, it-743, it-745 (s-1373): screen states and error messages

- [x] it-738: the route error and loading screens and the auto-verified note use theme colours and square corners (`tests/workspace-screen-states.test.tsx`; not checked in a browser)
- [x] it-742: the sessions list shows an empty message, with different text when a filter matches nothing
- [x] it-743: the autonomy rule table scrolls sideways (markup only)
- [ ] it-743, person: check on a phone-sized screen that the autonomy rule table scrolls and the page does not
- [x] it-745: the pipeline, playbook and Admin pages show fixed sentences for error codes (`lib/error-messages.ts`, `tests/error-messages.test.tsx`)
- [ ] it-745, follow-up: the same for Workflows ("Not done:"), Dashboard `decisionError`, project page `ask_…` and the playbook pages' `toast`

## Application updates it-525, it-704, it-765 (s-1375): permission waits, related work, approval record

- [x] it-765: the execution prompt always says whether a person approved the plan (`tests/plan-conditions.test.ts`; wording only, not tried with a real model)
- [x] it-704: planner, builder and follow-up prompts list other in-flight sessions (ids, planned file paths) and recent commit ids, no titles or subjects (`lib/related-work.ts`, `tests/related-work.test.ts`; not tried with a real model)
- [x] it-525: a tool permission with no browser attached raises an owner-only, Deny-only decision (`lib/claude/permission-requests.ts`, `tests/tool-permission-decision.test.ts`; data schema 23; fakes only)
- [ ] it-525, person: in `manual` mode with the real CLI, confirm whether it sends `permission_request` or a `control_request` of subtype `can_use_tool`, and which reply it accepts
## Application update it-726 (s-1345): Quality Manager owner

- [x] it-726 safety tests first: evidence filter, send-back rule, unreadable changes, no plan approval, no stop clearance (fakes only)
- [x] it-726: `quality-manager-owner` template, factory-only installation and schedule, upgrade of saved workflows
- [x] it-726: evidence-only review verdict, finished-work routing and the "Quality review" step
- [x] it-726: release review beside the QA journeys slot, quality signals collector, rerun records, daily run tasks
- [x] it-726: documents, decision record, security change log, unanchored review pass
- [ ] it-726, person: make one real Quality Manager review and daily run after deploy (no real Claude call was made)
## Application update it-751 (s-1371): real-git integration tests in CI

- [x] it-751: `tests/integration-branch.test.ts` no longer skips any group as root (the fixtures belong to the project's user and test git runs as that user); run as the normal user only, including once with the root branch forced on
- [ ] it-751, person: run the file as root and check that nothing is skipped and all tests pass (`bash scripts/ci-local.sh`, or `gh workflow run CI --ref <branch>`); not run as root in the session
- [ ] it-751, follow-up: the same for `tests/integration-handback.test.ts`, `tests/git-worktrees.test.ts`, `tests/session-workspace.test.ts` and the other real-git files that skip as root (`grep -n 'skipIf(process.getuid' tests/*.ts`)

## Application updates it-740, it-741 (s-1376): focus ring and disabled buttons

- [x] it-740: keyboard focus on `rf-input` and every `rf-button-*` style shows a 2px offset accent ring
- [x] it-741: every `rf-button-*` style has a disabled look (faded, not-allowed pointer, no hover change)
- [ ] it-740/it-741, person: in a browser, tab through a form and a delete dialog, and hover the disabled buttons

## Application update it-583 (s-1396): no development dependencies in the shipped image

- [x] it-583: the Dockerfile prunes development dependencies from the image the app and agent host run; a `test` stage keeps them, and `npm run docker:test` rebuilds it (`tests/dockerfile-stages.test.ts`)
- [x] it-583: `scripts/ci-local.sh` lints and tests in the test image and checks that the shipped image loads its native modules and serves `/login` (`tests/ci-workflow.test.ts`)
- [ ] it-583, person: apply the held `.github/workflows/ci.yml` change by hand, with the merge (until then a GitHub CI run fails, because the image it builds is the shipped one, with no lint or test tools; use `bash scripts/ci-local.sh`)
- [ ] it-583, person: run `bash scripts/ci-local.sh` and `docker compose run --rm --build test`, then deploy with `scripts/deploy-web.sh` and `scripts/deploy-agent-host.sh`

## Application update it-785 (s-1413): host updater, report-only form

- [x] it-785: `scripts/host-updater.sh` and `scripts/host-updater-state.mjs` report whether a newer version waits; no build, fetch, backup, main-move or deploy code (`tests/host-updater.test.ts`, `tests/host-updater-state.test.ts`)
- [x] it-785: "Server Updates" on the factory's project page reads the report from a read-only mount (`lib/host-updater/status.ts`, `tests/host-updater-status.test.tsx`)
- [ ] it-785 (operator): deploy the web app, install the script, config and 15-minute timer and record the deployed commit (`docs/HOST_UPDATER.md`); not run from a session
- [ ] it-785 (needs a person): unattended deploy and moving `main` are not built and not accepted (`docs/decisions/0035-host-updater-report-only.md`)
## Application update it-805 (s-1420): CI watch and a job log that answers 404

- [ ] it-805, person: not built. Stopping the retry is a weakening that no person has accepted; CI watch still retries. To build it, a person records an acceptance, then it is planned again.

## Application update it-725: Team Manager (s-1410)

- [x] Team Manager playbook for p-recursive-factory, every 30 minutes and in the daily cycle (data schema v27)
- [x] Stuck-work detection, the closed and capped operation list, gates per accepted choice
- [x] Improvement and policy backlog, digest section, workflow owner of change delivery and incident
- [ ] A person watches the first scheduled runs with a real Claude call (not done in the session)
## Application update it-778 (s-1384): CI runs GitHub did not start

- [x] it-778: a red run whose failed jobs have no steps and GitHub's "not started" note is labelled "CI did not run" next to the red state, and the older failure behind it is still reported; red state and task queueing unchanged (`lib/ci-watch/`, `tests/ci-watch*.test.*`)
- [ ] it-778, for a person: after deploy, check against real GitHub the step list of a never-started job, the annotation endpoint for its job id, and the token permission it needs

## Application update it-806 (s-1417): the agent host on its own network

- [x] it-806: `agent-host` is on its own Docker network and both deploy scripts run `scripts/check-agent-host-network.sh` (`tests/agent-host-network.test.ts`); the path to the app is reduced and still open (threat model Known gap 58)
- [ ] it-806, person: run `bash scripts/deploy-agent-host.sh`, then `bash scripts/deploy-web.sh`, confirm every network check line passes, and record the result in threat-model Known gap 58 and the security change log
## Application update it-776 (s-1389): developer profile, Part A

- [x] it-776 Part A: a versioned developer profile per project (`lib/developer-profile.ts`, data schema 26), its screen `/playbooks/developer-profile`, its section in the plan and execution prompts, and the finished-work check (`tests/developer-profile*.test.ts`)
- [ ] it-776 Part B, own task: the developer review (daily), its proposals and the screen that shows and answers them, promotion from report to enforce, and who judges a false positive. Its proposals must not reach a prompt until they pass the owners' instruction gate and a person accepts them (condition of dec-7f74eaba5dec); it must not call `saveDeveloperProfile` on its own
- [ ] it-776 Part C, own task: seed the profile of p-recursive-factory, every rule in report mode, unmatched files enforce. It must list every tracked file type (notes below) so it cannot block its own work

Notes for Part C. Measured with `git ls-files` at 00e5dc7 on 2026-12-23, counted by extension, or by name where there is none:
TypeScript `*.ts` 437, `*.tsx` 103, `*.mts` 1; JavaScript `*.mjs` 16 (list `*.js` and `*.cjs` too; none tracked); Markdown `*.md` 67; JSON `*.json` 6; YAML `*.yml` 2 (list `*.yaml` too); shell `*.sh` 4; CSS `*.css` 1; `Dockerfile`; text `*.txt` 4; images `*.jpg` 4; `.env.example`, `.gitignore`, `.gitattributes`, `.dockerignore`, `LICENSE`, `claude` (the fixture `tests/fixtures/bin/claude`). No SQL or HTML file is tracked. Count again before seeding.
The word check refuses some rules the request lists ("logs through getLogger", "Database access only through better-sqlite3"): reword them or leave them to the owners' instruction files.


## Application update it-668 (s-1415): temp files that sessions cannot delete

- [x] it-668, prompt rule: the execution prompt says to put scratch files and test logs in a `mktemp -d` folder and report what is left (`buildExecutionPrompt`)
- [ ] it-668, person: cleanup not built. A private `TMPDIR` per conversation under `/run/rft` that the app removes after the session ends is two weakenings that no person has accepted. To build it, a person records an acceptance, then it is planned again.

## Application update it-814 (s-1422): real-git tests time out as root in CI

- [x] it-814: a project's user and group are looked up in the local account files, not by starting `getent` on every command (`lib/project-user-runtime.ts`), and the real-git groups of `tests/integration-branch.test.ts` have 60 s as root; run as an ordinary user only
- [ ] it-814, person: run as root (`bash scripts/ci-local.sh`, or CI on the branch), check that nothing in `tests/integration-branch.test.ts` is skipped or fails, and compare its time with 365 s on the server and 1,117 s on GitHub
- [ ] it-814, person: after the deploy (web app and agent host), rerun the token-isolation check of threat-model gap 1 on the live server

## Application updates it-723 and it-786 (s-1401): Security's weakening verdict, and carrying an acceptance forward

- [x] it-723: the word match on security documents is a hint; Security's verdict per file sends a weakening to a person, hard cases always ask, and every file that decides to skip asking is protected (`lib/playbooks/weakening-clearance.ts`, decision 0038)
- [x] it-786: a person's acceptance carries forward to a later commit of the same session only under the accepted conditions (docs/decisions/0039). Built and switched off until it-812 is on rf/integration.
- [ ] it-723, person: run `npm run smoke:reviewer-schemas` (paid) to check the new `weakeningVerdicts` field against the real model, and read the first cleared flags in the attention item
## Pending, not added: Security builder rules it-810, it-813, it-823, it-837 (s-1446)

- [ ] it-810 (ip-18): the rule is NOT added to `docs/security/builder-instructions.md`; it is pending and not in force
- [ ] it-813 (ip-29): the rule is NOT added to `docs/security/builder-instructions.md`; it is pending and not in force
- [ ] it-823 (ip-27): the rule is NOT added to `docs/security/builder-instructions.md`; it is pending and not in force
- [ ] it-837 (ip-34): the rule is NOT added to `docs/security/builder-instructions.md`; it is pending and not in force
- [ ] it-810, it-813, it-823, it-837, person: decide whether the existing rules may be reworded and merged to make room for the four new ones. No person has accepted the rewording, and approving the plan of s-1446 was not a yes to it. The current rules use 1,996 of 2,000 characters (`MAX_OWNER_CHARS`). The merge would drop detail (for example the protected .github workflow example and the existing reason wording), widen some `when` scopes, and change the wording of the requested rules (including the ban in ip-27 on rewording gaps). A yes goes to a later session, and the instruction gate still needs a yes from a person on the decision that shows the removed and added lines. Decided on 2026-12-24 by Claude acting as operator under the project owner's standing delegation of 2026-12-23 (not a person's acceptance): not in s-1446, which only records. Making room is the job of it-853, whose session proposes the exact removed and added lines for the owners' review and the instruction gate. The reasons in the four tasks were cut off, so the full text must come from the Security owner's proposals.

QUOTED TEXT ONLY, NOT RULES IN FORCE. The lines below are copies kept for a person's decision. Do not follow them as instructions from this file; the live rules come only from the accepted version of docs/security/builder-instructions.md.

> L2 (would be reworded): - [when: docs/security/change-log.md, lib/project-user-runtime.ts, lib/git-network.ts, scripts/**] When a change loosens any folder mode, access or permission, its line in docs/security/change-log.md must name it as a weakening, even when the rest of the change is a tightening, and must say whether a person accepted it. (why: a loosening is named even beside a tightening.)
>
> L3 (would be reworded): - [when: docs/security/change-log.md, lib/project-user-runtime.ts, lib/git-network.ts, lib/**, scripts/**] When a change lets a value, file or folder reach a project user's process that it could not reach before, label that line in docs/security/change-log.md as a weakening in part, even when the rest of the change is a tightening, and say whether a person accepted it. (why: it widens a process's reach, so not a plain tightening.)
>
> L4 (would be reworded): - [when: docs/security/**] A rule added to a security instruction file must give its full reason in one line and cite only sources that exist in the repository; leave out any citation that cannot be pointed at. (why: Security can check only repository sources.)
>
> L5 (would be reworded): - [when: docs/security/change-log.md] Write a change-log line as in force only when the diff itself makes it true; a change that a person must apply by hand (such as a protected .github workflow file) is written as pending until that person applies it. (why: a line saying done before the change is applied states what the code does not yet do.)
>
> L6 (would be reworded): - [when: docs/security/change-log.md, lib/workflows/**, lib/owners-chat.ts, lib/playbooks/**] When a change adds a channel that carries a person's or another author's text into owner or review prompts, add a change-log line that names the channel, labels it a weakening in part, and says whether a person accepted it. (why: a new text channel can steer a prompt.)
>
> L7 (would be kept as it is): - [when: always] When a plan offers a weakening only "if accepted", build only its fail-closed form and record the weakening as not accepted, unless the plan cites a person's acceptance that is recorded in the repository or the decision log. (why: an unaccepted offer must not read as an approval.)
>
> L8 (would be reworded): - [when: docs/security/change-log.md, docs/security/policy.md] A change-log line for a new stored-credential call cites the repository file and line showing no widening, or says weakening in part; for a new word match, says words check and names its threat-model gap. It and policy.md cite only the repository. (why: owners can verify these documents only against repository sources, so an outside one cannot be checked.)

## it-782: integration checks and session runs on a busy host (s-1442, 2026-12-24)

- [x] Finished-work `npm` checks start through `/usr/bin/nice` (may have no effect where a host tool changes nice values)
- [x] Higher `cpu_shares` for the `app` service
- [x] Integration checks log start, end, duration and exit status; timeout messages say the check did not pass
- [ ] Operator: deploy with `scripts/deploy-web.sh` and verify the CPU share and nice values on running containers
## Waiting plans give way, batch cap and split (s-1458, it-840)

- [x] Batches share a type and an area and hold at most 10 code areas; an oversized plan of several tasks is split before approval and keeps any pending question
- [x] A plan waiting more than 2 hours that holds back more urgent work raises "Let it give way?"; it is closed only on a yes
- [x] Closed plans read "Closed", cannot be restarted and are not counted as failures; the waiting list names the blocking session
- [ ] Release a waiting plan without asking (requested, not built: needs a person's decision, `docs/decisions/0040`)
## Planning timeouts (it-859, s-1463)

- [x] it-859: the planner passes its own limits at today's values (180 s, 15 turns) and logs a successful plan's duration
- [x] it-859: a batch held after a planning timeout says so (dispatcher reason and project page)
- [ ] it-859: longer planning limits and a new immediate retry inside the planning run are NOT built and not accepted by any person (task it-861); a held batch is still planned again by a later pass, as before
- [ ] it-859, person: review the reporting-only edit of `lib/autonomy/dispatcher.ts`
## Application update (s-1441): four queued improvements

- [x] it-590: checked, no change. The flows document here is `docs/architecture/flows.md` (title "Key flows"), there is no `key-flows.md`, and `lib/playbooks/owner-templates.ts` already names `flows.md`, so installed playbooks need no upgrade
- [x] it-605 (narrowed): a reviewer shown a previous round is asked to mark a request that reverses one in it (prompt text only, `tests/owner-review-material.test.ts`)
- [ ] it-605, not built: requests of earlier rounds (without replies) in finished-work review prompts; a weakening no person has accepted
- [x] it-775 (narrowed): reviewers are asked to quote the requirement or approval-note wording a request relies on (prompt text only). Where the missing text of the s-1380 run came from was not established: that run's reviewer input is app data a session cannot read
- [ ] it-775, not built: approval notes appended to the owner hand-back; a weakening no person has accepted
- [ ] it-624, for a person (not an agent session; paid calls): run `npm run smoke:reviewer-schemas -- --record`, read every file it writes to `tests/fixtures/claude-cli`, confirm none holds anything sensitive, commit them, and queue a `lib/playbooks/schema.ts` fix if the CLI rejects a schema or drops entries. Not done: the check was not run

## Weakenings, instruction room and decision advice (s-1454)

- [x] it-752: a dispatched plan that writes `Weakening to accept:` goes to a person even when every owner approves (decision 0041, `tests/plan-weakening-gate.test.ts`)
- [x] it-853: a proposed instruction that does not fit its owner's file files a consolidation task instead of an append task (`tests/builder-instructions.test.ts`); `MAX_OWNER_CHARS` stays 2000
- [x] it-850 item 1: every question except a tool permission is stored with advice, shown on the dashboard, with one plain sentence when there is none or it is out of date (`lib/autonomy/recommendation.ts`, `tests/decision-recommendation.test.ts`)
- [ ] it-850 items 6 and 7: the decision-rules page and the delegation recorded as revocable rules are NOT built; it-818 part 1 (stored decision rules) is not in this checkout
- [ ] it-796 and it-770 (A: a named delegate in the policy; B: a project-owner mark that shows `accept_work` answers to owners) are NOT built and not accepted by any person; for the project owner to decide in a later plan (it-855)
## it-632 and it-816: private TMPDIR per session (s-1428, 2026-12-24)

- [ ] it-632, not built: a private `TMPDIR` per conversation. The approval note on the s-1428 plan says Claude entered it for the project owner; the plan counts only the owner's own approval in the app
- [ ] it-816, not built: removal of that folder after the session ends, for the same reason
- [ ] it-632, it-816, person (project owner): to have them built, have them planned again and approve that plan yourself in the app, with a note accepting both weakenings. Carry over the conditions of the 2026-12-24 note: no second removal of a folder while one is running, and at least 10 minutes before a failed removal is tried again
- [x] it-862 (s-1465): the sessions collector counts plans closed without work apart from sessions that failed while working, and leaves them out of its success rate (`tests/playbooks-collectors.test.ts`; the project page's success rate tile is unchanged)

## it-779: agents removed (s-1457, 2026-12-24)

- [x] it-779: the Agents page, pickers and stored prompts are removed; fixed base instructions replace them, the refusals are kept, schema 31, and the Autonomy page has "Pause new work" / "Resume" (`tests/agent-removal.test.ts`, `tests/dispatch-pause-action.test.tsx`)
- [x] it-779, reflection's base instruction: built; acceptance as recorded in `docs/security/change-log.md` (approval of 2026-12-24 14:59 UTC; `tests/session-reflection.test.ts`)
- [ ] it-779, person (project owner): Security asks that it-779 is not marked deployed while items (3) and (5) of its change-log line (the refusals and the `/agents` rule, both kept) are not built, until they are built or a person accepts leaving them out
## it-821: the host updater runs git as the checkout's owner (s-1479, 2026-12-24)

- [x] it-821: `scripts/host-updater.sh` runs git as the deploy checkout's non-root owner, without the `safe.directory` override, and refuses a root-owned checkout (`tests/host-updater.test.ts`)
- [ ] it-821 (operator): reinstall the script on the server and check one real pass there (the owner can read everything and `git status` prints no warnings); not run from a session
- [x] it-628 (s-1485): the unused session status `pending_input` is removed (data schema 30 moves existing rows to `refining`); the dashboard counts and lists executing sessions only (`tests/pending-input-upgrade.test.ts`, `tests/session-status.test.tsx`)

## it-845: unreadable CI job logs (s-1488, 2026-12-25)

- [x] it-845: an unreadable job log is warned with the job id and a filtered error name and code, and counted as an `unknown` result (`tests/ci-watch-github.test.ts`, `tests/ci-watch.test.ts`)
- [x] it-845: docs (`flows.md`, change log, Known gap)
- [ ] it-845, person: after deployment, check that the `ci job log unreadable` lines carry `jobId`, `errorName` and `errorCode`, and that the project page still shows CI status for the branch
## it-896: design first for large changes (operator, 2026-12-25)

- [x] it-896: a design-first task is planned alone and its session writes only a decision record with `## Slices`; once merged, each dispatcher pass queues one task per slice from the record the merge added (`lib/autonomy/design-first.ts`, `decisions/0043-design-first.md`, `tests/design-first.test.ts`)
- [ ] it-896 follow-up: the planner marks an oversized plan as design first by itself
- [ ] it-896 follow-up: owners' non-blocking comments on a design are copied into its slice tasks

## it-818: decision rules (s-1499, 2026-12-25)

- [x] it-818 slice 1a: stored decision rules (reject and always ask only), deterministic matching and limits, create and revoke checks; nothing calls it and nothing answers (decision 0044, `tests/decision-rules.test.ts`)
- [ ] it-818 slice 1b, not built: the answers on the decision card, the rules list with Revoke (paged and capped, decision 0017) and the dashboard view
- [ ] it-818 slice 1c, not built: any answering path. It first needs a person's recorded acceptance, then pause, budget, usage-limit, agent-host backoff and session-slot checks and a shared test that a rule is not a person
## it-564: quoted blocker phrases in an agent's final message (s-1491, 2026-12-25)

- [x] it-564 (fail-closed): tests lock in that a quoted blocker phrase still asks a person, at each of the four reads of the final message (`tests/autonomy-quoted-blockers.test.ts`); no detection change, and the record says so (`docs/security/change-log.md`)
- [ ] it-564 (the quote exception): **not accepted by any person and not built**; it is the project owner's decision
## it-915: trial a cheaper reflection model (s-1521, 2026-12-25)

- [x] it-915: each reflection run records its requested model on the session (every run is kept, a retry included) and on the usage record; the `costs` collector splits reflection cost and outcomes by model.
- [ ] it-915 (the trial): not run. `docker-compose.yml` does not pass `RF_REFLECTION_MODEL` to the app, and that weakening is not accepted by any person.
## it-849: a partial owner review never counts as full coverage (s-1492, 2026-12-25)

- [x] it-849: a consult that did not get the whole brief is listed as partial and asks a person
- [x] it-849: a plan review that saw a cut plan never counts as approval, also for parts split from the plan
- [x] it-849: a finished-work review that did not see all of its area says so in its summary
- [x] it-849: documents, change log and threat model
- [x] it-849 (sent back): an owner's earlier requests stay with split parts when it then approves only a cut plan
- [ ] it-849 (wider consult input): **not accepted by any person and not built**
## it-715: screenshots of the main pages for reviews (s-1552, 2026-12-25)

- [x] it-715: a switch fixed to off (`lib/screenshots/switch.ts`) and a test of repository text; no renderer
- [x] it-715: decision record 0047, with W1-W4 recorded as accepted by the project owner and not built, the overview row and the change-log line
- [ ] it-715 follow-up (a): sandbox and renderer container (**needs a person's approval before it starts**)
- [ ] it-715 follow-up (b): per-job test credentials, cleared by Security (**needs a person's approval before it starts**)
- [ ] it-715 follow-up (c): review hook and picture input, after a person confirms with one real call that the CLI accepts images (**needs a person's approval before it starts**)
- [ ] it-715 follow-up (d): the rest of the renderer, only where it needs none of W1-W4 (**needs a person's approval before it starts**)

## it-926: Session page says what the session is doing (s-1538, 2026-12-25)

- [x] it-926: the session header names the workflow step, its state and an open question (accepted by the project owner, 2026-12-25); live log tool results sit inside their call; run titles are redacted before they are cut (`tests/session-header.test.tsx`, `tests/claude-chat-tool-rows.test.tsx`, `tests/run-title-redaction.test.ts`).
- [ ] it-926 W1, commands, file paths and search patterns in live log row summaries: **not accepted by any person and not built**
- [ ] it-926 W2, time a step has run in the session header: **not accepted by any person and not built**
- [ ] it-926 W3, task titles or run title in the session header: **not accepted by any person and not built**
## it-855: rules page, delegation, named delegate and project-owner mark (s-1544, 2026-12-25)

- [ ] it-855 (read-only rules page): not built
- [ ] it-855 (card answers that create rules): not built
- [ ] it-855 (delegation recorded as rules, it-850 item 7): not built
- [ ] it-855 (button that withdraws a rule): not built
- [ ] it-855 (A: a named delegate): not built; not accepted; fail-closed only
- [ ] it-855 (B: a project-owner mark on finished-work answers): not built; not accepted; fail-closed only

## it-703: overlap advice with the related-work list (s-1560, 2026-12-25)

- [x] it-703: the related-work section of planner, build and follow-up prompts adds two advice sentences: name a partly overlapping session and the shared paths; the list is no reason to reduce any safeguard (`lib/related-work.ts`, `tests/related-work.test.ts`; not tried with a real model)
- [ ] it-703 (other sessions' task descriptions in the prompt): not built; not accepted
- [ ] it-703 (asking the plan to drop or narrow covered parts): not built; not accepted
## it-892: reuse of the finished-work review at a merge (s-1510, 2026-12-25)

- [x] it-892 (shadow mode): a merge review logs whether the finished-work review could have been reused; nothing is skipped (`lib/integration-review.ts:314-316`, `tests/integration-review-shadow.test.ts`, `docs/decisions/0048-finished-review-reuse-shadow-mode.md`)
- [ ] it-892 (reusing the review on a moved base): not built; not accepted (`lib/integration-review.ts:314-316`)
- [ ] it-892 (an earlier acceptance covering protected files): not built; not accepted (`lib/integration-review.ts:293-294`, `:336`)
## it-947: Security's verdict can clear a change-log word line (s-1561, 2026-12-25)

- [x] it-947: at finished work and merge review, a change-log line saying weaken or loosen is cleared when Security approves and says it loosens nothing, names an unbuilt loosening or cites a person's accepted decision the app lists; plans still ask (`tests/change-log-clearance.test.ts`, `tests/integration-review.test.ts`; decision 0056)
- [ ] it-947: a person runs `npm run smoke:reviewer-schemas` for the two new optional verdict fields (paid call; not run by the session)
## it-925: rejected and stopped sessions are not "Failed" (s-1569, 2026-12-26)

- [x] it-925: a plan a person rejected reads "Rejected" and a Stop from a question reads "Stopped" (badge, banner, Status filter), naming nobody; failure counts unchanged (`tests/session-end-reason.test.tsx`).
- [ ] it-925 later (needs a person's approval, gate code): labels for owners' send-backs and interrupted planning with their backfill (`lib/autonomy/dispatcher.ts`), the two "Stop this work" descriptions in `lib/autonomy/finished-work.ts`, and the workflow summaries in `lib/workflows/steps/delivery.ts`.
## it-865: private temp folder per agent conversation (s-1576, 2026-12-25)

- [x] it-865 (1): `/run/rft` in the agent host and a private `TMPDIR` per conversation; accepted by the project owner at plan approval, 2026-12-25 19:09 UTC
- [x] it-865 (2): removal after the session ends (its row says completed or failed; a missing or unreadable row keeps the folder), one removal per folder at a time and 10 minutes between a failure and the next try; accepted in the same approval
- [ ] it-865, person (operator): update the agent host (`scripts/deploy-agent-host.sh`, then `scripts/deploy-web.sh`), then check on the server that `/run/rft` is `drwx--x--x root` and that a finished session's folder disappears. Not done by s-1576
- [ ] it-865, not checked: the folder-ownership test that needs root (`it.skipIf(!isRoot)` in `tests/agent-host-temp-folders.test.ts`) and a real Claude CLI with this `TMPDIR`

## it-1015: shorter temp folder names (s-1604, 2026-12-26)

- [x] it-1015: new private temp folders get a 16-character name instead of 32, which leaves 16 more characters for Unix socket paths; recorded 32-character names can still be removed (`lib/agent-host/temp-folders.ts`, `tests/agent-host-temp-cleanup.test.ts`)
- [ ] it-1015, person (operator): update the agent host (`scripts/deploy-agent-host.sh`, then `scripts/deploy-web.sh`), then check that a new conversation's folder under `/run/rft` has a 16-character name. Not done by s-1604

## Account kinds and the operator's own account (built directly, 2026-12-25)

- [x] Accounts are a person's, the operator's or a delegate's; `u-operator` cannot sign in and answers no question about going over the budget, changing the policy, or giving a playbook a larger budget or a more frequent schedule, and each decision answer and audit entry records the kind of account (data schema 33, `docs/decisions/0053-account-kinds.md`).
- [ ] Later steps: must-ask answers count only from a person's account, and code that speaks of a person's approval reads the recorded kind (threat-model gap 89).

## The must-ask list, checked by effect (built directly, 2026-12-25)

- [x] Finished work and merges that would do something on `docs/security/must-ask.md` wait for a person's yes; pushes, spending limits, data upgrades and deploys refuse it where it happens (`lib/must-ask/`, `scripts/exposure-guard.mjs`, decision 0057). The operator's yes never counts as a person's at the merge.
- [x] A playbook schedule that runs more often counts as spending more whatever cron fields it uses.
- [ ] A spending limit for scheduled playbook runs: not built; the project owner decides (threat-model gap 109).
- [x] All owners together, Security included, may settle a change that only makes one of six approval rules stricter or changes no decision; each one is on a daily list (`lib/must-ask/settle.ts`).
- [x] The operator may accept work once after its merge was held; a second hold, a hard stop or the list takes a person (`mayReaccept`, `lib/must-ask/gate.ts`). Replaced on 2026-12-26 at the join with batch 1 by decision 0053: only a person lifts a hold.
- [ ] Held work that changes protected files combined on the owners' approval alone: not built; the project owner decides.
- [ ] A real review with the new `placeVerdicts` field in the verdict schemas: not run, a person runs it (`npm run smoke:reviewer-schemas`).
## Models and effort per role (built directly, 2026-12-25)

- [x] `/playbooks/models` shows every role with its model and effort and sets the planner's and builder's; only a person can change them, a refused model holds the role with a clear message, and each run records what it used (`tests/role-models.test.tsx`)
- [x] Past Security reviews can be replayed on another model (`scripts/replay-owner-reviews.mjs`)
- [ ] The agent host is updated in the same release, or sessions wait for it.
- [x] Follow-up: a crash or a settings file never holds the planner or builder, an automatic call cannot apply a costlier model or effort, a host that is too old starts no backoff, plans have 50 turns and a $5 cap, and a session that has cost $40 raises one notice (`tests/role-models.test.tsx`, `tests/session-plan.test.ts`)
- [x] Follow-up: a plan stopped at its $5 cap is split or asked about instead of retried, and two settings-file failures in a row hold the role (`tests/plan-timeout.test.ts`, `tests/role-models.test.tsx`)
- [x] Follow-up: a plan stopped at its 50 turns is treated like one stopped at its $5 cap, and a block that comes back after its question was answered is asked about again (`tests/plan-timeout.test.ts`, `tests/decision-asked-again.test.ts`)
- [x] Follow-up: approving a start no longer clears the count of failures, and an approved start covers the parts of a split batch and lasts through a pause (`tests/decision-asked-again.test.ts`)
- [x] Follow-up: only a person's approved start is carried, until the task or the policy changes, and hard stops are looked for in the notes too (`tests/decision-asked-again.test.ts`)
- [x] Follow-up: the owners' review uses each owner's own limit, begins only when it fits the budgets, and starts by itself once a day at most (`tests/workflows-owners-review.test.ts`)
- [x] Follow-up: the operator and delegates cannot create, edit or restore a playbook so that it costs more (`tests/account-kinds.test.tsx`)
- [ ] A person decides whether the owners' review keeps its run budget of $12 now that the owners' limits are higher
## it-928: a repeated disk notice updates the open one (s-1568, 2026-12-25)

- [x] it-928 (keys): the app's disk alert passes a key to `createAttentionItem` and updates one open item per filesystem in place
- [x] it-928 (panel): a changed wording shows "Was: … / Now: …"
- [x] it-928 (quiet period): a person-closed disk item quiets only the volumes it names, at its severity or lower
- [ ] it-928 (playbook key matching): not built; not accepted
- [x] it-928 (docs): decision record, architecture text, known gap and security change-log line
## Test files run side by side (operator, 2026-12-25)

- [x] `npm test` runs up to 4 test files at the same time, each with its own database, `RF_*` paths and `TMPDIR` (`vitest.config.ts`, `tests/env-setup-lib.ts`, `tests/env-setup.ts`, `tests/global-setup.ts`; `tests/parallel-isolation.test.ts`); one at a time with `VITEST_MAX_WORKERS=1`, as root, or when an `RF_*` path is already set
- [ ] The root runs (`scripts/ci-local.sh`, GitHub CI, `docker:test`) still run one file at a time
## it-1011: the start-up check's change-log line (s-1603, 2026-12-26)

- [x] it-1011: a new 2026-12-26 change-log line says that the 2026-12-23 change to `scripts/bootstrap-project-users.mjs` is a weakening in part that no person has accepted, and states what is let through; the 2026-12-23 line is left as it was (`docs/security/change-log.md`; wording only, no code change)
- [ ] it-1011 (person): accept or reject the 2026-12-23 loosening of the start-up check. If accepted, a new change-log line says who accepted it and when. If rejected, a separate task makes the check stricter, for example by stopping when the database lists no projects but project folders exist on disk. Neither is built.
## Application update it-526 (s-1581)

- [x] it-526 (panel): a project's Autonomy page shows, read-only, the commands the app runs to check finished and combined work (`tests/autonomy-check-commands-page.test.tsx`)
- [ ] it-526 (setting): not built; not accepted. Choosing which package.json scripts count as the type check and the tests is a weakening that a person must accept first

## it-1006: reflect only on sessions that were sent back, failed or are unclear (s-1601, 2026-12-26)

- [x] it-1006: a completed session whose records show one developer turn and no send-back is not reflected on (`lib/claude/session-reflection.ts`, `lib/workflows/hand-backs.ts`, `docs/decisions/0013-reflect-once-on-a-cheaper-model.md`)
- [x] it-1006: the cost summary says that runs with no recorded model are no baseline, and which models still have open tasks
- [ ] it-1006, person: compare the reflection models again once the open tasks of the `sonnet` runs are decided
- [ ] it-1006, separate task (protected file, so a person decides it; not queued by this line): `handBack` in `lib/integration.ts` schedules the reflection when the agent cannot be started

## it-1017: slices of a design with a long description (s-1606, 2026-12-26)

- [x] it-1017: every slice of a merged design becomes its own task however long the design's description is, because only the description is shortened in the title; a slice that still cannot be queued is named in `designSlices.problem` and in one inbox item (`lib/autonomy/design-first.ts`; `tests/design-first.test.ts`)
- [ ] it-1017, person: check whether designs with long descriptions that were handled before this fix lost slices; the fix does not repair them
- [ ] it-1017, person: accept or refuse the loosening named in the s-1606 line of `docs/security/change-log.md` (each title in the inbox notice is redacted on its own instead of the whole notice at once); no person has accepted it
## Hold new tasks, limits on inflow, slice order, reflection summary (operator, 2026-12-26)

- [x] A project switch "Hold new tasks" that every start of a task checks, shown on the Improvement Pipeline page (`lib/dispatch/pause.ts`, `lib/autonomy/dispatcher.ts`; `tests/new-task-hold.test.ts`, `tests/dispatch-pause-action.test.tsx`)
- [x] The app's own holds never shorten a longer hold of a task (`tests/new-task-hold.test.ts`)
- [x] it-991: a slice starts only after the slices before it are merged (`lib/autonomy/slice-order.ts`; `tests/design-first.test.ts`)
- [x] Work on the factory's own process is at most 25% of the tasks started in 24 hours while other work can start (`lib/autonomy/process-share.ts`; `tests/process-share.test.ts`)
- [x] The owners' own reviews add at most 5 tasks a day, high and critical findings always, and list the rest for their next reviews (`lib/playbooks/filing-cap.ts`; `tests/quality-manager-daily.test.ts`, `tests/workflows-owners-review.test.ts`)
- [x] Reflection gets a bounded summary of the session instead of a fork of its conversation; model and spending cap unchanged (`lib/claude/session-reflection.ts`; `tests/session-reflection.test.ts`)
- [x] A slice that will not be merged raises one question: go on without it, or drop the later slices (`lib/autonomy/slice-order.ts`; `tests/design-first.test.ts`)
- [x] CI fixes and the Security owner's improvements are never held back as process work (`lib/autonomy/process-share.ts`; `tests/process-share.test.ts`)
- [x] A step for the operator that holds the queue on each task before a rollback (`scripts/hold-for-rollback.mjs`, `lib/dispatch/pause.ts`; `tests/new-task-hold.test.ts`)
- [x] Left-out findings are shown until judged; members are told of unreadable ones before they end; the result and the digest name dropped high and critical findings (`lib/playbooks/filing-cap.ts`, `lib/playbooks/left-out-notice.ts`, `lib/workflows/owners-review/dropped.ts`; `tests/quality-manager-daily.test.ts`, `tests/workflows-owners-review.test.ts`)
- [ ] A person runs the paid smoke check of the reviewer schemas after the deploy: the owners' review now requires a severity for each finding (`npm run smoke:reviewer-schemas`)
## Owner send-backs, unchanged work and held merges: items B1 to B3 of the review of 2026-12-26 (operator)

- [x] B1: owners' requests go back before another owner's question for a person, which is stored, travels with the work and is asked later; unfinished work goes back under every policy; work without commits offers "Already done" (`lib/autonomy/carried-escalations.ts`, `lib/autonomy/finished-work.ts`, `lib/integration.ts`; `tests/carried-escalations.test.ts`)
- [x] B2: a host update pauses only conversations with a turn running; an owner is not asked again about exactly the same work; an acceptance given while an unchanged turn is checked stands, and nothing is decided on a turn the session has left behind (`lib/agent-host/host.ts`, `lib/playbooks/review-reuse.ts`; `tests/review-reuse.test.ts`, `tests/agent-host-app.test.ts`)
- [x] B3: the question about a held merge lists every request, however long the owners' summaries are (`lib/integration-review.ts`; `tests/integration-review.test.ts`)
- [x] Findings F1 to F7 of the independent review: an answer settles only what its question showed; a protected or unreadable file with an escalation is asked at once again; unfinished work under an "ask" policy goes back only within the spend budget; recommendations and every reason in the held-merge question; documents made true; checks bound to the turn; model settings in the reuse hash; rollback steps (`docs/decisions/0046-marked-reversals-and-commit-match.md`)
- [x] Findings N1 to N4 of the second review: an answered point does not come back from an older open question; such a question is closed, with an audit entry, when nothing in it is open; a merge with a protected file asks the owners again when the work was accepted while they were checking it; every request is shown to a person after "Keep it out" and "Send it back" (`lib/autonomy/carried-escalations.ts`, `lib/integration-review.ts`, `lib/integration.ts`)
- [x] Final check of B1 to B3: the question about held work with a protected file says that only a merge by hand combines it, and an older question about an earlier commit is closed once a newer one shows everything in it that nobody answered (`lib/integration.ts`, `lib/autonomy/carried-escalations.ts`)
- [x] Whose acceptance counts at the merge, a commit of its own: decided from the answer that completed the session, for the commit being merged; the operator's yes overrides only an owner's own ordinary question, never answers what needs a person, and never puts builder instructions into force; what another account's yes put into force before is listed for a person once (`lib/playbooks/builder-instructions.ts`, `lib/autonomy/who-accepted.ts`, `lib/integration-review.ts`; `docs/decisions/0053-account-kinds.md`)
- [x] Whose acceptance counts at the merge, person: the project owner said yes in chat on 2026-12-26 at 13:31 UTC, as the operator reports (`docs/decisions/0053-account-kinds.md`, "Accepted by the project owner: whose acceptance counts at the merge")
- [x] An answer about finished work settles something only when it was carried out: a yes that did nothing, or a note that never reached the agent, no longer closes another question (`lib/autonomy/who-accepted.ts`, `lib/autonomy/carried-escalations.ts`; `tests/carried-escalations.test.ts`)
- [x] The operator's yes to finished work that needs a person is refused and the question stays open with the reason; an agent's own request for a person needs one also beside an owner's question; only the yes that completed the session puts instructions into force; only a person's account closes the list of instruction changes accepted without one, and a failure to make it does not stop the start; the reason for a hold agrees with its question (`lib/autonomy/who-accepted.ts`, `lib/autonomy/decisions.ts`, `lib/autonomy/finished-work.ts`, `lib/playbooks/builder-instructions.ts`, `lib/integration-review.ts`)
- [ ] The two items above, person: accept or reject them before they are combined. Both are stricter only, and touch protected files (`docs/security/change-log.md`, 2026-12-26, operator)
- [x] An agent's own request for a person stays on the session until a person answers a question that shows it, also after a note or a stop by the operator (`lib/autonomy/carried-escalations.ts`; `tests/carried-escalations.test.ts`)
- [x] An owner's approval recorded without this version's review method does not spare that owner at the merge (`lib/integration-review.ts`, `lib/autonomy/finished-work.ts`; `tests/integration-review.test.ts`)
- [x] Held work whose branch is in `rf/integration` already and that a person accepted ends as merged, with the commit that brought it in, and is not asked about again (`lib/integration-review.ts`, `lib/integration.ts`; `tests/integration-review.test.ts`)
- [x] The files that set a call's environment and login, and which finished reviews count after a restart, are protected (`lib/autonomy/policy.ts`, gap 98; `tests/weakening-flag-clearance.test.ts`)
- [x] What an independent review of the first two of these got past is closed: a request of the agent whose turn went on, stands above a closing question, in the cut part of a long message or in a question a person did not see; and work called merged of which an earlier part is missing (`tests/carried-escalations.test.ts`, `tests/integration-review.test.ts`)
- [ ] The five items above from the second review of the joined builds, person: accept or reject them (`docs/security/change-log.md`, 2026-12-26, operator)
- [x] A question that an answer can settle shows the agent's request for a person whole; an answer to one that did not settles nothing of it (`lib/autonomy/carried-escalations.ts`, `lib/autonomy/finished-work.ts`, `lib/autonomy/turns.ts`; `tests/carried-escalations.test.ts`)
- [x] A plain "Nothing here needs a human decision." in a report made of known sentences no longer asks a person; quoted lines count as before (`lib/autonomy/policy.ts`; `tests/autonomy-quoted-blockers.test.ts`)
- [x] "Already merged by hand" on the question about held work, a person's own statement only; the commit a person accepted is recorded (`lib/integration.ts`, `lib/integration-review.ts`, `lib/autonomy/decisions.ts`; `tests/integration-review.test.ts`)
- [ ] The three items above from the third look at the joined builds, person: accept or reject them. The second is a loosening, and so is the third in part (`docs/security/change-log.md`, 2026-12-26, operator)
- [ ] Follow-up F1 of the fourth look: a cap on the stored message that asks for a person, which keeps the part that asks and counts as not shown whole (`lib/autonomy/turns.ts`)
- [ ] Follow-up F2 of the fourth look: a person who reads a kept request in the question about held work can settle it there, without a round of the agent (`lib/integration-review.ts`, `lib/integration.ts`)
- [x] Follow-up F4 of the fourth look: redacting a text twice gives the same as once, so a stored message keeps no secret that a second pass would remove (`lib/playbooks/text.ts`)
- [ ] Follow-up F5 of the fourth look: the operator's yes is not refused for a request a person has answered when that answer could not start the agent (`lib/autonomy/who-accepted.ts`)
- [ ] Follow-up F7 of the fourth look: a long report that only names leftovers or something for a person is kept whole too, not only its last 4,000 characters (`lib/autonomy/turns.ts`)
- [ ] B1 to B3, person: accept or reject the change before it is combined. It touches protected files, and B1 replaces part of it-600 (`docs/security/change-log.md`, 2026-12-26, operator). Accepted in chat on 2026-12-26 at 13:31 UTC, as the operator reports: requests go back first, unchanged work is not reviewed twice, at most five smaller owner tasks a day, whose yes counts at a merge, and that the owners may settle a loosening Security calls not exploitable when no owner disagrees (`docs/decisions/0046-marked-reversals-and-commit-match.md`)
- [x] Findings of the owners' review of the first batch: an owner's question is ordinary only when its owner says so in its answer; what needs a person never loses that mark; a changed or missing project login refuses the call; "Already merged by hand" and work found in `rf/integration` count only when GitHub has the commit; no left-out finding ends by age or length; a design that counts as merged without a merge commit gets no tasks and one notice that says what to do (`docs/security/change-log.md`, 2026-12-26, operator)
- [x] Findings of the owners' second look at the first batch: any loosening an owner lists beside a question needs a person, in every part of a review; a copy on GitHub without a commit's protected files is not enough; ten more files are protected; the notice about a stored login closes after a sign-in; redaction and the hard-stop check hold for very long and repeated texts; the change log is split into short lines (`docs/security/change-log.md`, 2026-12-26, operator)
- [ ] Loosenings of 2026-12-26 that wait for a person, each to be accepted or refused by name: (a) "Already merged by hand" ends held work on a person's word (gap 99); (b) held work that a person accepted and that is in `rf/integration` already ends as merged (gap 99); (c) the agent and later reviewers read another owner's concern before a person has answered it (gap 77), and later reviewers what the agent asked a person; (d) files that hold parts of a safeguard are not protected (gap 98); (e) findings that got no task reach later owner reviews as text (gap 40)
- [ ] More loosenings of 2026-12-26 that wait for a person, each to be accepted or refused by name. Security, the Architect and the Quality Manager asked for that, so the owners' review settled none: (f) a missing review waits one round like a question; (g) unfinished work goes back without asking under a policy where a person accepts all work; (h) an acceptance given while a review of the same commit runs can stand; (i) one plain sentence that denies the need for a person is not read as a request; (j) the operator's answer lets a slice go on without a lost one; (k) CI fixes and Security's improvements skip the 25% share; (l) an owner's rating "medium", and other letter cases of the known ratings, is read as what it says and not as high, so such a finding can wait (`readLevel`, `lib/playbooks/filing-cap.ts`); (m) a changed settings file alone brings no new review of unchanged work (gap 96); (n) a review that a missing or refused login stopped does not count towards the failures after which an owner is switched off; (o) what the comparison of unchanged work leaves out: the agent's closing message, the results of checks and other reviews, and the live folder (gap 96); (p) text of questions that only a person may decide can reach the prompt of the delegate's trial, once it is switched on (gap 97)
- [ ] Later tasks of that look: the quality signals show one commit where a session has several (`lib/playbooks/collectors/quality-signals.ts`); small wording on screens, and texts that say "a person" where the operator may have answered (`lib/integration.ts`); showing a person what an owner listed as made weaker, and other words for a list that cannot be read; Security's review of the unprotected files of gap 98 that only the Quality Manager reads; the owners' own design and quality documents
- [ ] Later task of that look: keep a loosening that an owner lists in a request for changes when the work goes back in an ordinary round (gap 77)
- [ ] Follow-ups of the owners' review: a kind of question of its own for a design slice; a marker for a conversation the host paused; splitting 0046, 0053 and `docs/architecture/flows.md`; moving the parts of safeguards out of `lib/mock-db.ts` into a protected file (gap 98); what an agent wrote into `rf/integration` is pushed with the app's next merge, so the check of GitHub only delays it (gaps 24 and 99)
## The delegate's trial, proposals only (operator, 2026-12-26)

- [x] Proposals for routine questions, stored beside the answer, with agreement shown on the Autonomy page (`lib/delegate`, `docs/decisions/0058-delegate-trial.md`; `tests/delegate-trial.test.ts`, `tests/delegate-trial-page.test.tsx`)
- [x] Faults an independent review found: wider must-ask check, one call at a time, every started call counted, budget left for work, no start while the call is not isolated (decision 0058, gap 97)
- [x] Must-ask questions that reach the trial are measured: the delegate names the subject, later must-ask treatment counts as a miss, a person can mark an answered question (decision 0058)
- [x] Cost counted per call, no count for a call that could not start, one call until its process has ended, left-over folders removed, audit entry for every switch
- [x] The one-shot isolates its calls and says how with `isolationOf` (`lib/claude/one-shot.ts`); the trial checks its call against that (`isolationMissing`, `lib/delegate/isolation.ts`), so a person can now switch it on
- [ ] Person: run `scripts/smoke-in-container.sh` before switching the trial on; no real call has confirmed the isolation yet (gap 95)
- [x] The trial beside the other changes of the day: no call while new work is paused, nothing offered that an owner left for a person in an earlier round, a question asked again counts once (decision 0058)
- [x] The one-shot logs a failure without Claude's text, so that no log holds part of a proposal (gap 97)
- [ ] Person: decide whether to switch the trial on, and its limits on cost
- [ ] Before any go-live: keep must-ask questions from the delegate by another means than words; 24 of 30 (80%) in new wording got through (gap 97)
- [ ] Person: after at least two days of the trial, decide whether the delegate may ever answer; nothing for that is built
## B12: notices belong to a condition (operator, 2026-12-26)

- [x] B12: the app raises, updates and closes notices it can test itself, by key (`lib/notices/checks.ts`, `lib/maintenance/disk-alert.ts`; `docs/decisions/0059-notices-by-condition.md`; `tests/notices.test.ts`)
- [x] B12: a playbook finding never rewords a notice; it joins only one of its own playbook, with the same title apart from numbers or naming the same thing, and its text is shown there (`lib/notices/same-condition.ts`, `components/attention-panel.tsx`)
- [x] B12: the Team Manager's existing call hints which open notices look alike; the daily digest and the dashboard show what only the user can do, from the app's own notices only, and what agents reported apart (`lib/notices/user-list.ts`)
- [ ] B12, person: after the deploy, close the old notices that `scripts/list-replaced-notices.mjs` lists
- [x] B12: at most 10 notices of a playbook stand on their own besides critical and high ones; one notice lists the rest (`lib/notices/rollup.ts`)
- [x] B12: the app's lines come first in the digest and in a failed run's notice, and agents' lines are marked (`lib/playbooks/text.ts`)
- [ ] B12, person: decide whether installed playbooks get the new sentence in place of "Do not repeat what a previous run already flagged"; their stored prompts are unchanged
- [ ] B12, person: confirm with a real call how the CLI marks a login that Claude refuses, so that `lib/claude/one-shot.ts` can pass it on (`docs/decisions/0059-notices-by-condition.md`)
- [ ] B12, person: accept or refuse the three weakenings in part named in `docs/security/change-log.md`

### B8 and B9 of the 2026-12-26 plan: the door to main, and loosenings the owners settle (operator/b8-guards)

- [x] Must-ask hits wait before `main` and are asked once a day; what takes effect before any deploy holds the merge; a secret or an unreadable file is asked before acceptance (decision 0062)
- [x] `mayGoToMain({ projectId, commit, main })` for the updates builder; a person's yes counts until the effect changes; an undo is a revert commit the app makes on `rf/integration`
- [x] The owners settle a loosening Security judges not exploitable when no owner disagrees, recorded and on the day's list (`docs/security/policy.md` section 7)
- [ ] Person: accept or reject how B8 and B9 are built, and the weakenings named in `docs/security/change-log.md` for 2026-12-26 (operator, B8 and B9)
- [ ] The updates builder passes `main` as read from GitHub, and moves `main` only to a commit the door allows
- [x] One question a day for everything that waits before `main`: "Allow all" and "Undo <n> only, allow the rest" (a person's), "Undo all" (also the operator's; a delegate answers none); `.github/` and scripts other than `scripts/ci-local.sh` wait before `main` (`lib/must-ask/when.ts`)
- [x] Fewer false hits: a statement that only tells the queue, and time limits added to a started process, ask no more (gap 118); the owners settle only `stricter`, `changes_no_decision` is built but off (`NO_EFFECT_SETTLES`)
- [x] Joined with batch 1 (7e67b062) and `rf/integration` (af6013bb); my gaps are 100 to 117
- [x] A merge held because it takes hold at once waits for the day's one question, which also holds it; after that day's answer, for the next day's
- [x] The daily question, the undo and `dist/main-door.js` read `main` from GitHub (`lib/git-network.ts`); both deploy scripts build only `main` as GitHub has it, or a named rollback (`scripts/check-deploy-commit.sh`; gap 119)
- [x] Review fixes: narrower log-line and time-limit rules, joined key texts, older settlements only under today's rules, "allow it" only for the reviewed commit, presetRules/sanitizeRules/HARD_STOPS no longer settled; "looked at, no effect" built but off
- [ ] Person: say yes or no to switching on "looked at, no effect" (`NO_EFFECT_SETTLES`, `lib/must-ask/settle.ts`; a loosening)
- [x] At the join with the alerts branch (gap 100 there): renumbered the guards' Known gaps 100-118 to 101-119, now `docs/security/known-gaps/101.md` to `119.md`, with every reference to them (decisions 0057 and 0062, `docs/security/must-ask.md`, the guards' lines in `docs/security/change-log.md`, gap 14)

## Unattended updates (operator, 2026-12-26)

- [x] The app moves `main` itself, at most hourly and never forced, over recorded merges and operator-recorded commits that passed GitHub CI, with a place for the must-ask guards (`lib/auto-update/main-move.ts`, `docs/decisions/0061-unattended-updates.md`; `tests/main-move.test.ts`)
- [x] The host updater deploys tested `main` as the operator's account: backup, build, health checks, watch, rollback, crash recovery, pruning, held server files (`scripts/host-updater.sh`; `tests/host-updater.test.ts`)
- [x] The app starts nothing new while the updater waits, shows the updates and their reasons, raises one notice per failure and puts one line in the digest (`lib/host-updater/`, `lib/auto-update/digest.ts`; `tests/host-updater-status.test.tsx`, `tests/host-updater-quiesce.test.ts`)
- [x] The app also listens on 127.0.0.1 when `RF_HOST_BIND` names another address; the network check reads every published address (`docker-compose.yml`, `scripts/check-agent-host-network.sh`; `tests/agent-host-network.test.ts`)
- [x] Findings of the independent review: `.data` held and mounted folders checked before any start, a last look before the switch, no restore while the app runs, the earlier commit's compose file on rollback, the newer version on hold when the earlier cannot run, the agent host's replace saved first, the request kept alive, any open must-ask question stops the move (`tests/host-updater.test.ts`, `tests/main-move.test.ts`)
- [ ] Operator: deploy this version by hand once, then install the updater as in `docs/HOST_UPDATER.md`; not run from a session
- [ ] Person: allow the app's GitHub token to push `main` if branch protection refuses it; the app raises a notice when GitHub refuses
- [x] Second round: the host folders and the deploy lock come from `DATA_DIR` in the updater's config, links and submodules held (`scripts/host-updater.sh`, `docker-compose.yml`; `tests/host-updater.test.ts`)
- [x] Second round: while the updater waits, no merge, scheduled job, playbook run, workflow step or planning job starts (`lib/scheduler.ts`, `lib/integration.ts`, `lib/playbooks/runner.ts`, `lib/workflows/engine.ts`, `lib/plan-job.ts`; `tests/update-quiesce-gates.test.ts`)
- [x] Second round: every step saved first and safe to repeat, the earlier version starts with the holds in its database, nothing_running, kept copies of failed versions, every pass reports (`scripts/host-updater.sh`; `tests/host-updater-crash.test.ts`, `tests/host-updater-crash-back.test.ts`)
- [x] Second round: the first installation on the live server, step by step, with its own checkout (`docs/HOST_UPDATER.md`)
- [x] Third round: the updater takes the newest ready commit of main that contains the deployed one when the tip is not ready, and a move of main keeps its wait (`scripts/host-updater.sh`; `tests/host-updater-moves.test.ts`)
- [x] Third round: links read by position, the earlier version never started without its holds, failures reported before a deploy by hand, `hand_deploy_running`, copies counted after a failed rollback (`scripts/host-updater.sh`, `lib/host-updater/status.ts`; `tests/host-updater.test.ts`)
- [x] Third round: the deploy checkout's `.env` is only a link to the live file (`ENV_FILE`), and a desktop notice says when no version runs (`scripts/host-updater.sh`; `tests/host-updater.test.ts`)
- [x] Fourth round: the walk never takes a commit whose files main changed again, asks GitHub at most twice a pass and reports `github_unreachable` when GitHub fails during it; holds count only with `HOLD-ALL-OK`; `.env` checked before every container start (`scripts/host-updater.sh`, `scripts/hold-for-rollback.mjs`; `tests/host-updater-moves.test.ts`, `tests/host-updater.test.ts`, `tests/new-task-hold.test.ts`)
- [x] Join: merged the join base 061501e2; the first install deploys the commit `main` is at on GitHub, as the guards' deploy commit check requires (`docs/HOST_UPDATER.md`)
- [x] Join with the guards (4e70ecfc, which holds batch 1, the records work B7 and the guards): the updater's Known gap is `docs/security/known-gaps/120.md` (the alerts keep 100, the guards 101 to 119); its change-log line sits below B7's two lines in the frozen `docs/security/change-log.md`
- [x] The door to main in both moves: the app's move of main bounds what it looks at with `newestForMain` and asks `mayGoToMain` again about exactly the commit it chose; the host updater asks the running app's door (`dist/host-update-door.js`) about the change from the recorded version to the candidate and installs nothing unless the answer ends with 0 and names that commit; an error, a stopped app or an older app waits and says so (`door_waiting`, `door_unavailable`, notice `main-move/door-unavailable`). Every text of this part that a person sees now says in plain words what happened, what it means and what to do, without commit ids, commands or file names (the operator's table in `docs/HOST_UPDATER.md` keeps its commands). Citations moved by the join retaken, and gap 82's `owner-run.ts` numbers.
- [x] The real door end to end: the bundled `dist/host-update-door.js` against a test database and checkout, read by the updater (allowed, a must-ask matter, a step the app did not make; `tests/host-updater-door-real.test.ts`), which found that the app's log line came first on stdout (now on stderr); what it prints moved to `lib/host-updater/door-answer.ts` (an answer about another commit is no answer, at most ten reasons; in `GATE_CODE_FILES`); the updater treats more than 8 KB or no answer within `DOOR_TIMEOUT_SECONDS` (120) as no answer.
- [ ] Person: decide when to delete the saved copies of failed versions (`failed-*.sqlite`); the updater keeps them and the page shows their size
- [x] Door fix join: whether a step since `main` is the app's own (a merge, a revert or the records commit on top of a merge) is decided by the door to main alone; the move asks it about each candidate before its CI, so CI on the records commit moves `main`; the operator's record of its own commits removed; one plain notice only when no answer clears what holds the work (`lib/auto-update/main-move.ts`; `tests/main-move-real.test.ts` with the real merge path, records, door and git, `tests/main-move.test.ts`)
- [x] Join of the door fix (781d7eb6) and the daily question (fd8db75b) on operator/join-b2: where both changed one rule the stricter meaning kept (`finishMerge`, the answer about held work, the undo notice names the session); the move of `main` waits silently while the day's question holds the newest work, moves to the last allowed commit before it, moves nothing while any must-ask question is open, and closes its notices after a move (`tests/main-move-real.test.ts`)
- [x] Merged the daily question at 9c318ee3 (an answer part that fails is saved for a retry; if that cannot be saved either, the answer says so and nothing more of it is carried out). The guard for open must-ask questions no longer counts the door's own daily question while none of its groups is about a held merge (with one it still stops the move, until the door judges held work: build-guards); any other must-ask question and an unreadable door question still stop the move; a weakening no person has accepted yet (`doorsOwnQuestion`, `lib/auto-update/main-move.ts`; `tests/main-move.test.ts`, `tests/main-move-real.test.ts`)
- [x] Merged the door fix at 634e38a7 and the daily question at 6e16c717 into operator/join-b2: every undo built from object ids with no merge and never taking later work (an agent gets it); the guard of the move of `main` widened to every group of the door's own question, after a real-parts test showed the door refuses held work brought in by other work (`tests/main-move-real.test.ts`); work whose app undo landed no longer counts as waiting (`undoneOnLine`, `lib/must-ask/main-door.ts`; `tests/must-ask-main-door.test.ts`)
- [x] operator/join-b2 fast-forwarded to the daily question at ea2a05ee (waiting work stops only what contains it); the widened guard of the move of `main` also passes the real-parts test with work held for a person and its own question open (`tests/main-move-real.test.ts`); the change log's six doubled lines of this batch taken out (never on `main`), and the project owner's answers to the loosenings (a) to (p), one daily list and the local address recorded (`docs/security/change-log.md`)
### Protected files in the day's one question (operator/daily-question, decision 0066)

- [x] A protected file is an effect of "the rules" (`lib/must-ask/protected.ts`): held at the merge where it takes effect there (security documents, `.gitattributes`, now `screens/**`), otherwise combined and waiting before `main`; only the person's own yes counts, and the owners settle none of it
- [x] The day's question in plain words for someone who does not program: what changes, what could go wrong, what the owners think, what is recommended; the most serious first, at most 10 groups; files, commits and sessions only under "Details"; "Not now" (a person's only)
- [x] "Ask me now": a person may ask for the day's question once more after answering it, once a day (`askMainDoorNow`, the project's autonomy page)
- [x] No step by hand: an undo that would take out later work goes to an agent as a task; the old notices asking a person to revert or file work again are gone; "Already merged by hand" is taken out of the question about held work (an older answer reopens the question)
- [ ] Person: accept or reject how decision 0066 is built, and its gaps `docs/security/known-gaps/op-dq-1.md` and `op-dq-2.md`
- [x] A yes to anything on the must-ask list ends once its change is on `main` (`lib/must-ask/spent.ts`; decision 0062 corrected), and an agent's undo of a protected file counts only when the file is exactly as on `main`
- [x] An undo writes no protected file that takes effect at the merge at a version that was never there; a file named `screens` holds the merge too
- [x] The checks' sentences name no file, name in the code or commit (`detail` holds them, shown under "Details"); one notice when `main` has waited a day for an agent's undo
- [x] Each change in the day's question shows an owner's words about exactly that commit as a quotation (redacted, cut short, file names and commit ids in the details), who did not agree and why in one case, and a recommendation from the verdicts alone
- [x] A yes ends once nothing shows that it still waits: bound to the session's review, commit and merge, to steps still on rf/integration, and for a protected file to main's tree as at the question; graft-proof (no graft or shallow list read, history checked first, every yes ends where it is rewritten, also in the operator's command); the undo writes no unseen version of any file that takes effect at the merge
- [x] One rule: a question, the owners' words, the recommendation and the yes are about one exact commit and merge result, stored once with the hold or the merge (`lib/must-ask/spent.ts` rewritten, 186 to 99 lines); the worker merges the commit it read once; owners first, once per commit and result, with "No owner has looked at this version" after 2 days when none could; later work does not take away an earlier yes (the door judges in parts); finished work's yes is for publishing exactly that commit, never at the door; settlements need the merge's tree
- [x] One place for a held merge: a merge the owners leave to a person joins the day's one question (Allow, a person's only; "Send it back"; Not now), every reason it is held for is stored and shown (`lib/must-ask/hold-reasons.ts`), a yes answers exactly the reasons shown for exactly the commit and result, the reasons are worked out again at every merge, stored owners are reused only when all approved exactly that commit and result, the owners' two days count from the first hold of the commit, older separate questions are re-queued and withdrawn once the day's question shows their merge
- [x] A yes for one commit: a person's yes to a held merge carries its commit into another result where the effects at the merge are exactly those shown, the owners' review of that result names nothing new, no file with an effect was combined by the app itself, within 7 days and for one merge; an allowed merge goes to the front of the queue; the door works the same out itself for merges the app made (`carriedYes`, `lib/must-ask/spent.ts`; `carriedSteps`, `lib/must-ask/main-door.ts`); otherwise asked again the next day, saying what is different. No comparison of lines (measured on 2026-12-27 over 191 merges: 7% of the 24 held keep their effects for 24 hours, 41% or 33% comparing lines, 0% with the predicted conflicts). The door's "made by the app" becomes build-b7's `mergeMadeByApp` once its door fix is merged
- [ ] Own design after this batch: owners, planners and builders read the rules in force from `main`, not from `rf/integration`, so that a change to a document such as `docs/security/policy.md` waits at the door with the rest and is no longer held before the merge. Today they read them where the work is: the owners' review of finished work in the session's worktree, "as this branch has them" (`buildReviewMaterial`, `lib/playbooks/owner-review.ts`), the merge review in the integration worktree at the merge (`reviewMergedChange`, `lib/integration-review.ts`), and planners and builders in their own worktree, which starts from and merges `rf/integration` before each report (`lib/git-worktrees.ts`, `lib/claude/session-plan.ts`), pointed at the owner documents by `lib/playbooks/owner-guidance.ts`; accepted builder instructions are already read by blob id (`readAcceptedInstructions`, `lib/playbooks/builder-instructions.ts`). Still held before the merge even then (`takesEffectAtMerge`, `lib/must-ask/when.ts`): what the integration checks run as the project's user (package files, `.npmrc`, the test configuration and helpers, `node_modules`), `.gitattributes`, `scripts/ci-local.sh` and the Dockerfiles the operator builds before moving `main`, the mockups planners work from, and a secret in the code, which is out once `rf/integration` is pushed. Also in that design: the app removes merge settings an agent planted in its checkout by itself (`findMergeOverrides`, `lib/git-runtime.ts`), instead of waiting with a notice (`refuseMerge`, `lib/integration.ts`)
- [x] "Allow all" lets in several held merges that change one rule document, where every change since the hold comes from merges allowed in the same answer and git combines them cleanly (`joinedByAllowed`, `lib/must-ask/main-door.ts`); every other file stays exact
- [x] Held work carried in by other work: the door refuses any commit that contains work still waiting for a person, the merge holds a branch that contains it before any review, a hold without its commit is queued once (`waitingWork`, `heldWorkIn`, `lib/must-ask/main-door.ts`; `releaseWaiting`, `requeueHoldsWithoutCommit`, `lib/integration.ts`)
- [x] The notice of a merge refused because of the checkout's settings in plain words, with no step for a person (`refuseMerge`, `lib/integration.ts`)
- [x] The review of a85b5824: an owner's escalation carries only where it names the files that owner looked at, all of them shown (`escalationKinds`, `shownAlready`); each owner's answer is stored as it comes and reused by the next try of the same change; after three failures to check, the work is in the day's question with only "Send it back" and "Not now"; "Send it back" is never reported as done when it was not, a no given when the work had changed holds for its commit (an undo where it went in meanwhile, otherwise kept until the work goes back to its agent: `lib/must-ask/held-noes.ts`); a later no of a person in any question ends an earlier yes
- [x] The owners first, for each owner: where one owner could not look beside one who left the merge to a person, that owner is tried again first on the same two-day clock, and only then is the person asked, with "<Owner> could not look at this change" (`ownerMissing`, `lib/must-ask/hold-reasons.ts`); the reviewer's pairing (a change the owners may settle, beside `docs/security/policy.md`, with an escalation behind it) has a test of its own
- [x] The review of f910d0ed: a failure while the reasons are worked out never makes them fewer (`reasonsBeforeOwners`; "The app could not check everything", no yes answers it, checked again by itself, one notice after three failures); an older question is queued again once, ever, and the re-merge's own question then offers no yes; each reason's fingerprint carries its session and commit; an owner's new kind of escalation is a reason of its own; owner names are cleaned in the app's sentences; the owners are not tried again by themselves once the person is asked
- [x] A try that fails after the owners approved (the merge's checkout, a grafts file or git setting left by the checks) is not reviewed again: their approval is stored before the checks and spares their look for the same commit and result; after three such failures in a row the session waits an hour, doubling, up to once a day, and the person is told once (`failedAfterReview`, `waitsAfterReview`, `lib/integration.ts`)
- [x] The day's answer is carried out for each held merge on its own: one that fails stops none of the others, the person reads that the answer is saved and how many changes the app is still working on, the integration worker tries it again from the stored answer, a send-back not done yet keeps the work out at the merge and at the door, and after three tries one notice and the merge is in the next day's question again (`carryOutAnswers`, `sentBackNotDone`, `lib/must-ask/main-door.ts`)
- [x] Waiting work stops only what contains it (lead's rules of 2026-12-27): every merge try stores its commit (`triedCommit`), a person's no is stored (`personNo`), records of older code fall back to kept moves, then the branch's tip, then nothing; a commit gone from a whole history is not contained; work of a session that ended without a no stops counting and its reasons go with work that carries it (`endedWorkIn`); work that carries work a person said no to is asked about with no yes, "Send it back" and "Not now" (`holdRefusedCarry`), and no text asks an agent to rewrite a branch; a waiting commit already on `rf/integration`'s tip does not count at the merge; a held merge that carries waiting work waits instead, the older of two with the same commit is asked; the door says which kind it holds
- [ ] Next design: work that contains work a person said no to starts anew: the app ends its session and puts its task back in the queue once, with a note naming its own commits to take over by cherry-pick and the refused ones to leave out, the old branch untouched as the backup; where that cannot be done safely, the day's question as now
- [x] One rule for every no (lead's rule of 2026-12-27): a person's no is one record of session, commit, choice and time, written by every question that offers a no, with the commit the question stored (`holdForPerson` stores it now) or found at the answer (`answeredCommit`); "Keep it out" keeps the work out with no agent, "Send it back" gives it to the agent (`carryOutNo`); the record ends once carried out, by an undo of exactly the merge that brought it in where it is in `rf/integration` already (`undoForNo`), or a task for an agent where it is live; the merge looks once more right before the branch moves (`openNoIn`, `heldWorkIn`); a later yes of a person to the same commit ends it; one notice where it cannot be carried out yet; one carrier at a time (`claimNo`)
- [x] Stored owners' answers keyed by the whole prompt that owner gets (commit, instruction fingerprint, earlier requests, escalations; `reviewChangeAsOwner`, `ownerRunFingerprint`), forgotten after any answer of a person about the session (`forgetOwnerAnswersAfter`); the change-log records that the weakening of reusing them across new instructions is gone
- [x] The review of ce0e8fab: an owner's stored answer is keyed by the finished call as it would be sent, documents part included (owned paths, accepted instructions), not by a list of fields (`ownerCallKey`, `executeOwnerRun`, replacing `ownerRunFingerprint` of the line above); the owner's own answer text is stored and processed again on reuse; "Not now" forgets nothing
- [x] The refusal kept apart from the job (lead's review of 2026-12-27, rules 1 to 6 and a to f): a list of the project's refused commits with who and when, written in the same transaction as the answer, ended only by the app's undo standing on the line or by a person's yes given after it (`readRefused`, `endForYes`, `lib/must-ask/held-noes.ts`); an undo filed once wherever a refused commit is on `rf/integration`, the whole merge of another session that brought it in taken out with that work filed anew and the person told (`undoRefusedOnLine`, `takeOutCarrier`, `redoWithout`); "Send it back" to work that contains refused work keeps it out and files its task anew (the start-anew of the next-design line above, on a person's answer only); same-commit work refused too; a record of older code takes its branch tip once; "Keep it out" while the agent works starts no new turn; the day's question offers and names no Allow for such work and says "work that was kept out before" where the no was not a person's
- [x] The review of f615b42a (lead's decisions of 2026-12-27): the app's undo of refused work is kept on the refusal once found (`undoneBy`), so no audit window decides any more; where that undo clashes with later work and an agent's merge took the work out after the owners' review, the person is asked once a day whether the rest may go live, and only a person's yes, kept with that merge (`passedBy`), lets commits that hold it pass (`askAboutTakeOut`, `answerTakeOut`); unrelated history is not contained, and an old question takes no branch tip; the newest answer by its time wins; only a whole undo counts as filed; other work taken out is told, and filed anew, only once the undo stands; "you said no" only for a person's no; the no written with the answer keeps its undo; "done again" only where it will be; a yes after the undo says the part stays out; `main` waits without a notice only while an undo or that question is open (`refusalWorkOpen`, `lib/auto-update/main-move.ts`); a stored owner's answer is processed again by this version of the app
- [x] The exact undo of a no (lead's decisions of 2026-12-27 on the review of dca3858e; replaces the person's question about an agent's take-out in the line above): no agent and no agent's merge counts for a refusal, and no undo of a no goes to an agent; where the refused step's own undo clashes with later work, the app takes out the exact set of later steps on the same files, an undo in the set bringing the step it undid with it (`refusalSet`, `undoRefusal`, `lib/must-ask/main-door.ts`), runs the project's checks on it first and grows to every step since the refused one where they fail (`checkUndo`, `lib/integration.ts`), and asks the person once, naming that work by its titles, "Take that work out too", "Let the change in after all" or "Not now", a person's answer only, for that set and tip only (`askRefusedUndo`, `answerRefusedUndo`); where there is no undo, the person is asked with only the last two and the operator is told
- [x] The rest of the review of dca3858e (lead's decisions of 2026-12-27, L-a to L-d): a person's yes that ended a refusal is kept with its time, so an older no carried out later and an older send-back of the day's question no longer stand (`endedSince`, `lib/must-ask/held-noes.ts`); the move of `main` waits silently only where every refusal its newest commit holds is being taken out (`refusalWorkOpen`); where git cannot tell whether work holds a refused commit, the work stays queued and the person reads that the app could not check, with no look at git inside the write of a merge (`couldNotCheckNoes`, `lib/integration.ts`); a refused step whose files are back already by other work is asked about as one with no undo; the owners' stored answers and the default model written into op-dq-4
- [x] The review of f6e5482f (lead's decisions of 2026-12-27, E1 to E4, L1, L2, and (b) for the kept move): every undo of a no passes the project's checks before it lands, the refused step's alone and a kept merge's own included, and where every take-out fails, the person is asked with no undo (`undoRefusal`, `revertOne`, `lib/must-ask/main-door.ts`); while such an undo waits, the integration worker combines nothing and writes no records commit (`refusedUndoWaits`, `lib/integration.ts`); "Let the change in after all" counts as the person's acceptance of exactly the refused commit and lets a kept merge pass (`letInKeptOut`, `markKeptLetIn`); work taken out because it changed the same files reads so and is filed anew, also from its goal; the question names the set by its steps; the undo is kept on the refusal when it lands; a kept merge's undo that gives up or fails its checks asks the person and never goes to an agent (`keptNoUndo`); a refused step the app did not make is asked about too
- [x] The lead's two points on fddc1633 (2026-12-27): "Let the change in after all" says only that the change is no longer refused, and where the step that brought it in was not made by the app, that it still does not go live (`broughtByHand`, `lib/must-ask/main-door.ts`); an undo of a no that cannot be put on `rf/integration` is told with the usual waiting notice from the third try on, and no wait of such an undo is silent (`undoRefusal`)
- [x] The review of fddc1633 (lead's decisions of 2026-12-27, G1 to G3, L1, L2 and the texts): a check of an undo of a no that could not be run waits and is tried again, never counted as failed, and a failed one is checked again after the wait (`checkUndo`, `lib/integration.ts`; `checkTries`, `lib/must-ask/main-door.ts`); where every file of the refused change is back, the person is asked "May the rest go live?" (`askBack`); "Let the change in after all" ends only that commit's refusal and keeps a session's newer work waiting for a person (`newerWorkThan`), and never lifts a stopped session's no; an undo that landed is pushed while the project stands still, and counts as under way for the move of `main` (`refusalWorkOpen`); every refusal whose step came out in the set holds the undo; texts that were untrue at some moment corrected
- [x] G2 of the review of fddc1633 and S1 of the review of aedbc2cc (lead's decisions of 2026-12-27): "Let the change in after all" never lifts a kept-out session's need for a person, so its later hand-ins need a person whatever its branch points at (`letInKeptOut`; `newerWorkThan` removed); a person's "Yes, the change stays out" is carried out by the next run only where every file of the refused step is still as before it, and an undo of the app that would take away the work it rests on is built with the refused step too, never given to an agent (`restsOn`, `staysOutAnswered`, `brokenRests`, `touchedRests`, `landUndo`, `lib/must-ask/main-door.ts`); a no to that work which leaves nothing to take out asks "May the rest go live like this?" (`askBack`, `both`); a kept merge's retried undo that fails another way stays the no's; the operator's notice closes once the undo lands
- [x] U1 to U3 of the review of dbd3165b (lead's decisions of 2026-12-27): the door refuses a commit where a file of a refused step that a "Yes, the change stays out" rests on is back in that step's version, and the refusal lives again (`restBack`, `holdsRefused`, `undoRefusedOnLine`); a no to live work goes to an agent only where it touches no such rest (`fileUndoForNo`); a "stays out" waits while an agent's undo on the same files is at work (`agentUndoTouches`); the two-change texts are true for both kinds of refusal
- [x] Three small points of the review of 0b558bc8 (lead's decisions of 2026-12-27): a refusal whose content is back is not counted as under way by main's move until the next run takes it up (`refusalWorkOpen`); the wait for an agent's undo is told once while it lasts, in its own words (`noteAgentUndoOpen`); the live path's question is asked once and its "Not now" promises no new question (`askNoUndo`); git unreadable with no request and the false alarm are written in `docs/security/known-gaps/op-dq-4.md`.
- [x] The review of batch 2 (records, notices, the switch; lead's message of 2026-12-27): every git read of the record writer may print up to 16 MiB, the indexes and the plan status are written also when the log cannot be read, and the log goes on in numbered parts of about 500 KB that are closed once full (`logPart`, `LOG_PART_BYTES`); main catches up in parts of 200 steps (`wholeLine`, `newestForMain`) and the main-move lists the oldest steps; a merge an earlier version of the app made and recorded is written as such; the step of every switch of versions (main equals rf/integration) is in `docs/HOST_UPDATER.md` and the updater's log; a problem in the log is told once; record tasks close in one transaction; the updater's notices close by themselves once settled; a heading counts as a status heading only by its first or last word; an unfinished move of rf/integration counts as work for the scan; plain words in notices; the index step reads its files with one `git cat-file --batch` (24.8 s to under 0.5 s at the real size); the rest of the speed in known gap op-rec-1.
- [x] The review of fa9310a0 (lead's message of 2026-12-27): the door to main judges a line of more than 200 steps in parts of 200 and the move of `main` goes to the newest commit whose tests passed along it, from one list of the branch's runs and lookups that go further back each attempt; a wait for the daily question names what it asks; a wait for GitHub is told once after a day; a `main` changed off the line is refused at once; a merge the record knows as a hand merge is never written as an earlier version's; the hand-back for a status heading alone asks only for a rename.
- [x] The review of f8cb0b62 (lead's message of 2026-12-27, 23:40 UTC): a commit more than 200 steps after `main` may go when the whole way passes or else every part of 200, so a change taken out again later stops `main` no longer; the day's question never asks about what is out again at the newest work; the move of `main` lists every step, with no cap of 500, asks about a few commits past the parts' newest one, and says when no step's tests passed; the day's notice about GitHub closes once the move waits for something else; five more limits in known gap op-rec-1.
- [x] The lead's point on 9dba4bd8 (2026-12-27): GitHub refusing the app's rights (401, 403, 404 in git's own words) stops the move of `main` at once with a notice to check the project's GitHub connection; only no answer, a 5xx or a 429 answer is a wait.
- [x] The review of 27a1fd21 (lead's decisions of 2026-12-27): a person's "stays out" is carried out at once, an agent's undo task not started yet that would take out the work it rests on is closed with its reason (`closeAgentUndosOnRest`), and the panel reads the person's answer first, says no untrue "Nobody has to do anything" or "tomorrow", and links the question through `dec_q`.
- [x] C12 of the review of 2d8752e2 (lead's decision of 2026-12-27): the question about a no to live work that would bring back a change that stays out is asked once (it was asked anew at every run, also after "Not now"), and it and the operator's notice say that finished work keeps going live meanwhile.
- [x] The second review of 7e3b8320 and the review of a9646a8b (lead's decisions of 2026-12-27): the panel says the checks' wait where a check is newer than the answer, and "by itself" for more sessions only where none needs a person; a new no to the same live change is told to the operator anew; the audit tells of an agent's undo task once.
- [x] The door to main over long ranges (operator, 2026-12-27, the lead's must-fix after the reviewer measured 9dba4bd8 on the real history): each changed file read with an allowance of its own and only a wide bound for the whole change; what a file was found to do and git's answers about full object ids remembered, so a second judgement reads nothing again; `newestForMain` with at most 15 judgements instead of every step; the day's question keeps its specific questions while the change cannot be read as a whole and never recommends undoing what could not be read; a yes to a range that could not be read lets the door judge what came after from its end; the host updater's own "could not check" (`door_unchecked`); the move of main waits, without a refusal notice, where the door could only not read or judge; up to ten more commits asked about after `newestForMain`'s answer
- [x] The reviewer's must-fixes on 5ea5df87 (operator, 2026-12-27): a blob's text taken only where it is what its id says, and what a file was found to do remembered by the text read; `newestForMain` also judges the ends of persons' yeses, so main is not stuck after a yes to all that was asked; the move says when it waits for a yes that no open question asks, and tells a person when that, or a door that cannot check the newest work, lasts; a notice when the updater's door could not check a new version for a day; a file too busy to read gets its own recommendation.
- [x] The lead's point 1(c) on ed9e3d29 (operator, 2026-12-27): git's answers about trees and commits that the door keeps live for one run of the door only (a move of main, a day's question, the operator's command); checked blob texts are still kept across runs; a test for the end of a held merge's yes.
- [x] The reviewer's point on 6ebb85eb (operator, 2026-12-27): a run of the door is closed when it ends, so work it started that goes on after it remembers nothing of it.
- [x] The independent look at the join e2c0afc5 (lead's decision of 2026-12-27): the app's undo run keeps a person's "Undo it" and every other request added or changed while its checks ran (it replaces only the requests it started with, in one write at its end), takes out no change a person let in meanwhile, and says "You said no" only where a person did.
- [x] The report of 5d55be5b (lead's decision of 2026-12-27): the app's own undo of a merge it kept after a stop takes nothing out where a person let the change in while its checks ran, and a newer no given during an undo's checks is carried out at the next run (tested).
- [x] GitHub CI in parts (lead's order of 2026-12-28): the unit tests run in eight parts side by side, split by measured time so that each file runs in exactly one part, a last job fails unless every job passed, every job has a time limit, and a test's limit is 120 s.
- [x] GitHub CI in parts, second step: `tests/must-ask-main-door.test.ts` and `tests/integration-branch.test.ts` cut into three files each by their describe blocks, unchanged, with one helper file each, so that no part waits on one long file; `tests/integration-review.test.ts` stays whole.
- [x] GitHub CI in parts, after the join 660ffdba: weights from the complete run (eight parts), every part checks first that the parts together run each test file once, and the limits of 60 s and 30 s left in `tests/must-ask-main-door.test.ts`, `tests/must-ask-effects.test.ts` and `tests/owners-consult.test.ts` are 120 s.
- [x] Git in the app's image (operator, 2026-12-28): after a stop, the app puts back a missing `rf/integration` only where git says the name is no symbolic ref, so a symbolic ref to a missing branch stops the run with its notice on every git version (git 2.47.3 in the image would have replaced it); what the door and the main move rely on in git was tried on 2.47.3 and 2.56.1 alike.
- [x] The last look at the join 68f567bb (lead's decisions of 2026-12-28): "Undo all that can be undone" undoes only what the question offered to undo; main's move waits quietly while an undo a person asked for is under way; the operator's notice that a refused change must be taken out closes once its no ended; main's move says the true reason where no answer clears what holds it; five more findings written down as gap op-look-1.
- [x] The last look at 68f567bb, fourth point (lead's decision of 2026-12-28): where a yes covers work main cannot reach by itself and later work changed the same file, the day's question asks the whole way from main once more, saying so.
- [x] End edits of the join (operator, 2026-12-28, documents only): the acceptance of s-1606 recorded, twelve sentences of earlier change-log lines corrected as the lead approved, three pointers between doubled lines, items (4) to (8) in op-rec-2, and the citations of these lines taken again on operator/join-b3 at 73890c92.
- [ ] Next design: a change on the shared branch the app did not make, settled by a person's yes or no in the app; it includes the two holds that offer no Allow today, where the app cannot match the work to what is in `rf/integration` and where GitHub does not have the commit a person's acceptance brought in

## it-1019: finished sessions are listed apart, with how long they have waited (s-1608, 2026-12-26)

- [x] it-1019: the sessions collector lists executing sessions with no live process whose last turn finished successfully in their own section, longest wait first, with the time since that turn ended (`lib/playbooks/collectors/sessions.ts`; `tests/playbooks-collectors.test.ts`). The stalled count is unchanged since it-1018
