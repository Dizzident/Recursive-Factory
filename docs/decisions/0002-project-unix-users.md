# 0002 A Unix user per project

- **Status:** accepted
- **Date:** 2026-02-24

**Context.** Agents run shell commands in project code, on the same host as the app's data and secrets.

**Decision.** Each project gets a deterministic Unix user with its own 0700 home and project folder. Claude, git and checks run as that user with the app's secrets and `RF_*` settings removed from the environment (`lib/project-user-runtime.ts`).

**Consequences.** The containers run as root in order to switch users. App data and logs are root-only (`scripts/container-entrypoint.sh`). Isolation is by file permissions only: no per-project network, process or resource isolation.
