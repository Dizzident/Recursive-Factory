# Recursive Factory

Recursive Factory is a Next.js App Router application implementing the Mowgli export spec in `SPEC.md`.

## Stack

- Next.js 16 + TypeScript
- Tailwind CSS
- SQLite via `better-sqlite3` for all persistence
- Vitest for minimal behavioral tests

## Quick Start

```bash
npm install
npm run dev
```

Open `http://localhost:3000`.

## Available Scripts

```bash
npm run dev
npm run build
npm run build:agent-host
npm run start
npm run typecheck
npm test
npm run docker:build
npm run docker:test
npm run docker:up
```

## Demo Login

Login uses internal OAuth-style credential validation (no third-party auth providers).
Use one of these seeded accounts on `/login`:

- `admin / admin` (admin role)
- `power / power` (power_user role)
- `dev / dev` (standard role)

`admin/admin` is seeded by default. Outside development these accounts are not listed on the login page
(set `RF_SHOW_SEEDED_ACCOUNTS=1` to list them). Change their passwords on `/account`: admins see a warning
banner while any active account still uses a default password.

## Internal OAuth 2.0 Flow

The app now exposes a complete internal OAuth 2.0 Authorization Code flow with PKCE and refresh token support.

- `GET /api/oauth/authorize`
- `POST /api/oauth/token`
- `POST /api/oauth/introspect`
- `GET /api/oauth/userinfo`

Behavior:

- No third-party identity providers are used for authentication.
- Authorization redirects unauthenticated users to `/login`, then resumes the original authorize request.
- Access tokens are bearer tokens with expiration.
- Refresh tokens are rotated (single-use).

## Project GitHub Integration API

All endpoints require a logged-in session cookie.

- `GET /api/github/connect/start` start GitHub OAuth redirect flow (`?next=/projects?modal=createProjectModal`)
- `GET /api/github/callback` OAuth callback endpoint used by GitHub
- `POST /api/github/connect` API-friendly variant that returns `authorizeUrl`
- `GET /api/github/connect` list imported organizations for current user
- `GET /api/projects` list projects visible to the current user
- `POST /api/projects` create project + provision parent repository metadata
- `DELETE /api/projects/:projectId` delete project records, with optional GitHub repository teardown
- `GET /api/projects/:projectId/repositories` fetch parent + module repositories
- `POST /api/projects/:projectId/repositories/modules` create module repository and register it as parent submodule
- `GET /api/projects/:projectId/repositories/parent-guides` read synchronized `AGENTS.md` + `CLAUDE.md` content
- `PUT /api/projects/:projectId/repositories/parent-guides` update both guide files with identical content
- `POST /api/projects/:projectId/repositories/checkout` materialize local parent checkout with submodule tree

Project initialization is transactional:
- GitHub authorization must exist for the selected org.
- Parent repository is created first.
- If project storage fails afterward, repository creation is rolled back.

GitHub OAuth credentials are configured in-app from Projects -> GitHub Settings:

- `GITHUB_CLIENT_ID`
- `GITHUB_CLIENT_SECRET`
- `GITHUB_OAUTH_CALLBACK_URL`

They are encrypted before being stored in SQLite.

Required secrets live in `.env` (git-ignored; copy `.env.example`), never in `docker-compose.yml`:

- `SESSION_SECRET` signs login cookies; changing it signs everyone out once
- `APP_ENCRYPTION_KEY` encrypts the GitHub OAuth app settings; changing it makes them unreadable, so re-enter them under Projects -> GitHub Settings afterwards

Generate each with `openssl rand -hex 32`. `docker compose up` refuses to start the app without them.

Optional runtime environment variables:

