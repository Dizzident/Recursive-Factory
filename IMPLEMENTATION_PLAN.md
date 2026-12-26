# Recursive Factory Implementation Plan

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

### 1) Administrator Setup and User Management
- [x] Implement internal OAuth login screen and post-login routing
- [x] Implement global route guard for unauthenticated access
- [x] Implement role-based route restrictions for `/admin`, `/agents`, `/improvement-pipeline`
- [x] Implement admin dashboard with user management tab
- [x] Implement invite user modal with email validation and role selection
- [x] Implement edit user role modal and deactivate action
- [x] Implement system settings tab and save feedback states
- [x] Seed internal users with default credentials (`admin/admin`) and disable automatic third-party onboarding

### 2) Project Initialization and GitHub Integration
- [x] Implement projects list view with status/activity/repository link
- [x] Implement create project modal with required field validation
- [x] Implement GitHub org/account selector and permission checkbox requirement
- [x] Implement create project flow that initializes parent repository metadata
- [x] Implement redirect to new project overview on success

### 2.1) Internal OAuth 2.0 Authorization Server
- [x] Implement `GET /api/oauth/authorize` with redirect-based login continuation
- [x] Implement `POST /api/oauth/token` for authorization code and refresh grants
- [x] Implement PKCE verification (`plain` and `S256`) for authorization code exchange
- [x] Implement refresh-token rotation and access token expiration behavior
- [x] Implement `POST /api/oauth/introspect` and `GET /api/oauth/userinfo` endpoints
- [x] Add automated tests for code exchange, PKCE verification, and refresh-token rotation

### 3) Autonomous Development Session
- [x] Implement project overview screen with stats/actions/recent lists
- [x] Implement session creator with agent selection, prompt, context linking
- [x] Implement session runner refinement mode (chat back-and-forth)
- [x] Implement plan approval panel (approve/reject)
- [x] Implement execution mode with streaming terminal-style logs
- [x] Implement completed/failed states with banners and next actions
- [x] Implement role-gated “View Full Log” action

### 4) Post-Session Reflection and Improvement
- [x] Implement session-end hook in app logic (on completed/failed transition)
- [x] Persist reflection output on session records
- [x] Generate improvement tasks from reflection data
- [x] Implement improvement queue with filters and detail view
- [x] Implement approve/reject/manual deployment actions and status transitions

### 5) Investigation and Deep Dive
- [x] Implement investigation query UI with scope selector
- [x] Implement streamed results view with syntax-highlighted snippets
- [x] Implement export report as markdown
- [x] Implement close/reset workflow

### 6) Agent Management (Power User)
- [x] Implement agents list/details split view
- [x] Implement create agent modal (v1.0.0 initialization)
- [x] Implement editable prompt/tools fields and draft state
- [x] Implement save version note modal and version history updates
- [x] Implement run test suite simulation with success/failure feedback

### 7) Project Detail Areas
- [x] Implement project sessions list with status/agent filters
- [x] Implement repositories list and repository detail tabs
- [x] Implement session touchpoint linkage in repository sessions tab
- [x] Implement documentation wiki read-only split view
- [x] Implement markdown rendering and breadcrumb path navigation
- [x] Implement project settings modal (API key/docs sync/external access) and persist project-level settings
- [x] Implement session context linking (previous sessions/repositories + scope toggles) and persist on session records

### 8) Shared UX and Quality
- [x] Build main navigation, project sub-navigation, profile menu, and global footer
- [x] Implement status badges, toasts, empty states, loading states, and error states
- [x] Ensure desktop/mobile responsive behavior for core screens
- [x] Add minimal tests for access control and key journey transitions
- [x] Add basic seed data and utilities for deterministic demo behavior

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

### 10) Persistence and Secure GitHub App Settings
- [x] Migrate app data access from in-memory structures to SQLite using `better-sqlite3`
- [x] Enforce runtime database separation between app/dev and test execution
- [x] Add encrypted-at-rest storage for GitHub OAuth app credentials
- [x] Add Projects page settings modal for GitHub credentials (`admin` + `power_user`)
- [x] Add `GET/PUT /api/settings/github-app` endpoint for settings retrieval and updates
- [x] Update GitHub OAuth/connect flows to read credentials from secure application storage

### 11) Project Deletion Safety Flow
- [x] Add two-step delete dialog with exact project-name confirmation in Project Settings
- [x] Add optional `Delete repositories` toggle defaulted to off in delete flow
- [x] Add confirmation-step consequence messaging based on repository deletion toggle
- [x] Add `DELETE /api/projects/:projectId` endpoint with validation and error mapping
- [x] Add transactional project deletion domain logic with role + membership checks
- [x] Add optional remote repository teardown (parent + modules) with failure-safe abort behavior
- [x] Add tests for local-only deletion, remote deletion, authorization, and failure rollback

### 12) New Project Initialization Gate and Kickoff Chat
- [x] Persist project-level initialization prompt metadata and helper logic for parent-only projects
- [x] Gate project overview/sessions with a prominent Initialize Project flow
- [x] Add mock Claude chat-style initialization page for kickoff prompt submission
- [x] Enforce `/sessions/new` redirect until project initialization is complete
- [x] Add tests for initialization required/complete behavior across repository states

### 13) Two-Phase Initialization With Repo Suggestion and Mock Files
- [x] Add deterministic repository-name suggestion from kickoff prompt
- [x] Split initialization into kickoff submission and final completion steps
- [x] Create module repository on completion and persist selected repository reference on project
- [x] Generate and persist mock `CLAUDE.md`, `AGENTS.md`, and `implementation_plan.md` file records
- [x] Materialize generated mock files during repository checkout
- [x] Expand tests for two-phase gating and generated-file checkout output

### 14) Admin Repository Deletion Flow
- [x] Add domain deletion logic for child repositories with admin-only guard and typed-name confirmation
- [x] Add `DELETE /api/projects/:projectId/repositories/:repoId` endpoint with error mapping
- [x] Add repository detail danger-zone UI and modal delete dialog for admins
- [x] Add optional remote GitHub repository deletion checkbox in dialog
- [x] Ensure child deletion updates parent submodule registry
- [x] Add domain + API tests for repository deletion success/failure paths

### 15) Runtime Git Checkout and Submodule Orchestration
- [x] Add runtime git service for project layout, parent clone/update, submodule add/sync, and parent commit/push
- [x] Materialize parent repository under `<storagePath>/<projectId>/repo` during project initialization
- [x] Apply transactional child repository orchestration (remote create, local submodule add, parent commit/push, rollback on failure)
- [x] Migrate legacy `modules/*` submodule paths to root-level paths during child creation workflows
- [x] Update checkout API/domain flow to default to configured system storage path and return expanded checkout metadata
- [x] Add/adjust integration tests for runtime checkout path creation and legacy submodule migration

### 16) Child Repository Deletion Git Submodule Sync
- [x] Remove child submodule from checked-out parent repository during child deletion
- [x] Commit and push parent repository after submodule removal with deterministic commit message
- [x] Require GitHub authorization for parent git sync even when remote child deletion is disabled
- [x] Abort DB deletion on git sync failure and return `git_failure`
- [x] Add API mapping and UI generic error handling for internal deletion failures
- [x] Expand deletion tests for auth requirement, git failure rollback, and API `git_failure` mapping

### 17) Robust Structured Logging and Retention
- [x] Add centralized logger with scoped API (`getLogger`) and request context support
- [x] Add file + console transports with daily rotation and 14-day retention
- [x] Add metadata redaction and stable error serialization helpers
- [x] Add host-persisted Docker log bind mounts and log environment defaults
- [x] Migrate server/runtime call sites from `console.*` to structured logger usage
- [x] Add request lifecycle logging to high-traffic API routes and server actions
- [x] Update `AGENTS.md` with required logging style and policy

