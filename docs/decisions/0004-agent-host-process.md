# 0004 Agent conversations live in a separate process

- **Status:** accepted
- **Date:** 2026-12-21

**Context.** The web app owned the Claude processes, so every restart or deploy killed running agents.

**Decision.** A separate long-lived container, the agent host, owns the processes. The app is its client over a root-only Unix socket. The host writes files and does not use the database (`lib/agent-host/`, `../AGENT_HOST.md`).

**Consequences.** Web deploys do not touch conversations; updating the host is a pause and resume. Two processes must agree on a protocol version. The app's records can lag and catch up from a stored offset.