- `RF_DB_PATH` override default app DB path (`<runtimeDataRoot>/recursive-factory.sqlite`)
- `RF_TEST_DB_PATH` override default test DB path (`<runtimeDataRoot>/recursive-factory.test.sqlite`)
- `RF_HOST_PORT` host port docker compose publishes the app on (default `3000`; e.g. `RF_HOST_PORT=3100 docker compose up -d app`)
- `RF_HOST_BIND` host address docker compose publishes the app on (default `127.0.0.1`: only the server itself reaches it).
  - To reach the app over the network, first set up a TLS proxy on the server that forwards to `127.0.0.1:<port>`. A firewall alone does not give network access.
  - `RF_HOST_BIND=0.0.0.0` in `.env` opens the port to the network over IPv4 without a proxy. It does not cover IPv6; an IPv6 address needs brackets (for example `[::]`).
  - A proxy in a container outside this compose network cannot use the host's loopback.
  - Docker Engine before 28.0.0 can let other hosts on the same network segment reach ports published on loopback; check the server's version.
  - Change the default passwords either way. The path from agents to the app is reduced and still open: the agent host is on its own Docker network (once redeployed and the network check passes), but code running inside the `app` container still reaches it, other services of the server (the app too, when `RF_HOST_BIND` is not loopback, or through a proxy) may be reachable from the agent host, and anyone who can reach the port can try the default passwords.
- `RF_RUN_DIR` / `RF_AGENT_HOST_SOCKET` / `RF_AGENT_HOST_STATE` where the agent host's control socket and state live (defaults `/srv/recursive-factory/run`, `<run>/agent-host.sock`, `<data>/agent-host/state.json`)
- `RF_SOURCE_CODE_ROOT` project source checkout root (when set, overrides the Admin setting)
- `RF_RUNTIME_DATA_ROOT` app/runtime data root (when set, overrides the Admin setting)
- `RF_USER_HOME_ROOT` per-project user home root (when set, overrides the Admin setting)
- `CLAUDE_CODE_OAUTH_TOKEN` deployment-wide Claude login. It is used in every project that has not signed in to Claude
  itself. The app's own Claude calls (plans, reviews, playbooks) use a project's sign-in only when it is the one the app
  recorded saving on the Claude Login page. If the stored login was changed, is gone or has no such record, those calls
  are refused and the project gets one notice; they do not move to this login. Sign in again on that page once if the
  project signed in before this rule (2026-12-26). This login (or `ANTHROPIC_API_KEY`) is used where a project has none. A login that is only in the CLI's own files in the project's home, as another
  `RF_CLAUDE_LOGIN_COMMAND` than `setup-token` leaves it, is not used for them.
  Create it on a machine where you use Claude Code with `claude setup-token`, then put `CLAUDE_CODE_OAUTH_TOKEN=...`
  in a `.env` file next to `docker-compose.yml` (git- and docker-ignored) and recreate the app container.
- `RF_SHOW_SEEDED_ACCOUNTS` list the seeded demo accounts on the login page in production (`1`)
- `RF_SCHEDULER_TIMEZONE` scheduler display/localization timezone (IANA name, e.g. `UTC`, `America/New_York`); cron execution remains UTC
- `RF_SCHEDULER_ENABLED` global scheduler enable/disable (`1`/`0`)
- `RF_CLAUDE_AUTO_UPDATE_ENABLED` daily Claude CLI auto-update job enable/disable (`1`/`0`)
- `RF_CLAUDE_NPM_PACKAGE` Claude CLI npm package name (default `@anthropic-ai/claude-code`)

## Implemented Scope

- Internal auth/login flow with session cookie and role-based route guards
- Dashboard, projects list/create, and project overview
- Session creator and session runner (refinement, approval, execution, completed/failed)
- Investigation mode with query, scope, results, and markdown export
- Improvement pipeline queue with filtering and task actions
- Agent management with create/edit/version/test workflow
- Admin dashboard with user management and system settings
- Project detail areas: sessions filters, repositories detail, documentation wiki
- Internal OAuth 2.0 endpoints for repository/client integrations

## Notes

- Data is persisted in SQLite under `runtimeDataRoot`.
- Tests use `<runtimeDataRoot>/recursive-factory.test.sqlite` via `NODE_ENV=test`/`VITEST=1`.
- Route groups use `app/(workspace)` and `app/(auth)`.
- `IMPLEMENTATION_PLAN.md` tracks spec checklist completion.

## Docker Runtime (Per-Project Linux Users)

Run:

```bash
npm run docker:up
```

The compose setup runs two services from one image: `app` (the web application) and `agent-host` (owns the agents' Claude
processes, so conversations survive restarts and redeploys of the app; see `docs/AGENT_HOST.md`). `npm run docker:up` starts both.
It uses four persistent volumes:

