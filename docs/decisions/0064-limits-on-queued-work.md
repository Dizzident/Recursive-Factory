# 0064. Limits on which queued work starts and how much the owners add

- **Status:** proposed, and built by the operator, an AI, on 2026-12-26. The project owner, a person, accepted in chat that day at 13:31 UTC that owners add at most five smaller tasks a day (the operator reports it; there is no decision id in the app). Nothing else here was named to them
- **Date:** 2026-12-26

**Context.** The factory's own reviews filed more work about the factory than it could do, so the project's product work waited. An operator also needed a way to hold the queue without stopping work under way.

**Decision.**

- **Hold new tasks** (`lib/dispatch/pause.ts`): an administrator's switch per project. No queued task starts; approved sessions and work under way go on. It is checked at every start and again when a waiting plan's turn comes, and setting and releasing it are in the audit list. A version without the switch would start the queue, so a step before a rollback writes it on each task (`../AGENT_HOST.md`).
- **A quarter for the process** (`lib/autonomy/process-share.ts`, `RF_PROCESS_TASK_PERCENT`): work on the factory itself is at most 25% of the tasks started in 24 hours, only while other work can start. Not limited: what is labelled urgent, fixes of the CI watch, improvements the Security owner raised and starts a person approved.
- **Five owner tasks a day** (`lib/playbooks/filing-cap.ts`, `RF_OWNER_TASKS_PER_DAY`): it never holds back a finding rated high or critical, or without a readable rating. What is left out stays listed until its own owner has judged it or its task exists; nothing ends by age or by the length of the list.

**None of the three is a safety check.** They delay work and approve nothing.

**Consequences.** `GATE_CODE_FILES` has a second use here: a task that names only protected files or documents counts as work on the process, so adding a file to that list also slows ordinary fixes to it. A task that names no file, or a product file as well, escapes the share. An owner that rates a serious finding medium makes it wait. The list of left-out findings can grow; the prompt shows the most serious and longest waiting first and says how many it leaves out. How each is counted: `../architecture/flows.md`, "Dispatch".