### 18) Project-Scoped Claude Max Login Terminal
- [x] Add terminal dependencies (`@xterm/xterm`, `@xterm/addon-fit`, `node-pty`) and integrate xterm global styles
- [x] Add project-scoped Claude login access guard (`admin` + `power_user`) for API routes and page
- [x] Implement in-memory PTY auth terminal store with one-session-per-user/project reuse
- [x] Implement PTY session idle timeout expiration + cleanup and explicit session end operation
- [x] Add API routes for terminal session start, stream, input, resize, verify, and session end
- [x] Add Project Settings launch action for Claude Max sign-in and success/error banners
- [x] Add dedicated `/projects/[projectId]/claude-login` xterm UI with bottom verification button
- [x] Restrict terminal command surface to `claude auth login` under project Unix identity
- [x] Extend auth resolver probe options with `uid`, `gid`, `cwd` support
- [x] Update `/api/claude/stream` auth resolution to use project user env/identity context
- [x] Add tests for resolver passthrough, terminal store lifecycle, and new Claude login API guards/status handling
- [x] Run verification: `npm run build`
- [x] Run verification: `npm test`
- [x] Run verification: `npm run docker:build`
- [x] Run verification: `npm run docker:up`

### 19) Maintenance Pass (2026-12-21)
- [x] Replace raw `console.error` calls in `app/components/claude-auth-terminal.tsx` with the client logger
- [x] Remove obsolete `next lint` script (removed in Next.js 16; no ESLint configured)
- [x] Update dependencies within declared semver ranges (Next 16.5, React 19.3, better-sqlite3 12.11, vitest 4.1) and clear `npm audit` findings
- [x] Refresh `CURRENT_STATUS.md` and the technical stack summary
- [x] Run verification: `npm run typecheck`, `npm test`, `npm run build`, `npm run docker:build`, `npm run docker:test`, deploy container (host port now configurable via `RF_HOST_PORT`, default 3000)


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

### 22) Dependency and Platform Upgrades (2026-12-21)
- [x] Container base `node:22-bookworm-slim` -> `node:24-trixie-slim`; always pull the base image on build (local + CI)
- [x] CI actions: checkout v7, setup-buildx v4, upload-artifact v7
- [x] `@types/node` aligned with the Node 24 runtime; npm `allowScripts` approvals for native modules (better-sqlite3, node-pty)
- [x] vitest 4 -> 5; better-sqlite3 12 -> 13 (N-API) and `@types/better-sqlite3` 9
- [x] TypeScript 5.9 -> 7.1 (`baseUrl` removed; confirmed `next build` still fails on type errors)
- [x] Tailwind 3 -> 4 via the official upgrade tool, verified by full-page screenshot diffs of 16 screens against the v3 build
  - No v3 compatibility shims: added a `border` theme color for the `border-border` class (it never existed under v3 and only showed the default gray); buttons keep a pointer cursor as an explicit design rule
  - Accepted differences: no phantom gap above forms that start with a hidden input (matches the mockups), 2px shorter session table rows (v4 relative line heights)
- [x] Run verification: typecheck, `npm test`, `npm run build`, `npm run docker:build`, `npm run docker:test`, deploy container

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

## 25) Improvement queue (2026-12-21)

- [x] it-503: test suite is hermetic (global setup points RF_* paths at a per-run temp dir; Docker/CI values kept)
- [x] it-504: AGENTS.md section "Working in a Recursive Factory session"
- [x] it-505: execution prompt tells the agent to check for already-finished work before starting
- [x] it-507: session environment notes (no RF_* / secrets, npm ci, git identity, verify CLI flags) in AGENTS.md
- [x] it-508: re-submitted tasks are reported as done when the work and passing tests already exist
- [x] it-511: redactText hardened against a shared corpus (tests/fixtures/redaction-corpus.ts), patterns shared with the logger (lib/logging/redaction-patterns.ts), app_logs collector passes structured summaries only
- [x] it-510: real CLI results recorded with Claude Code 2.1.353 in tests/fixtures/claude-cli/ (normal, --json-schema, budget-stopped) drive the one-shot parsing tests; they showed a budget-stopped run reports zero tokens in `usage`, so token counts now come from `modelUsage`. Recorded by the operator: the `claude` command an agent runs inside a session has no login
- [x] it-509: no-browser render tests for /playbooks, /playbooks/new, /playbooks/[id] and the attention panel (tests/playbooks-pages.test.tsx)

- [x] it-540: session status labels live in `lib/session-status.ts`
  - [x] Shared label map used by the badge, sessions filter, dashboard, project page and new-session page
  - [x] Tests: every status has a label and the displays use it (`tests/session-status.test.tsx`)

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

### 31b) Agent session rules (it-512, it-513, it-519, it-533, it-543)
- [x] it-512: AGENTS.md session section asks for `npm run typecheck` and `npm test` before committing and no test artifacts left behind
- [x] it-513: AGENTS.md session section says `rm` and `sudo` are denied; a test keeps this in step with `DEFAULT_DISALLOWED_TOOLS`
- [x] it-543: AGENTS.md session section says to grep `lib/mock-db.ts` for existing helpers before adding an exported one, keeping their hashing, encryption and redaction
- [x] it-519: AGENTS.md session section says to prefer Write/Edit and to verify that scripted edits and heredoc files were applied
- [x] it-533: AGENTS.md session section says to keep debug scratch files out of the working tree in private `mktemp -d` directories without secrets, and to typecheck after each file of a multi-file edit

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

## 34. Improvement queue (2026-12-22)

- [x] it-527: deleting a project removes its intervention policy, autopilot audit entries and failure counters (decision items were already removed with its attention items; now covered by a test)
- [x] it-557: the running-session view returns Session status values (`pending_input`), and the dashboard no longer converts them
- [x] it-579: the test run uses one per-run temp root (`rf-run-*`) as TMPDIR and removes it afterwards
- [x] it-570: `AGENTS.md` says to check for test leftovers with a private TMPDIR, counted by prefix, instead of listing the shared /tmp
- [x] it-569: a test run fails when anything is left in its per-run TMPDIR; tests create directories with `makeTempDir` (`tests/temp.ts`, removed after each test) and await the children they start
- [x] it-571: every session's execution prompt asks for typecheck and tests before each commit, no leftover artifacts, and names the denied commands from the same list as `--disallowedTools`; `rm` and `sudo` are always denied
- [x] it-588: the GitHub token is given only to git running as the separate `rf-git` user in private mirrors (`lib/git-network.ts`, decision 0010). Not verified: the two-user isolation check (`scripts/check-git-token-isolation.mjs`), Docker build and deployment (operator)
- [x] it-559: already in place through it-557; only the unused `RunningSessionView` type in `lib/types.ts`, which still said `pending`, was removed

## it-560: see a regression-guard test fail

- [x] The session execution prompt asks agents to see a new regression-guard test fail before claiming it guards something

## Improvement tasks from s-1213

- [x] it-553: the agent host runs a compiled bundle (already in place: `scripts/build-agent-host.mjs`, `dist/agent-host.js`; not verified in real Docker)
- [x] it-555: replay reads through the event-log offset index (already in place: `lib/claude/event-log-index.ts`)
- [x] it-554: paused conversation alert for project members, and paused/resuming state on the project and session pages

## Improvement tasks from s-1213: working rules

- [x] it-551: `AGENTS.md` warns that parallel sessions can take the same data schema version: version-agnostic assertions, self-contained steps, and a renumber check after merging `rf/integration`
- [x] it-552: the execution prompt asks for a commit per plan phase and a one-line status before long tool runs, keeping the secret and hard-stop limits

## Improvement tasks from s-1209 and s-1210

- [x] it-517: `docs/PLAYBOOKS.md` states that only the `standard`, `power_user` and `admin` roles exist (no read-only project role; a role that is read-only would need its own approved task), with an exhaustive role test
- [x] it-518: `docs/PLAYBOOKS.md` lists where `redactText` is applied; a test checks that ordinary session text survives redaction while email addresses are removed
- [x] it-521: the failure-triggered review runner test injects `startReview` and no longer launches a real reviewer run

## Improvement tasks from s-1215, s-1214 and s-1217

- [x] it-539: the planner is told which of the root `package.json` test, typecheck and lint scripts exist, and names the missing ones
- [x] it-542: the planner is asked to confirm file names in the base code and to write "verify on the base branch" instead of schema version or plan section numbers
- [x] it-558: proof that a new regression test can fail (already in place under it-560; no change)

## Improvement tasks from s-1226 and s-1230: temp directories

- [x] it-582, it-601, it-604: already in place through it-579 and it-569; no test code changed. Verified 2026-12-22: the full suite (1220 passed, 3 skipped) left nothing in a private TMPDIR, and typecheck passed (lint: 0 errors, 4 warnings)
- [x] it-608: already in place through it-579 and it-569; no test code changed. Verified 2026-12-22: the full suite (1235 passed, 3 skipped) left nothing in a private TMPDIR, and typecheck passed (lint: 0 errors, 4 warnings)
- [x] it-618: already in place through it-579 and it-569 (the redirect is in `tests/global-setup.ts`, so none was added to `tests/env-setup-lib.ts`); no test code changed. Verified 2026-12-22: the full suite (1235 passed, 3 skipped) left nothing in a private TMPDIR, and typecheck passed (lint: 0 errors, 4 warnings)

