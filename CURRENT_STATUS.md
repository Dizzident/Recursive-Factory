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
- Session End hook: Claude reflects on each completed/failed session in the background (resuming a fork of the execution session) and queues categorized improvement tasks.
- Improvement pipeline with filters, detail pane, and approve/reject/deploy transitions.
- Investigations run by Claude against the project's parent checkout (project + scope selection, background run, findings linked to GitHub, markdown export).
- Agent management (create, edit, draft, version notes, test-suite run).
- Admin dashboard (users, invite, role edit, deactivate, system settings).
- Documentation wiki split view with markdown rendering.
- Self-hosting: existing repositories can be imported; the factory manages and improves its own repository. Sessions run in Claude Code auto mode as a per-project Unix user without app secrets or GitHub credentials; completing a session pushes its branch for review (never the default branch).

### Platform
- SQLite persistence via `better-sqlite3` with separate app and test databases and versioned data upgrades (schema version 3).
- GitHub OAuth app credentials encrypted at rest (`APP_ENCRYPTION_KEY`).
- Server actions live in per-route `actions.ts` modules, each authorizing the caller from the session (never from form fields) and emitting lifecycle logs via `runLoggedAction`.
- Structured logging (`getLogger`) to console + daily-rotated files with 14-day retention, redaction, and request lifecycle logs.
- Scheduler with a daily Claude CLI auto-update job (cron anchored to UTC).
- Docker image (Node 24 LTS on Debian 13, base pulled fresh on every build) + compose (`app`, `test` services) and GitHub Actions CI that builds the image and runs tests inside it.
- Toolchain: Next.js 16.5, React 19.3, TypeScript 7.1, Tailwind 4.3, Vitest 5, better-sqlite3 13 — all at their latest major versions as of 2026-12-21.

### Quality
- `npm run typecheck` passes.
- `npm test`: 37 test files / 227 tests passing (3 real-git tests skip when run as root in the container).
- `npm audit`: 0 known vulnerabilities (as of 2026-12-21).

## Still Simulated (UI complete, backend logic deterministic/placeholder)
- Project initialization chat writes placeholder `CLAUDE.md` / `AGENTS.md` / `implementation_plan.md` content (imported repositories skip initialization).
- Agent test-suite runs are simulated.

## Open Plan Items
- Route-to-screen parity matrix (section 9).
- Visual regression snapshots, desktop + mobile (section 9).
- Replace remaining simulated features with real Claude-backed logic (section 20).
- Host safety list, then sessions updating the live application directly (section 23).

## Operational Notes
- Reflections and investigations run as in-process background jobs (max 2 concurrent). On restart, pending reflections are re-queued and running investigations are marked failed.
- Both need a Claude login: the project's own, the deployment-wide `CLAUDE_CODE_OAUTH_TOKEN`, or `ANTHROPIC_API_KEY`; otherwise they fail with a visible reason.
- Branch pushes use the GitHub connection of the user who completes the session; without one the session page says so and offers "Push again".

## Known Technical Debt
- `lib/mock-db.ts` is the real SQLite data layer (~3,250 lines) despite its name; most domain records are stored as JSON in a generic `records` table.
- No linter is configured (the obsolete `next lint` script was removed; Next.js 16 dropped it).
- `@types/node` is pinned to 24.x to match the Node 24 runtime; bump it together with the container's Node version.
