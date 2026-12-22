# Proposed task: run the Claude update and npm audit as an unprivileged user (it-671)

**Status: a task plan, not accepted or queued. Nothing here is implemented or verified.** Someone has to queue it.

## Problem

The daily `claude_auto_update` job runs `npm install -g <package>@latest` as root (`lib/claude/auto-update-job.ts`). Its environment is allow-listed (`buildMaintenanceEnv`, `lib/scheduler.ts`), but an install script of a malicious package still runs as root and can read the database and the app process's environment (threat model, known gap "Claude auto-update runs as root").

## Change

1. A fixed user `rf-maint` with its own group, **outside the project uid range and different from `rf-git`** (for example 19001, created in the `Dockerfile`), with its own 0700 home and npm global prefix.
2. Every command run through `runAllowlistedCommand` runs as that user: the update, the version checks, and `npm audit` (the Security collector). Without root, strict mode refuses rather than run them as someone else.
3. Environment: the existing allow list, with `HOME` and the npm prefix and cache set to the user's own. A proxy URL with a password would still be passed on.
4. No access to the database, the logs or the agent host socket (they stay root-only; do not add the user to any group).
5. **Root must never execute `claude` from that prefix**, including `claude --version` in the update job and the deployment collector, and login probes (`lib/claude/auth-resolver.ts` takes an optional uid: check every caller). Resolve the binary by absolute path and run it as a non-root user only; do not put the prefix on root's `PATH`.
6. The prefix is readable and executable by project users, writable only by `rf-maint`. Decide whether it is a volume: without one, an update is lost on redeploy (as today).
7. `npm audit --prefix <checkout>` reads an agent-written folder, including its `.npmrc`. `rf-maint` needs read access to that copy only; give it a copy of the package files rather than access to project folders.

## Scope

- **Build-time install** (`npm install -g ...@latest && claude --version` in the `Dockerfile`): proposed as out of scope. No database or app secrets exist during the build. What it installs is still run by root later for the version check, so rule 5 should cover it too. Keeping `@latest` is already decided.
- **The agent host's `claude`:** `docker-compose.yml` shares only the code, data, home, run and log volumes, so the daily update changes the `app` container's global folder only. The agent host keeps the version built into its image until it is redeployed. The task must say whether that is intended; sharing the prefix with the host would extend what a bad package reaches.

## What this does not fix

A malicious `claude` package still runs as each project user during sessions and one-shots, with that project's Claude login and code.

## Verification a person must run in the deployed container

1. The update job succeeds; `ps` shows npm and its install scripts running as `rf-maint`.
2. As `rf-maint`: reading the database, the log folder and `/proc/<app pid>/environ`, and connecting to the host socket, all fail.
3. A test package whose install script records `id` shows `rf-maint`.
4. No root process has an executable under the prefix; a planted `claude` there is never run by root.
5. A project session and a one-shot still start, and the version they report is the expected one, in both containers.
6. `scripts/check-git-token-isolation.mjs` still passes.

A session cannot do these: they need Docker, root and the network.

## Records to update with the change

A decision in `docs/decisions/`; `docs/architecture/conventions.md` (maintenance commands row) and `overview.md`; `docs/security/policy.md` §2, `threat-model.md` (actors and the known gap) and a `change-log.md` line.