## it-589: environment of maintenance commands

- [x] `runAllowlistedCommand` (Claude auto-update, deployment version check, npm audit) passes only an allowlisted environment to npm and claude (`tests/scheduler-command-env.test.ts`). Not done: npm still runs as root and `@latest` is not pinned; not verified in the container; deployment (operator)

## it-633: one script for the test leftover check

- [x] `npm run test:leftovers` (`scripts/check-test-leftovers.mjs`) runs the tests in a private TMPDIR and fails on failed tests or leftovers; `AGENTS.md` points at it (`tests/check-test-leftovers.test.ts`). Run by hand: CI and the finished-work checks are unchanged

## Improvement tasks from s-1273

- [x] it-623: sessions deny two command patterns for the paid smoke check, and `AGENTS.md` names it. The patterns are not a wall, and are live only after the operator redeploys the app and agent host
- [x] it-655: false positive. `scanTextForSecrets` on `lib/claude/oauth-token-store.ts` matches only line 5 ("secret-named key with a literal value"); nothing to move or rotate, no code change
- [x] it-661: the planner is told to follow the repository's agent instructions for verification steps and not to add steps that contradict them
- [x] it-681: npm scripts named in returned plan steps that the plan copy's root `package.json` lacks are noted as assumptions (plain text match; nothing is rewritten or blocked)

## Improvement tasks from s-1275

- [x] it-639: the execution prompt says to see a regression test fail by writing it before the fix, or another way that never weakens a safety check in the working tree, else to report it as not seen to fail
- [x] it-645: `AGENTS.md` says saved test output goes in a second `mktemp -d` directory
- [x] it-673: the reflection prompt asks to check the integration checkout for an existing fix before listing an application improvement. Not tried with a real Claude run; the 10-turn limit is unchanged; projects without an integration checkout get "could not be checked"
- [x] it-677: the send-back message asks for an ancestor check against `rf/integration` and the SHA merged

All four are instructions to agents: tests check the wording, nothing enforces it.

## Improvement tasks from s-1240

- [x] it-622: `AGENTS.md` says a session may or may not have a Claude login, forbids real `claude` calls from a session and plans them as a step a person runs (`tests/agents-instructions.test.ts`). A written rule only; nothing enforces it

## Improvement tasks from s-1228 and s-1234

- [x] it-610: `AGENTS.md` says to print only the tail of saved test output and to check the test command's own exit status. The proposed before-and-after /tmp comparison was deliberately left out: `AGENTS.md` forbids listing /tmp
- [x] it-613: `AGENTS.md` asks for a security change-log line in the same commit; the app skips its follow-up task when the session's diff already adds its own line (`tests/owners-review.test.ts`)

## Improvement tasks from s-1249 and playbook run pr-0mxyap1bf01i0274

- [x] it-640: only project members can acknowledge or dismiss `membersOnly` attention items, administrators included (`resolveAttention`, `tests/playbooks-actions.test.ts`)
- [x] it-654: false positive; the other five flagged actions in `app/(workspace)/playbooks/actions.ts` check the caller, no handler changed for this task:
  - `acknowledgeAttentionAction`: `resolveAttention` (signed-in user and project check, tightened by it-640)
  - `gradeRunAction`, `markReferenceExampleAction`: `requireManager` and `runForManager`
  - `removeReferenceExampleAction`, `restorePlaybookVersionAction`: `requireManager` and `playbookForManager`

The authorization scan does not know these helpers and will keep flagging the handlers; `scanAuthz` is unchanged.

## Improvement tasks from s-1232, s-1234 and s-1244: temp directories

- [x] it-586, it-612, it-626: already in place through it-579 and it-569 (`tests/global-setup.ts`, `tests/temp.ts`, `tests/setup.ts`, `isolateTempDir` in `tests/agent-host-harness.ts`, `tests/temp-guard.test.ts`); no test code changed. Verified 2026-12-22: the full suite (1296 passed, 3 skipped) passed with its leftover check on the per-run TMPDIR, and typecheck passed (lint: 0 errors, 4 warnings)

## it-644: leftover check sees the agent-host core and stream test files

- [x] it-644: `isolateTempDir` is removed; the harness's users create directories with `makeTempDir`, including the stream test's mocked workspace (`tests/temp-guard.test.ts` guards this). The first full run after the change reported no leftovers, so there was nothing further to fix

## it-664: progress notes at set points

- [x] it-664: the execution prompt asks for a one-line status message after each commit and before any full test run, replacing the request before long tool runs. Instruction wording only; not tried in a real Claude run, and not live until the operator redeploys

## Improvement tasks from s-1249: planning prompt and testing note

- [x] it-641: the planning prompt asks a change that limits who sees an item to list every read and write path, who is allowed for each, and a refusal test for acting on it (`tests/session-plan.test.ts`). Instruction wording only; nothing checks the returned plan, and not tried in a real Claude run
- [x] it-642: `AGENTS.md` says the test database is reset in `beforeEach`, what page render tests mock, and to run the tests that import a changed shared page (`tests/agents-instructions.test.ts`). A written rule only

## Improvement task from s-1294: security claims and agent-writable paths

- [x] it-696: `AGENTS.md` says to assume an agent can change a path it can write between a root check and use, and before finishing to verify absolute security claims against the code, state remaining races or exceptions and record them as threat-model known gaps (`tests/agents-instructions.test.ts` checks only that the text is there). A written rule only: the app does not enforce it, and it has not been tried in a real Claude run

## Improvement tasks from s-1251: owner notes and shared-log conflicts

- [x] it-670: owner review text is cut between sentences with a visible marker, one reason may be 2,000 characters and a task keeps 36 owner notes (`truncateAtSentence`, `tests/owner-notes-truncation.test.ts`). The s-1251 cut is assumed to be the old 600-character limit; not reproduced from that run
- [x] it-675: integration keeps both sides' additions to `docs/security/change-log.md` and this file; anything else goes back to the session, except that this repository now union-merges both files in git itself, so the app's rule acts only in projects without those attributes (`lib/integration-additions.ts`, `tests/integration-branch.test.ts`, real git, skipped as root). Not live until the operator redeploys the web app
- [ ] it-653: non-root app user and published port. Proposal only (`docs/proposals/non-root-app.md`): a person and the Security owner decide; the port is the operator's change
- [ ] it-671: unprivileged user for the Claude update and npm audit. Task plan only (`docs/proposals/maintenance-user.md`): someone has to queue it

## Improvement tasks it-657, it-658, it-660, it-663 (s-1301)

- [x] it-657, it-660: `syncPlaybookSchedules` also removes stored `playbook:` schedule rows nothing wants; run history is kept (`tests/playbooks-schedule.test.ts`)
- [x] it-658: the review collector places proposals and ungraded runs first and shares the 24,000 characters by need; config text gets what is left (`tests/playbooks-review-cap.test.ts`)
- [x] it-663: redaction keeps the user `git` in an SSH remote with a repository path, a loosening approved by a person (`tests/playbooks-redaction.test.ts`, security policy §5, threat-model gap 25)
## Improvement tasks from s-1284 and s-1283: scan helpers and the weakening check

- [x] it-690: `scanAuthz` counts a call to a same-file `function` helper only when that helper's own body makes a recognised check, and reads only the handler's own body with comments and literals blanked (`tests/owners-security.test.ts`). Helper chains, arrow-function and imported helpers, and `.tsx` helpers stay flagged
- it-694: declined by the deciding person (2026-12-22); the weakening check and decision 0012's threat-model rule are unchanged
- [x] it-707: `AGENTS.md` asks a change-log line for a weakening to say so and name who accepted it and when (or that no person has yet), and any count or "all X do Y" claim to show how it was measured or list the items (`tests/agents-instructions.test.ts`). Guidance only; the app does not check it
## Improvement tasks from s-1287: integration conflicts, reflection cost, queue triage

