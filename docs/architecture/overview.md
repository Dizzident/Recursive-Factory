# Architecture overview

Owner: Architect. Read with `data-model.md`, `flows.md`, `conventions.md` and `../decisions/`. Behaviour is specified in `SPEC.md`.

Recursive Factory is a web app (Next.js, React, TypeScript, SQLite) in which people describe changes and Claude agents plan, build and check them in the project's GitHub repositories. It also operates and improves itself (project `p-recursive-factory`).

## Design rules that must survive change

1. **One writer per store.** Only the web app writes the database. The agent host writes files (conversation logs, its state file) and never opens SQLite (`lib/agent-host/host.ts`, `../AGENT_HOST.md`).
2. **The web app owns no conversation process.** Execution sessions run in the agent host, so a web restart or deploy does not touch them (`lib/agent-host/session-link.ts`). Short read-only one-shots still run in the app (`lib/claude/one-shot.ts`).
3. **Project code runs as the project's Unix user** with app secrets stripped (`lib/project-user-runtime.ts`). The one exception is git that carries a GitHub key, which runs as `rf-git` and never inside a checkout (`../decisions/0010-authenticated-git-as-separate-user.md`).
4. **Only the app talks to GitHub with credentials** (`lib/git-runtime.ts`, `lib/git-network.ts`).
5. **Each session works in its own git worktree**; accepted work is combined on `rf/integration` (`lib/integration.ts`). The app moves the default branch only by an unforced fast-forward to tested work of `rf/integration`, when the project's rule allows it (`lib/auto-update/main-move.ts`, `../decisions/0061-unattended-updates.md`).
6. **The app asks a person only through decision requests** (`lib/autonomy/decisions.ts`), and hard stops always ask (`lib/autonomy/policy.ts`).

## Processes

| Process | Started by | Does | Holds |
|---|---|---|---|
| `app` | `docker-compose.yml`, `npm run start` | UI, server actions, API routes, scheduler, autopilot, dispatcher, integration, one-shots | database, app secrets, GitHub tokens |
| `agent-host` | `node dist/agent-host.js`, bundled from `scripts/agent-host.mjs` at image build (same image) | owns the Claude CLI processes of execution sessions; control socket only, no TCP port | no database, no app secrets |
| `test` | `npm run docker:test` | rebuilds the `test` image (with dev dependencies, which the image of the other two leaves out) and runs the test suite on its own data volume | test data only |

Both long-lived containers run as root and switch to a project user to spawn project processes. They share the code, data, homes, run and log volumes (`docker-compose.yml`). The app talks to the host over the Unix socket `agent-host.sock` (JSON lines, `lib/agent-host/protocol.ts`). The two are on separate Docker networks (`app` on `default`, `agent-host` on `agents`), which reduces and does not close the path from agents to the app (`../security/threat-model.md`, Known gap 58).

The app's port is published on the host's loopback by default; `RF_HOST_BIND` opens it to another address (`docker-compose.yml`, `../decisions/0027-published-port-on-loopback.md`).

Boot: `instrumentation.ts` → `lib/startup.ts` (registers scheduler jobs, installs playbook and owner templates, recovers background jobs, reconciles worktrees, starts the host reconcile loop and the dispatcher). Container start runs `scripts/container-entrypoint.sh`.

## Component map

