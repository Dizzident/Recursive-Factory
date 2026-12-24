# 0042. Agents are removed

- **Status:** accepted
- **Date:** 2026-12-24

**Context.** Agents were one-sentence personas. Every session and playbook used `a-fullstack`, the other two never ran, and no code read their tools. Playbooks, workflows, owner playbooks and the developer profile had taken over what agents were meant for. The project owner asked on 2026-12-23 for them to be removed, and approved the removal and its costs on 2026-12-24 (it-779; recorded in the app's approval of session s-1457's plan, entered by Claude in the owner's browser at the owner's request).

**Decision.**

- **What replaced each part.** Persona prompts: two fixed sentences in `lib/developer-profile.ts`. Jobs: playbooks and workflows. Rules: the owner playbooks and their builder-instruction files. Developer limits: the developer profile. The `/agents` page, agent pickers, filter and names are gone.
- **Two sentences.** The security sentence goes to the Security owner's runs (a condition of the approval; installed Security owners stored `a-fullstack` until now, so this changes their prompt) and to records that stored `a-security`. Everything else gets the full stack one. Plans, reflections, playbook and owner runs and the Team Manager get them; the building conversation gets none. The reflection sentence falls, as Security's review reads it, under the approval of 2026-12-24 14:59 UTC, which accepts 'stored agent instructions are no longer used' (it does not name reflection). The developer profile gained no field: an editable instruction would be a new way to change what Claude is told without review.
- **Kept refusals.** Dispatch, playbook create and save, playbook and owner runs, standard and owner playbook install and manual session creation still refuse without a usable record (`hasUsableSetupRecord`). Dropping them would weaken what is refused and no person accepted that. An empty database seeds the `a-fullstack` record only. The app never recreates it on an existing database: an operator restores it from a backup.
- **Gate code.** The dispatcher's agent lookup is replaced by the same check.
- **Old data.** No session, playbook, run, agent record or version note is changed or deleted. Stored `agentId` values are history; a playbook keeps its own when saved. Data schema 30 changes no record; it stops older code, which expects an agent on every record.
- **The `/agents` access rule is kept** in `lib/access-rules.ts`: removing it would loosen the path, and no person accepted that.

**Consequences.** Saving an agent as a draft no longer stops the autopilot, and the "Run Test Suite" check for injected instructions is gone. The stop that remains is the dispatch pause, now set by an administrator on a project's Autonomy page. Stored and custom agent prompts no longer reach Claude, and the Security Audit and Bug Fix agents are no longer created.