- [x] it-646 / it-650: the conflict log entry names the session, branches and files (playbook log summaries pass a restricted subset), worktree sessions merge `rf/integration` before reporting done, and `run-data-upgrades.mjs` shares the schema dispatch area. The merge step is a written rule only
- [x] it-647: reflection at most once per session, on `sonnet` with a 0.50 USD cap, skipped under 0.25 USD of session work; the cost summary compares it with the tasks reflections filed. Not tried in a real Claude run
- [x] it-672: duplicates merge before dispatch; likely already-fixed tasks wait for a person (`close_task`). Matching is by words and files, without a model call
- [x] Owner notes: every task status change requires membership of the task's project
- [ ] A person: merge `rf/integration` into main once it is clean and deploy; compare real reflection cost and accepted tasks before and after

## Improvement task it-706 (s-1305): commits gated on the checks

- [x] it-706: the execution prompt's before-commit rule asks for typecheck and tests to be chained to the commit with `&&`, never separated by `;` or by only printing the exit code (`tests/session-plan.test.ts`). Instruction wording only; nothing checks how a commit was made, not tried in a real Claude run, and not live until the operator redeploys

## Improvement tasks it-674, it-678, it-679, it-683 (s-1303)

- [x] it-674: send-back messages name the `rf/integration` commit and, for conflicts, the files as of that commit; the completion check also refuses grafts, shallow checkouts, replace refs and a missing saved commit (`lib/integration-handback.ts`, `tests/integration-handback.test.ts`)
- [x] it-678: an operator check runs the Claude auto-update once in the deployed container and confirms the npm prefix (`scripts/maintenance-check.mjs`, README, `tests/maintenance-check.test.ts`)
- [x] it-679, it-683: queued tasks that look already done get a verify-first note from deployed tasks, ticked plan entries and commit subjects; nothing is closed or skipped (`lib/autonomy/prior-work.ts`, `tests/prior-work.test.ts`). Closing without a session needs a person's written confirmation, as a separate change
- [ ] A person: after deploying, run `docker compose exec app node dist/maintenance-check.js`
## Improvement task it-711 (s-1311): integration conflicts on the plan and security documents

- [x] it-711: `AGENTS.md` asks a session to edit only its own task's plan checkboxes and to append Known gaps without renumbering; tests check both rules, the gap numbering, and that integration never resolves the threat model or host safety list itself. The checkbox and gap rules are written only, not enforced by the app, and threat-model conflicts can still happen and go back to the session

## Improvement task it-680 (s-1313): commands that wait on stdin

- [x] it-680: the session notes in `AGENTS.md` say not to run a command that reads stdin with nothing feeding it, to run multi-step scripts with `< /dev/null`, and to give each step of a long loop its own `timeout` (`tests/agents-instructions.test.ts`). Written rule only; not enforced by the app and not tried in a real Claude run

## Application update it-701 (s-1315): the integration merge and agent-writable git config

- [x] it-701: the integration merge refuses while git config or `.git/info/attributes` can replace how files combine, keeps the session queued and asks a person
- [x] it-701: the merge command pins the remaining merge settings and reads `.gitattributes` from the committed tree
- [x] it-701: threat model, policy, flows, decision 0003, parallel-sessions note and change log updated

## Application updates it-665 and it-666 (s-1321): git mirror cleanup and review of lib/git-network.ts

- [x] it-665: deleting a project or repository, and rolling back a failed creation or import, removes its git mirrors (`lib/git-network.ts`, `tests/git-mirror-removal.test.ts`). Not verified with two real users or in the deployed container
- [x] it-666: the Security owner reviews `lib/git-network.ts` (template and data upgrade), and the git runtime risk and area patterns name it

## it-716: redaction time on long text (s-1326)

- [x] it-716: `redactText` and the log token shapes redact 1 MB of unbroken text quickly, with the same output as before (`tests/playbooks-redaction-performance.test.ts`)
## Application update it-712 (s-1322): GitHub CI watch

- [x] it-712: scheduled read-only CI watch of `rf/integration` and the default branch, one deduplicated fix task per failing test set with marked excerpts, result on the project page, deployment collector reads both branches (`lib/ci-watch/`, `lib/untrusted-text.ts`, `tests/ci-watch*.test.*`)
- [ ] it-712, for a person: after deploy, check the watch against real GitHub (nothing was tried against it), including that the log redirect host is one `lib/github.ts` allows

## Application update it-697 (s-1328): held-back protected files

- [x] it-697: review pushes leave out `.github/**` and CODEOWNERS changes, a person is asked to apply them, and the worktree is kept until the default branch has them (`lib/git-protected-paths.ts`, `lib/held-files-decision.ts`, `tests/git-protected-push.test.ts`, `tests/held-files.test.ts`). Not tried against real GitHub
- [ ] it-697, for a person: after deploy, re-run `scripts/check-git-token-isolation.mjs` (not run) and confirm GitHub accepts the first real filtered push
## Application update it-516 (s-1331): cleanup in commit chains

- [x] it-516: `AGENTS.md` says never to put `rm` or other cleanup in a command chain that commits (`tests/agents-instructions.test.ts`). A written rule only; nothing enforces it

## Application update it-698 (s-1329): links in project folders

- [x] it-698: the git identity, token file, checkout materialisation, submodule file work, working-directory creation and plan reader run as the project user (`lib/project-files.ts`, `tests/project-file-links.test.ts`). Remaining root reads and the rollback delete are in threat-model gap 23; the user switch is only tested as root (CI), not on the live host
## Application update it-528 (s-1332): budget check before resumes and plans

- [x] it-528: dispatched plans, plan revisions and recovery resumes check the budget and ask a person when over it; "Allow it" covers one revision or restart (`lib/autonomy/{guards,dispatcher,recovery,continuations,turns}.ts`). Not covered: a person's own plan request, "Try again" and the agent host's resume. Tried with fakes only
## Application update it-724 (s-1336): linear glued JWT rule for CI excerpts

- [x] it-724: CI excerpts redact glued JWTs with a linear rule (`GLUED_TOKEN_SHAPE_PATTERNS`), compared with the earlier rule by a seeded differential test and timed on 1 MB inputs
## Application update it-667 (s-1335): automated token isolation check

- [x] it-667: the two-user token isolation check runs after every `scripts/deploy-web.sh` run and in CI on a fresh temporary root (`scripts/check-git-token-isolation.mjs`, `scripts/git-token-isolation-layout.mjs`, `tests/git-token-isolation.test.ts`, threat-model gap 1). Not verified: the real CI run, the real deploy run (operator), the Docker build and the root-only tests

## Application update it-713 (s-1323): UX Designer owner

- [x] it-713: UX Designer owner (`docs/design/**`, weekly check, UX review step, data schema v17, mockup hard stop, route-path plan routing; `tests/ux-designer-owner.test.ts`, `tests/ux-designer-workflow.test.ts`, `docs/decisions/0021-ux-designer-owner.md`). Tested with fakes only
- [ ] it-713, later: the owner's first real run proposes `docs/design/**` (needs a real Claude call); visual checks of rendered pages and the joint owners' review are separate tasks

## Application updates it-567, it-581, it-587, it-593 (s-1341)

- [x] it-581: "I'm blocked" (straight or curly apostrophe) and "I am blocked" count as an agent asking for a person
- [x] it-587: remove the never-applied `maxLines` risk limit
- [x] it-593: finished work runs `npm run lint`
- [x] it-593: integration and CI run `npm run lint`
- [x] it-567: closed sentence forms replace the hard-stop exception lists
## Application update it-730 (s-1349): derived-commit records survive a restart

- [x] it-730: derived review-commit records are kept in the app database and the mirror refs are rebuilt from them before a review push is compared (`lib/git-derived-records.ts`, `tests/git-protected-push.test.ts`, `tests/git-derived-records.test.ts`)
- [ ] it-730, for a person: after deploy, confirm the token isolation check passed (`scripts/check-git-token-isolation.mjs`) and that GitHub accepts a real filtered push; a branch whose tip is already an unrecorded derived commit may need one more "ours" merge
## Scaffolding update it-729 (s-1348): check approval conditions before reporting done

- [x] it-729: the execution prompt carries the approver's note and asks for a condition-by-condition check against code and tests; optional conditions input on plan approval (`tests/plan-conditions.test.ts`, `tests/autonomy-actions.test.tsx`)

## it-728: npm audit as the project user