| Directory / file | Responsibility |
|---|---|
| `app/(workspace)/**`, `app/(auth)/**` | pages and server actions |
| `app/api/**` | session stream and messages, projects and repositories, Claude login, GitHub connect, OAuth |
| `components/` | shared React components, among them the list filter form and pager (`list-filters.tsx`, `list-pager.tsx`) |
| `lib/mock-db.ts` | the data layer (the name is historical: it is the real SQLite store) |
| `lib/db/connection.ts` | the SQLite connection |
| `lib/list-query.ts`, `lib/list-scope.ts` | list filters, page size and cursors; which projects' rows a signed-in user's lists may return |
| `lib/autonomy/` | intervention policy, hard stops, decisions, dispatcher, finished work, recovery, proposals, the possibly-already-done note (`prior-work.ts`), whose yes counts (`who-accepted.ts`), what owners left for a person (`carried-escalations.ts`), slice order and the share of work on the factory itself |
| `lib/delegate/` | the delegate's trial: proposes answers to routine questions to measure agreement, never answers, off until a person switches it on (`../decisions/0058-delegate-trial.md`) |
| `lib/dispatch/` | when and what to dispatch: events, areas, cadence, locks, backoff, usage limits, pause and "Hold new tasks" (`../decisions/0064-limits-on-queued-work.md`) |
| `lib/parallel/` | session slots and limits |
| `lib/ci-watch/`, `lib/untrusted-text.ts` | GitHub CI watch; marking of text from outside the app |
| `lib/team-manager/` | Finds stuck work and runs the closed list of operations that unstick it (`../PLAYBOOKS.md`) |
| `lib/workflows/` | playbook workflows: definitions, engine, threads, live view |
| `lib/claude/` | Claude runtime: auth, one-shots and what cuts them off from the project (`../decisions/0063-isolated-one-shot-calls.md`), plans, background jobs, recorder, runtime sessions |
| `lib/agent-host/` | host process, protocol, client, reconcile, drain |
| `lib/playbooks/` | playbooks, owners, collectors, proposals, grading, reuse of an owner's answer for unchanged work (`../decisions/0065-reuse-of-unchanged-reviews.md`), the owners' daily task limit |
| `lib/developer-profile.ts` | the developer profile's rules: validation, loosening, file matching, judging and prompt text; pure (`../decisions/0034-developer-profile.md`) |
| `lib/git-runtime.ts`, `git-network.ts`, `git-worktrees.ts`, `git-base.ts`, `git-protected-paths.ts`, `git-derived-records.ts`, `held-files-decision.ts`, `plan-checkout.ts`, `plan-drift.ts`, `session-workspace.ts`, `integration.ts`, `integration-additions.ts`, `integration-handback.ts`, `integration-numbers.ts` | git |
| `lib/auth.ts`, `access-*.ts`, `oauth.ts`, `security/`, `project-user-runtime.ts` | sign-in, access, encryption, sandbox |
| `lib/screenshots/` | only a switch for review screenshots, fixed to off; there is no renderer (`../decisions/0047-review-screenshots-not-built.md`) |
| `lib/project-files.ts` | file work in project homes and checkouts, run as the project's user (`../decisions/0022-project-file-work-as-project-user.md`) |
| `lib/maintenance/` | the `disk_maintenance` job: disk alert and removal of `node_modules` in finished worktrees (not `maintenance-command.ts`) |
| `lib/notices/` | notices by condition: the `notice_checks` job, findings that join a notice of their playbook, and the list of what only the user can do |
| `lib/maintenance-command.ts` | allow-listed maintenance commands, without database imports (the Claude auto-update and its operator check) |
| `lib/github-disconnect.ts` | a user removing their own GitHub connection: revoke first, audited removal only after a failure |
| `lib/project-cleanup.ts` | removing what a deleted or rolled-back project leaves on the server, step by step and retryable |
| `lib/plan-job.ts` | manual plan proposals as background jobs in the plan lane |
| `lib/claude/permission-requests.ts` | tool permissions with no browser attached: the owner's decision, one-time delivery, cleanup |
| `lib/related-work.ts` | the related-work section of planner and builder prompts: other sessions' ids and planned paths, recent commit ids, no titles or subjects |
| `app/api/changes`, `components/live-refresh.tsx` | the change check open pages poll, and the refetch when it moves (`../decisions/0029-live-refresh-change-counters.md`) |
| `scripts/host-updater.sh`, `scripts/host-updater-state.mjs`, `lib/host-updater/` | the host updater: a script of the operator's account on the server that deploys tested `main` and rolls back, the read-only helper it runs in the app container, and the app's reader of its status, history and quiesce request |
| `lib/auto-update/` | the app's move of the default branch (`main-move.ts`) and the digest line about automatic updates |
| `lib/logging/`, `lib/scheduler.ts`, `lib/startup.ts`, `lib/feedback/` | logging, scheduled jobs, boot, user feedback |
| `scripts/` | container entrypoint, data upgrade check, agent host, operator deploy scripts and maintenance check (`build-agent-host.mjs` bundles the host, its control tool and the check) |
| `tests/` | Vitest suite |
| `screens/` | design mockups: visual reference only |

## From task to merged change

1. **Task**: a person starts a session with a brief, or an improvement task is queued (reflection, feedback, playbook, owner consult).
2. **Dispatch**: queued tasks the policy allows are batched by type and area (`lib/autonomy/dispatcher.ts`).
3. **Plan**: a read-only one-shot plans against the commit the session will start from; risky plans go to the owners and/or a person.
4. **Execute**: the agent host runs Claude in the session's own worktree on `rf/session-<id>` or the branch the brief names.
5. **Check**: clean tree, commits, `npm run typecheck`, `npm test`, `npm run lint` (if the project has it), then owner review (`lib/autonomy/finished-work.ts`).
6. **Accept**: the session is completed, its branch pushed, its reflection queued (`lib/session-lifecycle.ts`).
7. **Integrate**: with a parallel limit above 1, the branch is merged, the merged change reviewed and checked, and only then is `rf/integration` moved to it (`lib/integration.ts`, `lib/integration-review.ts`).
8. **Merge and deploy**: the app fast-forwards the default branch to work that passed its checks and GitHub CI, when the rule allows it, or a person merges. The host updater on the server deploys a newer `main` that passed CI when the app is idle, and goes back after a failed check (`../HOST_UPDATER.md`, `../decisions/0061-unattended-updates.md`); the operator can still deploy by hand (`scripts/deploy-web.sh`, `scripts/deploy-agent-host.sh`).

Details: `flows.md`.
