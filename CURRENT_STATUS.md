# CURRENT STATUS

_Last reviewed: 2026-12-21_

## Implemented

### Core Product Flows
- Internal login (username/email + password) with session cookie, route guards, and role-based access (`admin`, `power_user`, `standard`).
- Internal OAuth 2.0 server: authorization code + PKCE (`plain`/`S256`), refresh-token rotation, introspection, userinfo.
- Projects: list, create (GitHub org selection + parent repository provisioning), overview, settings, and safe two-step deletion with optional remote repository teardown.
- Two-phase project initialization gate (kickoff prompt -> repository suggestion -> module repository creation).
- Repositories: parent + module repositories in a unified SQL table, real git checkout under `<storagePath>/<projectId>/repo`, submodule add/sync/remove with parent commit + push, admin-only child repository deletion.
- Sessions: creator with agent selection and context linking, runner with refinement / plan approval / execution / completed / failed states.
- Claude-generated session plans (read-only one-shot run in the project checkout); the approved plan is handed to execution.
- Live Claude sessions: `stream-json` runtime sessions with resume, tool-permission prompts, and on-disk session persistence.
- Project-scoped Claude Max login terminal (xterm + node-pty) running `claude auth login` under the project's Unix identity.
- Improvement pipeline with filters, detail pane, and approve/reject/deploy transitions.
- Investigations (query + scope, results view, markdown export).
- Agent management (create, edit, draft, version notes, test-suite run).
- Admin dashboard (users, invite, role edit, deactivate, system settings).
- Documentation wiki split view with markdown rendering.

### Platform
- SQLite persistence via `better-sqlite3` with separate app and test databases and versioned data upgrades (schema version 3).
- GitHub OAuth app credentials encrypted at rest (`APP_ENCRYPTION_KEY`).
- Structured logging (`getLogger`) to console + daily-rotated files with 14-day retention, redaction, and request lifecycle logs.
- Scheduler with a daily Claude CLI auto-update job (cron anchored to UTC).
- Docker image + compose (`app`, `test` services) and GitHub Actions CI that builds the image and runs tests inside it.

### Quality
- `npm run typecheck` passes.
- `npm test`: 29 test files / 125 tests passing.
- `npm audit`: 0 known vulnerabilities (as of 2026-12-21).

## Still Simulated (UI complete, backend logic deterministic/placeholder)
- Session reflection: `buildReflection()` in `lib/mock-db.ts` returns fixed text, so generated improvement tasks are also fixed.
- Investigations: `runInvestigation()` in `lib/mock-db.ts` returns hard-coded snippets instead of searching project repositories.
- Project initialization chat writes placeholder `CLAUDE.md` / `AGENTS.md` / `implementation_plan.md` content.
- Agent test-suite runs are simulated.

## Open Plan Items
- Route-to-screen parity matrix (section 9).
- Visual regression snapshots, desktop + mobile (section 9).
- Replace remaining simulated features with real Claude-backed logic (section 20).
- Server action authorization hardening (section 21).

## Known Security Gap
- Most server actions (including admin user/role/settings actions) rely on the page render's guard and do not re-check the caller's role inside the action. Server actions are public POST endpoints, so each needs its own guard. Fixed for the session runner; remaining pages tracked in plan section 21.

## Known Technical Debt
- `lib/mock-db.ts` is the real SQLite data layer (~3,250 lines) despite its name; most domain records are stored as JSON in a generic `records` table.
- No linter is configured (the obsolete `next lint` script was removed; Next.js 16 dropped it).
- Major-version upgrades deferred: Tailwind 4, TypeScript 7, vitest 5, better-sqlite3 13, `@types/better-sqlite3` 9.