- [x] it-728: the Security audit runs `npm audit` as the project's user with the maintenance environment, on a copy of the committed package files; every failure reads as unknown (`tests/npm-audit-project-user.test.ts`). Not done: a real audit in the deployed container and the token-isolation recheck (operator)
## Scaffolding update it-733 (s-1354): check citations and "all" claims by search

- [x] it-733: `AGENTS.md` session rules ask to search cited files and the whole set before committing citations or "all", "only", "none" or "except" claims; a written rule only, not enforced by the app (`tests/agents-instructions.test.ts`)

## Scaffolding update it-732 (s-1353): finished-work reviewers see the verified approval note in full

- [x] it-732: owners reviewing finished work see each approval note from the decision records up to 4000 characters, quoted; a cut note turns an approval into a question; the plan step's text is left out of their workflow notes (`tests/owners-review.test.ts`, `tests/workflows-delivery.test.ts`)

## Application update it-714 (s-1330): Owners' joint review

- [x] it-714: owners' chat record, storage (data schema v19) and members-only panel on the project page
- [x] it-714: ask-before-start tasks, owners' review notes in the brief, dispute decision
- [x] it-714: joint review, reply and chair owner calls; `owners-review` workflow (ships switched off), limits in code
- [x] it-714: tests with fakes, documents and security records
- [ ] it-714, for a person: run `npm run smoke:reviewer-schemas`; only after it passes switch the workflow on, then read the first run's output
## Scaffolding update it-736 (s-1356): plans put weakenings to the approver as a choice

- [x] it-736: the planning prompt asks for any weakened result or widened access as an explicit approver choice with a fail-closed option, which the builder is to take when no person has accepted it (`tests/session-plan.test.ts`). Wording only: nothing checks that the planner did so, and a `Weakening to accept:` line is not itself a reason to ask a person (it-752); not tried in a real Claude run; not live until the operator redeploys.
## Scaffolding update it-749 (s-1357): read the code before documenting what it does

- [x] it-749: `AGENTS.md` session rules ask to read the code paths before committing a document line about what app code does or does not do, `Enforced by` cells included; a written rule only, not enforced by the app (`tests/agents-instructions.test.ts` checks only the wording)

## Application update it-758 (s-1362): record that the containers run as root

- [x] it-758: the containers running as root are an open threat-model Known gap, with a test of the facts it states (`tests/container-root-gap.test.ts`). Only the record and its test: accepting the risk is a person's decision, and the narrower-privilege helper stays with the it-653 line

## Application update it-766 (s-1365): the container gap's test checks all the compose facts

- [x] it-766: `tests/container-root-gap.test.ts` also fails if the agent host gains an app secret, an `env_file` or settings from elsewhere, or if it or the app loses the data, code or homes mount, or the app's database leaves the data volume. Test only; gap 39 is unchanged

## Scaffolding update it-767 (s-1367): what a change-log line for a builder instruction must state

- [x] it-767: `AGENTS.md` session rules say what a change-log line for a new or changed `builder-instructions.md` rule must state; a written rule only, not enforced by the app (`tests/agents-instructions.test.ts` checks only the wording)

## Application update it-719 (s-1340): no record task for a session the change log already has

- [x] it-719: no `Record security change from <session>` task is created, and a queued one is closed or put to a person before dispatch, when the change log on `rf/integration` already has that session's line (`lib/playbooks/owner-review.ts`, `lib/autonomy/dispatcher.ts`)
## Scaffolding update it-768 (s-1368): plans include the change-log line for Security builder instructions

- [x] it-768: `AGENTS.md`, the planner prompt and the Security planning consult say a Security builder instruction needs a change-log line in the same commit (wording only; `tests/agents-instructions.test.ts`, `tests/session-plan.test.ts`, `tests/owners-planning.test.ts`)

## Application updates it-754, it-755 (s-1366): fewer reflections under backlog, disk maintenance

- [x] it-754: reflect on every other completed session while the backlog is large; a person's retry is never skipped by it (schema v20; `tests/session-reflection.test.ts`, `tests/server-action-auth.test.ts`)
- [x] it-755: `disk_maintenance` removes `node_modules` from finished worktrees and raises a disk alert at 85% (`tests/maintenance.test.ts`, `tests/project-files-remove.test.ts`; the log sweep was declined by the approver and is not built)
## Application updates it-530, it-531, it-532 (s-1333): integration state, deletion cleanup, install cost

- [x] it-530: the session page shows the integration state and waiting reason, with a retry button after an escalation
- [x] it-531: deleting a project removes its session and integration worktrees, and a squash-merged `rf/integration` is reset
- [x] it-532: each worktree's `npm ci` duration and outcome is recorded, and failures are shown on the project page

## Scaffolding update it-771 (s-1369): every failure path of a limiting condition

- [x] it-771: the execution prompt asks, for each condition that limits what may happen without a person, what the code does on an unreadable input and a thrown check on every calling path, with tests (written rule only, not enforced by the app; `tests/plan-conditions.test.ts` checks only the wording)

## Application update it-544 (s-1343): owner review at the integration step

- [x] it-544: the merged change is reviewed on a detached copy before any check, and `rf/integration` moves only after review and checks pass
- [x] it-544: skipped only for a matching approved result; held work is sent back or kept out; schema 24
- [x] it-544: a retry holds work a person kept out, or that never reached the agent, until a person accepts it as finished work
- [x] it-544: flows, overview, data model, decision 0032, security policy, threat model gap 54 and change log updated
- [x] it-544: the real-git tests of the integration review also run as root (fixtures handed to the project's user, own code root per test); no real root run was done, only runs as a normal user
## Scaffolding update it-772 (s-1370): what fills the code volume

- [x] it-772: the Deployment Check totals the Recursive Factory project's own code folders and home by category (all-project totals not built: no person accepted them)

## Application updates it-534, it-535, it-536, it-617 (s-1346): live lists, deletion cleanup, GitHub disconnect, planning in the background

- [x] it-534: open pages refetch when sessions, decisions, attention items or runs change (`tests/change-counters.test.ts`, `tests/live-refresh.test.tsx`; not checked in a browser)
- [x] it-617: manual plan proposals run as background jobs in the plan lane (`tests/plan-job.test.ts`; no real Claude planning run)
- [x] it-535: deleting a project removes its server artifacts (`tests/project-cleanup.test.ts`, fake users and groups)
- [ ] it-535, person: after deploy, delete a throwaway project and check as root that its user, group and home are gone, and a kept code folder is root 0700
- [x] it-536: a user can disconnect their own GitHub accounts (`tests/github-disconnect.test.tsx`, fake `fetch`)
- [ ] it-536, person: after deploy, disconnect a throwaway GitHub connection and check at GitHub that the token was revoked
## Scaffolding update it-759 (s-1364): the published port

- [x] it-759: the app's port is published on 127.0.0.1 by default, `RF_HOST_BIND` opens it, and the container report flags any entry it reads under `ports:` that does not read as loopback (approved by the project owner, decision dec-c5f38eb0690d; takes effect at the operator's web deploy, not built or deployed here)
- [x] it-759, accepted weakening of the exposure check: a variable with a loopback default is only noted, not flagged, and `.env` can open the port without the report seeing it (threat-model gap 48; accepted 2026-12-23 by Claude acting as operator)

## Improvement it-773 (s-1380): the published-port check says when it could not verify

- [x] it-773: the container report says `could not verify` when it cannot fully read what the compose setup publishes (text check, threat-model gap 48; no real Docker check from the session).
## Application update it-756 (s-1377): merge before changing the dispatcher

- [x] it-756: `AGENTS.md` asks builders to merge `rf/integration` before their first change to `lib/autonomy/dispatcher.ts` (written rule only, not enforced by the app; `tests/agents-instructions.test.ts` checks only the wording)

## Application update it-737 (s-1372): menu on narrow screens

- [x] it-737: below `md` a header "Menu" button opens the role-filtered links, Account and Sign Out (`components/mobile-menu.tsx`, `tests/mobile-menu.test.tsx`; appearance, layering and screen reader behaviour not checked in a browser).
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

## Application update it-780 (s-1385): real status readouts in the page frame

- [x] it-780: the header chip and footer show online, degraded or unknown from the agent host check (`lib/frame-status.ts`) and the version from `package.json`; the made-up latency and memory figures are removed (`tests/frame-status.test.tsx`)

## Application updates it-740, it-741 (s-1376): focus ring and disabled buttons

