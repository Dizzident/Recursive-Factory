# Proposal: run the app and the agent host without root (it-653)

**Status: proposed, not accepted. Nothing here is implemented or verified.** A person and the Security owner decide. The Architect reviews the design.

## Today

- `Dockerfile` has no `USER` line and `docker-compose.yml` sets `RF_APP_USER: root` for `app` and `agent-host`. Both long-running containers run as root. Neither is privileged or mounts the Docker socket.
- `app` publishes `${RF_HOST_BIND:-127.0.0.1}:${RF_HOST_PORT:-3000}:3000`: loopback only, unless the operator sets `RF_HOST_BIND` (decision `../decisions/0027-published-port-on-loopback.md`). A deployment gets this when the operator runs `scripts/deploy-web.sh`.

## What needs root now

| Need | Where |
|---|---|
| Create project users and groups (`groupadd`, `useradd`), own their homes and project folders | `lib/project-user-runtime.ts`, `scripts/bootstrap-project-users.mjs` |
| Start git, checks and Claude as a project user | `runAsProjectUser`, `runAsProjectUserAsync`, `lib/claude/one-shot.ts`, `lib/claude/auth-terminal-store.ts`, `lib/agent-host/host.ts` |
| Start credentialed git as `rf-git` (uid 19000) | `runAsGitNetworkUser` |
| Read and write project folders and homes directly (for example the Claude token file) | `lib/git-runtime.ts`, `lib/claude/oauth-token-store.ts` and others |
| Keep the database, logs and the host socket away from agents (root-only, 0700) | `scripts/container-entrypoint.sh`, `lib/agent-host/socket-security.ts` (expects uid 0) |
| Prepare mirrors, run data upgrades | `scripts/container-entrypoint.sh` |

## Proposed shape

1. A fixed user `rf-app` owns the database, logs, mirrors' parent and the socket folder (0700, socket 0600). Both containers run as `rf-app`, because they share the socket and volumes.
2. A small setuid-root helper is the only way to change identity. Only `rf-app` may execute it (mode 4750). It:
   - accepts a target uid in the project range, or `rf-git`; never 0, `rf-app` or any other id;
   - runs only an allow list of programs by absolute path, without a shell;
   - builds the environment from what is passed to it, clears supplementary groups, sets no-new-privileges, and closes other file descriptors;
   - creates project users and owns their folders only for ids in the project range, under the code and home roots, without following links.
3. The entrypoint may still start as root for volume ownership and one-time migration, then drop to `rf-app`.

**This helper is a new root boundary.** A bug in it is a path from the app, or from anything that can run as `rf-app`, to root or to every project. Giving Node `CAP_SETUID`/`CAP_SETGID` instead is not proposed: it can switch to uid 0, so it is root by another name.

## Work it implies

- `isRootRuntime()` decides today whether isolation happens at all. It must ask "can I switch users" (helper present), and strict mode must keep failing closed.
- Every direct app read or write inside a project folder or home needs another route: the helper, or a shared group (`RF_SHARED_GID` exists) with narrow modes. List these call sites before estimating.
- The socket check must expect `rf-app`'s uid. The `rf-git` identity must stay unreadable to both `rf-app`'s other processes and project users.
- Existing volumes need a one-time, repeatable ownership change, and a way back.
- The daily update also runs as root: see `maintenance-user.md`.

## Decisions for a person

1. Accept a setuid helper as a root boundary, or keep root and record that risk.
2. Stage it (ownership and helper first, `USER` last) or switch at once.

## Operator notes on the published port (independent of the above)

Agents do not change the published address without a person's approval. The loopback default was approved by the project owner on 2026-12-23 (decision `../decisions/0027-published-port-on-loopback.md`); setting `RF_HOST_BIND` is the operator's choice.

- It takes effect when the operator runs `scripts/deploy-web.sh`. Anyone who reaches the app over the network without a proxy on the server is cut off then.
- If network access is needed, set up a reverse proxy (with TLS) on the server **first**, then deploy. If it is not ready, put `RF_HOST_BIND=0.0.0.0` in the server's `.env`, which keeps IPv4 network access. A firewall alone does not keep network access. `scripts/deploy-web.sh` already checks `127.0.0.1`.
- While the port is open to the network, the risk is real as long as seeded accounts and invitations keep known passwords (threat model, known gap "Default passwords"); there is also no sign-in rate limit and the cookie lacks `secure`. Change those passwords now.
- Binding to localhost does not stop agents inside the containers from reaching the app.
- After any container change, run `docker compose exec app node scripts/check-git-token-isolation.mjs` again.

## When accepted

Record the decision in `docs/security/change-log.md`, add a decision in `docs/decisions/`, and update `docs/security/policy.md`, `threat-model.md`, `docs/architecture/overview.md` and `docs/decisions/0002-project-unix-users.md`'s consequences.
