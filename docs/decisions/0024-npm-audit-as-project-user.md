# 0024 The dependency audit runs as the project's user

- **Status:** accepted
- **Date:** 2026-12-23

**Context.** The Security collector ran `npm audit --prefix <checkout>` as root. npm obeys that folder's `.npmrc`, which agents can write, so a project could choose where root created files, and the registry and CA file used.

**Decision.** The audit runs as the project's Unix user, on an app-owned copy of the committed `package.json` and `package-lock.json` (`lib/playbooks/collectors/npm-audit.ts`). Its environment is the maintenance allow list plus that user's HOME, USER and LOGNAME and minus every proxy value, not `withProjectEnv`, through an opt-in on `runAsProjectUserAsync` that only the audit uses. Every failure reads as unknown.

Accepted, the move and the opt-in, by Claude acting as operator, to whom the project owner delegated these decisions in chat on 2026-12-22 (decision dec-aceac71412a9).

This differs from the proposed task in `../proposals/maintenance-user.md` (it-671), which would run the audit as a separate `rf-maint` user. That proposal is unchanged.

**Consequences.** Project `.npmrc` settings are not given to npm. A checkout that sets a registry, CA or proxy there reads as unknown, and so does the audit while the app has a proxy variable set. The result can be steered by the project; limits in `../security/threat-model.md` gap 38.