- [x] it-740: keyboard focus on `rf-input` and every `rf-button-*` style shows a 2px offset accent ring
- [x] it-741: every `rf-button-*` style has a disabled look (faded, not-allowed pointer, no hover change)
- [ ] it-740/it-741, person: in a browser, tab through a form and a delete dialog, and hover the disabled buttons

## Application update it-583 (s-1396): no development dependencies in the shipped image

- [x] it-583: the Dockerfile prunes development dependencies from the image the app and agent host run; a `test` stage keeps them, and `npm run docker:test` rebuilds it (`tests/dockerfile-stages.test.ts`)
- [x] it-583: `scripts/ci-local.sh` lints and tests in the test image and checks that the shipped image loads its native modules and serves `/login` (`tests/ci-workflow.test.ts`)
- [ ] it-583, person: apply the held `.github/workflows/ci.yml` change by hand, with the merge (until then a GitHub CI run fails, because the image it builds is the shipped one, with no lint or test tools; use `bash scripts/ci-local.sh`)
- [ ] it-583, person: run `bash scripts/ci-local.sh` and `docker compose run --rm --build test`, then deploy with `scripts/deploy-web.sh` and `scripts/deploy-agent-host.sh`

## Application update it-584 (s-1396): hook dependencies in useClaude

- [x] it-584: the three lint reports were about a type key named `error`, not the state; the payload type is module-level and `react-hooks/exhaustive-deps` is an error (`tests/use-claude-callbacks.test.tsx`, `tests/lint-config.test.ts`)
## Application update it-781 (s-1398): accent colour decision recorded

- [x] it-781: `docs/design/design-system.md` cites commit 966472e as the owner's decision for the cyan accent and says a running session stays green; no colour, code or mockup changed

## Application update it-803 (s-1412): the SQLite type package is a development dependency

- [x] it-803: `@types/better-sqlite3` is under `devDependencies`; of the type packages only `@types/triple-beam` stays in the pruned tree (`tests/dockerfile-stages.test.ts`)
## Application update it-792 (s-1404): user journeys for the release check

- [x] it-792: `docs/quality/user-journeys.md` written from the journeys of `SPEC.md` and the code, with covering tests or "not covered"; no code changed

## Application update it-785 (s-1413): host updater, report-only form

- [x] it-785: `scripts/host-updater.sh` and `scripts/host-updater-state.mjs` report whether a newer version waits; no build, fetch, backup, main-move or deploy code (`tests/host-updater.test.ts`, `tests/host-updater-state.test.ts`)
- [x] it-785: "Server Updates" on the factory's project page reads the report from a read-only mount (`lib/host-updater/status.ts`, `tests/host-updater-status.test.tsx`)
- [ ] it-785 (operator): deploy the web app, install the script, config and 15-minute timer and record the deployed commit (`docs/HOST_UPDATER.md`); not run from a session
- [ ] it-785 (needs a person): unattended deploy and moving `main` are not built and not accepted (`docs/decisions/0035-host-updater-report-only.md`)
## Application update it-805 (s-1420): CI watch and a job log that answers 404

- [ ] it-805, person: not built. Stopping the retry is a weakening that no person has accepted; CI watch still retries. To build it, a person records an acceptance, then it is planned again.

## Application updates it-522 and it-523 (s-1410): feedback tests, stored outcome checks, report links

- [x] it-522: the check-in prompt is tested in jsdom: shown, dismissed, "What went wrong?", cooldown and never twice (`tests/feedback-widget.test.tsx`)
- [x] it-523: a proposal keeps its last outcome check (`outcomeCheck`); "Report a problem" is also on the dashboard, projects, improvement pipeline, playbooks, agents and admin pages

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

## Application update it-720 (s-1395): integration conflicts on the threat model

- [x] it-720: integration hands back a duplicate threat-model gap or decision-record number the branch brought in, and planned sessions that change the threat model, the decision records or the same instruction file run one at a time
## Application update it-819 (s-1426): CI-watch fix tasks carry counts and durations

- [x] it-819: a CI-watch fix task carries error group sizes over every failure read, durations of listed tests and their files, and completeness notes, as numbers only (`lib/ci-watch/excerpts.ts`); checked against Vitest 5.1.2 output from a local run, not against a real root CI run
## Application update it-636 (s-1425): owner reviewers and redaction markers

- [x] it-636: finished-work reviews say that a "[REDACTED]" marker is the redactor's output, and escalate instead of sending work back for one (fail-closed form; the looser wording is not accepted by a person and not built)

## Application updates it-723 and it-786 (s-1401): Security's weakening verdict, and carrying an acceptance forward

- [x] it-723: the word match on security documents is a hint; Security's verdict per file sends a weakening to a person, hard cases always ask, and every file that decides to skip asking is protected (`lib/playbooks/weakening-clearance.ts`, decision 0038)
- [x] it-786: a person's acceptance carries forward to a later commit of the same session only under the accepted conditions (docs/decisions/0039). Built and switched off until it-812 is on rf/integration.
- [ ] it-723, person: run `npm run smoke:reviewer-schemas` (paid) to check the new `weakeningVerdicts` field against the real model, and read the first cleared flags in the attention item
## Application update it-835 (s-1432): rejecting a plan and cancelling a run say what they end

- [x] it-835: "Reject" on a session it closes ("Reject and Close Session") and "Cancel Run" on a workflow run are danger buttons with a waiting label and a sentence saying what stops
## Application update it-825 (s-1431): what a security change-log line and policy text must contain

- [x] it-825: one rule in `docs/security/builder-instructions.md`, with the six older reasons shortened to fit its size limit; it is written text only, no check of it in the app is known, and it takes effect only when a person accepts the new version

## Application update it-718 (s-1440): a timed-out finished-work check is reported as a timeout

- [x] it-718, fail-closed form: a finished-work check stopped at its time limit is reported as a timeout with elapsed time and host load, and that turn is never accepted automatically (data schema 28). The re-run is not built: its loosening is not accepted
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

## it-831: pipeline actions by task state (s-1457, 2026-12-24)

- [x] it-831: Approve, Reject and Requeue are shown and accepted only in the task states that allow them (`lib/improvement-actions.ts`, `tests/improvement-actions.test.tsx`)

## it-779: agents removed (s-1457, 2026-12-24)

- [x] it-779: the Agents page, pickers and stored prompts are removed; fixed base instructions replace them, the refusals are kept, schema 31, and the Autonomy page has "Pause new work" / "Resume" (`tests/agent-removal.test.ts`, `tests/dispatch-pause-action.test.tsx`)
- [x] it-779, reflection's base instruction: built; acceptance as recorded in `docs/security/change-log.md` (approval of 2026-12-24 14:59 UTC; `tests/session-reflection.test.ts`)
- [ ] it-779, person (project owner): Security asks that it-779 is not marked deployed while items (3) and (5) of its change-log line (the refusals and the `/agents` rule, both kept) are not built, until they are built or a person accepts leaving them out
## it-824: a test that reaches each new refusal (s-1476, 2026-12-24)

- [x] it-824: `AGENTS.md` asks, before work is reported done, for a named test that reaches each new refusal or check and fails in a throwaway copy with only that check removed, or for the check to be listed as untested (prompt text only; `tests/agents-instructions.test.ts` checks the wording is there)
- [x] it-868 (s-1478): an instruction proposal becomes a task only when the owner's committed `builder-instructions.md` has room for the line; a full file gets it-853's consolidation task, an unreadable one is held with a notice (`tests/builder-instructions.test.ts`)
- [x] it-870 (s-1477): a delivery start on tasks a live run is still planning ends as cancelled and names that run, instead of failing and counting a failed plan (`lib/workflows/planning-claims.ts`, `tests/workflows-delivery.test.ts`)

## it-821: the host updater runs git as the checkout's owner (s-1479, 2026-12-24)

- [x] it-821: `scripts/host-updater.sh` runs git as the deploy checkout's non-root owner, without the `safe.directory` override, and refuses a root-owned checkout (`tests/host-updater.test.ts`)
- [ ] it-821 (operator): reinstall the script on the server and check one real pass there (the owner can read everything and `git status` prints no warnings); not run from a session
- [x] it-628 (s-1485): the unused session status `pending_input` is removed (data schema 30 moves existing rows to `refining`); the dashboard counts and lists executing sessions only (`tests/pending-input-upgrade.test.ts`, `tests/session-status.test.tsx`)

## it-866: fix every case of a reviewer's rule (s-1494, 2026-12-24)

