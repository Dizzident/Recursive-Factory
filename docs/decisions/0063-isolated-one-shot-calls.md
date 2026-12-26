# 0063. The app's own Claude calls load nothing from the project, and no agent chooses their login

- **Status:** built by the operator, an AI, on 2026-12-26; no person has accepted it yet, and no real call has confirmed what the CLI does with it
- **Date:** 2026-12-26

**Context.** Plans, owner reviews, reflections and playbook runs are one-shot `claude` calls in folders that the project's agents can write. Settings, hooks, plugins or a `CLAUDE.md` planted there would have steered the call that judges the agent's work. The login stored in the project's home is a file agents can write too.

**Decision.**

- A call loads no settings, hooks, MCP servers, plugins, skills, agents or instruction files by itself, and runs in a new, empty home that is removed afterwards (`lib/claude/one-shot-isolation.ts`). None continues an earlier conversation.
- Where the prompt needs `CLAUDE.md` or `AGENTS.md`, the app quotes them from the recorded commit, each object checked against its id. When they cannot be checked, the plan or review does not run (`lib/claude/project-instructions.ts`).
- The project's stored login is used only when it matches a keyed fingerprint that the app recorded when the login page saved it. **One that was changed or has no record, and a recorded one that is gone, refuses the call**, and the project is told once. The deployment's login is used only where a project has neither a stored login nor a record (`lib/claude/one-shot-login.ts`).
- These files are protected (`GATE_CODE_FILES`).

**Alternatives.** Falling back to the deployment's login when the stored one is not usable: built first and replaced the same day, because an agent could then choose who pays and bring that login into processes of the project's user. A separate Unix user for these calls: safer, not built (gap 95 (a)).

**Consequences.** An agent can stop its project's plans, reviews and playbook runs by planting, changing or deleting that file, or by damaging the repository's objects; it cannot choose the login. A project that signed in before 2026-12-26 has to sign in once more. So does one whose recorded login Claude itself no longer accepts, for example because it ran out: the app cannot see that beforehand, the call fails, and it does not try the deployment's login. Playbook runs, consults and joint reviews no longer get the instruction files unless the app quotes them. Before anyone relies on it, a person runs `scripts/smoke-in-container.sh` (`../PLAYBOOKS.md`). What stays open: `../security/threat-model.md`, gap 95.