- `rf_code` -> `/srv/recursive-factory/code` (project source checkouts)
- `rf_data` -> `/srv/recursive-factory/data` (SQLite, runtime snapshots, app state, agent host state)
- `rf_homes` -> `/srv/recursive-factory/homes` (per-project user homes, Claude auth/settings)
- `rf_run` -> `/srv/recursive-factory/run` (the agent host's root-only control socket, shared by both containers)

Deploying (run by the operator on the server, never by an agent):

- `scripts/deploy-web.sh` recreates only the app container; running agents are not interrupted.
- `scripts/deploy-agent-host.sh` updates the agent host: pauses the conversations with a turn running at its end, recreates the host, resumes them.
  The first time after the host became a bundle, run `deploy-web.sh` before it.
- `scripts/host-updater.sh`, installed on a timer of the operator's account, deploys a newer `main` that passed GitHub CI
  when the app is idle, checks it and goes back after a failed check; see `docs/HOST_UPDATER.md`.

After `scripts/deploy-web.sh`, the operator can check the maintenance commands in the deployed container, while no
Claude auto-update is running:

```bash
docker compose exec app node dist/maintenance-check.js
```

It runs the auto-update job once, so it is a **real global npm install as root**. It prints the names (never the values)
of the variables npm and claude receive, checks that the npm global prefix is `/usr/local` (pass another path to expect
that instead) before and after, and exits non-zero on any failure. `exec` uses the container's configured environment,
which can differ from the environment of the running app process.

The agent host runs from a bundle (`dist/agent-host.js`, built with its control tool by the image build). To build and
run it outside Docker, from the repository root:

```bash
npm run build:agent-host
RF_AGENT_HOST_ALLOW_NON_ROOT=1 RF_AGENT_HOST_SOCKET="$PWD/.data/run/agent-host.sock" \
  RF_AGENT_HOST_STATE="$PWD/.data/agent-host/state.json" RF_RUNTIME_DATA_ROOT="$PWD/.data" \
  RF_SOURCE_CODE_ROOT="$PWD/.data/code" node dist/agent-host.js
```

The app finds that host when it is started with the same `RF_AGENT_HOST_SOCKET`.

Application logs are persisted outside the container with host bind mounts:

- `./.data/logs` -> `/srv/recursive-factory/logs` (app runtime logs)
- `./.data/test-logs` -> `/srv/recursive-factory/logs` (containerized test logs)

Logging behavior:

- Structured JSON logs always emit to console and rotated daily log files.
- Default file pattern: `app-YYYY-MM-DD.log`.
- Retention is capped to 14 days (`RF_LOG_RETENTION_DAYS=14`).
- Configure via `RF_LOG_DIR`, `RF_LOG_LEVEL`, `RF_LOG_ENABLE_CONSOLE`, `RF_LOG_ENABLE_FILE`.

Startup behavior:

- `scripts/container-entrypoint.sh` runs on container start.
- It executes `scripts/run-data-upgrades.mjs` and then starts the app with fail-fast behavior.
- App startup runs versioned data upgrades (`data_schema_version`) to keep persisted data at the current supported version.
- It executes `scripts/bootstrap-project-users.mjs`, which recreates deterministic Linux users for known projects.
- Claude CLI is installed globally in the image and available for all project users.
- Username and UID/GID are stable from project ID hashing with collision retries.
- Project-scoped Git/Claude actions run with that project user identity and `$HOME`.
- An internal scheduler runs daily at configured midnight timezone and executes the Claude CLI self-update job.

Containerized tests:

```bash
npm run docker:test
```

The image `app` and `agent-host` run is pruned of development dependencies (`npm prune --omit=dev`). `docker:test` rebuilds a separate image
(`recursive-factory:test`, the Dockerfile's `test` stage) that has them.

CI:

- GitHub Actions (`.github/workflows/ci.yml`) runs on every push to `main` and `rf/**`, on pull requests, and by hand (`gh workflow run CI --ref <branch>`). It builds the shipped and test images, runs lint and tests in the test image, and checks that the shipped image loads its native modules and serves the login page. A review branch the app pushes leaves `.github` changes out and takes those files from `main`, so a held change to `ci.yml` is tested only once it is applied to `main`.
- `bash scripts/ci-local.sh` builds both images on the server, checks the shipped one (agent host start, git token isolation, native modules, login page) and runs lint and tests in the test image; the operator runs it before moving `main`.

Reset behavior:

- Recreating containers is safe while keeping volumes.
- Removing `rf_homes` resets per-project Claude CLI auth/settings.