- [x] it-866: the owners' send-back and the `changes_requested` hand-back ask the builder to name the rule behind each point, fix and test its other cases in its own change and list what it searched (prompt text only; `tests/review-send-back-rule.test.ts`)

## Planning limits and retry (it-861, s-1481)

- [x] it-861: every planner run logs its duration, including a timed-out, failed, thrown or unparseable one
- [x] it-861: planner limits of 600 s and 30 turns (accepted by the project owner on 2026-12-24)
- [x] it-861: one immediate retry of a timed-out dispatched first plan, only if the pause, usage-limit and budget checks still allow it (accepted by the project owner on 2026-12-24)
- [x] it-861, person: review the edit of `lib/autonomy/dispatcher.ts` (`mayRetryPlan`); accepted by the project owner on 2026-12-25

## it-545: record the security change log for human-accepted work (s-1480, 2026-12-25)

- [x] Save the Security owner's review facts with the finished-work question (`securityReview`).
- [x] On "Accept the work", queue a record task in fixed wording that asks before it starts; owner-approved only when Security approved the accepted commit and the branch has not moved.
- [x] Redact Security's summary on the automatic path; recognise unapproved record tasks only while open.
- [x] Tests (`tests/security-change-log-accepted.test.ts`) and documents.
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
## it-885: record the s-1477 overlap weakening (s-1500, 2026-12-25)

- [x] it-885: the three overlap effects of s-1477 are recorded as threat-model gap 75 and one change-log line, as not accepted by a person; a person must decide (documents only; no code or test changed)
## it-880: change-log lines that say a change weakens nothing (s-1486, 2026-12-25)

- [x] it-880: closed on the fail-closed path. No wording rule was added and no existing rule reworded; the word check and its double ask stay. The proposed weakening is recorded as not accepted (`docs/security/change-log.md`) and the unchecked claim as threat-model gap 71 (documents only; no code or test changed)

## it-894: three `AGENTS.md` rules against the common send-backs (s-1503, 2026-12-25)

- [x] it-894: `AGENTS.md` session rules say not to report work done with uncommitted changes, to cite `file:line` for every unchanged, kept or not-built claim, and to put a person-only step in its own task or fail-closed step so the others can be built without waiting (not "and accepted"). Written rules only; `tests/agents-instructions.test.ts` checks only their wording, and no hard stop is changed (`lib/autonomy/policy.ts:389-396`). The requested "or revert it" was not built (`AGENTS.md:109`): it discards work, and no person accepted it.
## it-564: quoted blocker phrases in an agent's final message (s-1491, 2026-12-25)

- [x] it-564 (fail-closed): tests lock in that a quoted blocker phrase still asks a person, at each of the four reads of the final message (`tests/autonomy-quoted-blockers.test.ts`); no detection change, and the record says so (`docs/security/change-log.md`)
- [ ] it-564 (the quote exception): **not accepted by any person and not built**; it is the project owner's decision
## it-901: "integration duplicate numbers" (s-1511, 2026-12-25)

- [x] it-901: tests only, no production code changed. The message is the duplicate-number check from it-720 (`integrateOne` in `lib/integration.ts`) handing a branch back; agents choose the numbers, the app allocates none. Two sessions integrated in one window end with different gap and decision-record numbers. The suggested next number is not reserved: two branches can be told the same one, and the later is handed back once more (`tests/integration-branch.test.ts`)
## it-886: change-log evidence names its commit (s-1508, 2026-12-25)

- [x] it-886: only the commit-naming sentence was added to the change-log rule in `AGENTS.md`. The repeated redoing of evidence each time `rf/integration` moves is not stopped: the part that would stop it was not built, and no person has accepted it (`docs/security/change-log.md`).
- [x] it-600 (s-1484): a change request marked as reversing an earlier one asks a person (finished work, workflow, merge, plan); nothing is merged
- [x] it-600 (s-1484): finished work is accepted on its own only when every reviewing owner was shown the checked commit
- [x] it-600 (s-1484): tests, flows.md, OWNERS.md, data-model.md, decision 0046, threat-model gaps and change-log line

## it-915: trial a cheaper reflection model (s-1521, 2026-12-25)

- [x] it-915: each reflection run records its requested model on the session (every run is kept, a retry included) and on the usage record; the `costs` collector splits reflection cost and outcomes by model.
- [ ] it-915 (the trial): not run. `docker-compose.yml` does not pass `RF_REFLECTION_MODEL` to the app, and that weakening is not accepted by any person.
## it-599: owner reviewers read the judged tree (s-1501, 2026-12-25)

- [x] it-599: a finished-work owner review runs in the session's folder only when it is at the judged commit and clean, before and after every run; otherwise a person is asked and nothing is sent back (`docs/decisions/0045-what-owner-reviewers-read.md`). The throwaway copy per review was not accepted and not built.

## it-849: a partial owner review never counts as full coverage (s-1492, 2026-12-25)

- [x] it-849: a consult that did not get the whole brief is listed as partial and asks a person
- [x] it-849: a plan review that saw a cut plan never counts as approval, also for parts split from the plan
- [x] it-849: a finished-work review that did not see all of its area says so in its summary
- [x] it-849: documents, change log and threat model
- [x] it-849 (sent back): an owner's earlier requests stay with split parts when it then approves only a cut plan
- [ ] it-849 (wider consult input): **not accepted by any person and not built**
## it-910: change-log file lists name the session's own commits (s-1515, 2026-12-25)

- [x] it-910: the file-list rule was built in `AGENTS.md` and as a Quality Manager builder rule, with hand changes in merge commits included. It loosens the it-886 one-commit rule in part; the project owner accepted this on 2026-12-25 (`docs/security/change-log.md`). The builder rule is not in force until the instruction gate accepts it.

## it-933: known-gap clashes in the hand-back message (s-1540, 2026-12-25)

- [x] it-933: the duplicate-number hand-back gives each old-to-new known-gap number and a command that lists the branch's own added lines. The app renumbers and writes nothing.
## it-924: Pending Approvals counts only open questions (s-1539, 2026-12-25)

- [x] it-924: the Dashboard card counts the open questions "Needs your decision" lists for the viewer; queued tasks, plans waiting to start and plans to approve in Sessions are a small line under Running Sessions (`tests/dashboard-pending.test.tsx`).

## it-944: One final rf/integration merge and check (s-1547, 2026-12-25)

- [x] it-944: worktree builders are asked to do the final `rf/integration` merge and check once per request, not to chase a moving branch, except for work the app sent back to update (`tests/session-plan.test.ts`).

## it-899: Instruction tasks ask for the change-log line and keep whole reasons (s-1506, 2026-12-25)

- [x] it-899: a proposed rule's reason is cut only after a whole sentence (or a clause, for non-Security rules) or held with a notice, and instruction tasks ask for the security change-log line when the rule concerns Security (`tests/builder-instructions.test.ts`).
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
## Application update it-699 (s-1562)

- [x] it-699: the `--no-renames` fix was already present in both changed-file readers; only the regression test `tests/protected-file-rename.test.ts` was added

## it-892: reuse of the finished-work review at a merge (s-1510, 2026-12-25)

- [x] it-892 (shadow mode): a merge review logs whether the finished-work review could have been reused; nothing is skipped (`lib/integration-review.ts:137-139`, `tests/integration-review-shadow.test.ts`, `docs/decisions/0048-finished-review-reuse-shadow-mode.md`)
- [ ] it-892 (reusing the review on a moved base): not built; not accepted (`lib/integration-review.ts:137-139`)
- [ ] it-892 (an earlier acceptance covering protected files): not built; not accepted (`lib/integration-review.ts:134`, `:158`)
## Application update it-950 (s-1572)

- [x] it-950: fail-closed form only: no builder rule was changed and the new rule was not added (shortening not accepted by any person); added a format test for the Architect's instruction file

## Application update it-890 (s-1520)

- [x] it-890: design only, `docs/decisions/0049-release-manager.md` (proposed) with seven slices; nothing is built and no loosening is accepted by any person
## it-968: decide from text before it is cut or replaced (s-1588, 2026-12-25)

- [x] it-968: `AGENTS.md:95` asks that decisions from text use the full new input and stored values before any cut or replacement (written only; `tests/agents-instructions.test.ts:169-177`)
## it-967: re-take line citations to moved files (s-1587, 2026-12-25)

- [x] it-967: `AGENTS.md:110` asks builders to re-take current line citations to a file whose lines their change moved (written only; `tests/agents-instructions.test.ts:378-389`)
## Application update it-918 (s-1533)

- [x] it-918: first-use refusal without SESSION_SECRET in production is tested; a start-time refusal is not delivered.
## it-960: duplicate disk attention items (s-1584, 2026-12-25)

- [x] it-960: added a regression test that the app's disk alert keeps one open item at 85, 95 and 96 percent (`tests/maintenance.test.ts`); the disk-alert prompt rule was not built, so playbooks can still raise duplicate disk items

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
- [ ] A spending limit for scheduled playbook runs: not built; the project owner decides (threat-model gap 105).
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
## Application update it-964 (s-1596)

- [x] it-964: planners are told, in prompt text only, to plan the stricter form by default, offer the smallest necessary weakening, say when only records would change and list changed files truthfully (`lib/claude/session-plan.ts:213-215`). Not built: the file-limit wording, the close proposal, duplicate-task matching and app-side planner checks.
## Test files run side by side (operator, 2026-12-25)

- [x] `npm test` runs up to 4 test files at the same time, each with its own database, `RF_*` paths and `TMPDIR` (`vitest.config.ts`, `tests/env-setup-lib.ts`, `tests/env-setup.ts`, `tests/global-setup.ts`; `tests/parallel-isolation.test.ts`); one at a time with `VITEST_MAX_WORKERS=1`, as root, or when an `RF_*` path is already set
- [ ] The root runs (`scripts/ci-local.sh`, GitHub CI, `docker:test`) still run one file at a time
## it-1011: the start-up check's change-log line (s-1603, 2026-12-26)

- [x] it-1011: a new 2026-12-26 change-log line says that the 2026-12-23 change to `scripts/bootstrap-project-users.mjs` is a weakening in part that no person has accepted, and states what is let through; the 2026-12-23 line is left as it was (`docs/security/change-log.md`; wording only, no code change)
- [ ] it-1011 (person): accept or reject the 2026-12-23 loosening of the start-up check. If accepted, a new change-log line says who accepted it and when. If rejected, a separate task makes the check stricter, for example by stopping when the database lists no projects but project folders exist on disk. Neither is built.
## it-1016: the authorization scan keeps its line numbers (s-1605, 2026-12-26)

- [x] it-1016: authorization scan findings print as `line N of <file> (handler)`, so the unchanged final redaction no longer hides the line number when the file's own name holds a secret word (`tests/owners-security.test.ts`)
## it-1010: the secrets scan keeps its line numbers (s-1602, 2026-12-26)

- [x] it-1010: secrets scan findings print as `line N of <file> (pattern)`, so the unchanged final redaction no longer hides the line number when the file name holds a secret word (`tests/owners-security.test.ts`)
- [x] it-1010 (docs): `docs/OWNERS.md` and one line in `docs/security/change-log.md`. Not changed: the authorization scan still prints `file:line`

## Four improvement tasks: it-939, it-902, it-904, it-942 (s-1578, 2026-12-26)

- [x] it-939: system commands run as a project user, or as root on a project path, get a fixed `PATH` and `LANG` only (`SYSTEM_COMMAND_ENV`, `lib/project-user-runtime.ts`; `scripts/bootstrap-project-users.mjs`); Known gap 80 closed
- [x] it-902: build tasks made from a design carry its two "ask a person" marks, and their full wording gets the risky-words check (`lib/autonomy/design-first.ts`; `tests/design-first.test.ts`)
- [x] it-904: an accepted design that is never merged (the project runs one session at a time, also when that was set after its merge was sent back) raises one inbox item with what to do next (`lib/autonomy/design-first.ts`; `tests/design-first.test.ts`). The app does not make the build tasks itself
- [x] it-942: an owner's approval of finished work counts only when it was shown the whole diff of every file in its area, in up to four passes; otherwise a person is asked and the files are named (`lib/playbooks/owner-review.ts`, `lib/workflows/steps/delivery.ts`; `tests/owner-review-passes.test.ts`). The review of a merge is unchanged
## Application update it-526 (s-1581)

- [x] it-526 (panel): a project's Autonomy page shows, read-only, the commands the app runs to check finished and combined work (`tests/autonomy-check-commands-page.test.tsx`)
- [ ] it-526 (setting): not built; not accepted. Choosing which package.json scripts count as the type check and the tests is a weakening that a person must accept first

## it-1006: reflect only on sessions that were sent back, failed or are unclear (s-1601, 2026-12-26)

- [x] it-1006: a completed session whose records show one developer turn and no send-back is not reflected on (`lib/claude/session-reflection.ts`, `lib/workflows/hand-backs.ts`, `docs/decisions/0013-reflect-once-on-a-cheaper-model.md`)
- [x] it-1006: the cost summary says that runs with no recorded model are no baseline, and which models still have open tasks
- [ ] it-1006, person: compare the reflection models again once the open tasks of the `sonnet` runs are decided
- [ ] it-1006, separate task (protected file, so a person decides it; not queued by this line): `handBack` in `lib/integration.ts` schedules the reflection when the agent cannot be started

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
## it-1018: the stalled-session count matches what recovery treats as interrupted (s-1607, 2026-12-26)

- [x] it-1018: the sessions collector labels each executing session with no live process (interrupted, held by the agent host, idle after a successful turn, went quiet moments ago) and counts only the interrupted ones as stalled, by the rule recovery uses (`lib/autonomy/interruption.ts`; `tests/playbooks-collectors.test.ts`)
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

### B8 and B9 of the 2026-12-26 plan: the door to main, and loosenings the owners settle (operator/b8-guards)

- [x] Must-ask hits wait before `main` and are asked once a day; what takes effect before any deploy holds the merge; a secret or an unreadable file is asked before acceptance (decision 0062)
- [x] `mayGoToMain({ projectId, commit, main })` for the updates builder; a person's yes counts until the effect changes; an undo is a revert commit the app makes on `rf/integration`
- [x] The owners settle a loosening Security judges not exploitable when no owner disagrees, recorded and on the day's list (`docs/security/policy.md` section 7)
- [ ] Person: accept or reject how B8 and B9 are built, and the weakenings named in `docs/security/change-log.md` for 2026-12-26 (operator, B8 and B9)
- [ ] The updates builder passes `main` as read from GitHub, and moves `main` only to a commit the door allows
- [x] One question a day for everything that waits before `main`: "Allow all" and "Undo <n> only, allow the rest" (a person's), "Undo all" (also the operator's; a delegate answers none); `.github/` and scripts other than `scripts/ci-local.sh` wait before `main` (`lib/must-ask/when.ts`)
- [x] Fewer false hits: a statement that only tells the queue, and time limits added to a started process, ask no more (gap 117); the owners settle only `stricter`, `changes_no_decision` is built but off (`NO_EFFECT_SETTLES`)
- [x] Joined with batch 1 (7e67b062) and `rf/integration` (af6013bb); my gaps are 100 to 117
- [x] A merge held because it takes hold at once waits for the day's one question, which also holds it; after that day's answer, for the next day's
- [x] The daily question, the undo and `dist/main-door.js` read `main` from GitHub (`lib/git-network.ts`); both deploy scripts build only `main` as GitHub has it, or a named rollback (`scripts/check-deploy-commit.sh`; gap 118)
- [x] Review fixes: narrower log-line and time-limit rules, joined key texts, older settlements only under today's rules, "allow it" only for the reviewed commit, presetRules/sanitizeRules/HARD_STOPS no longer settled; "looked at, no effect" built but off
- [ ] Person: say yes or no to switching on "looked at, no effect" (`NO_EFFECT_SETTLES`, `lib/must-ask/settle.ts`; a loosening)
- [ ] At the join with the alerts branch (gap 100 there): renumber the guards' Known gaps 100-118 to 101-119 in `docs/security/threat-model.md` (or `known-gaps/`), with every reference to them (decision 0062, `docs/security/change-log.md`, code comments); not before, since the gap test refuses a skip

## it-1019: finished sessions are listed apart, with how long they have waited (s-1608, 2026-12-26)

- [x] it-1019: the sessions collector lists executing sessions with no live process whose last turn finished successfully in their own section, longest wait first, with the time since that turn ended (`lib/playbooks/collectors/sessions.ts`; `tests/playbooks-collectors.test.ts`). The stalled count is unchanged since it-1018
