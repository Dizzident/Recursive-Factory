# 0034. Developer profile

- **Status:** accepted
- **Date:** 2026-12-23

**Context.** The project owner asked to limit what the developer writes: which languages it may use, and rules for each (it-776). Owners' instruction files (`0020-owner-builder-instructions.md`) are advice in prompts that owners write; nothing limited languages, and nothing checked finished work against such a list.

**Decision** (the approved plan of it-776 Part A, with the project owner's conditions in decision `dec-7f74eaba5dec`).

- **Its own record type**, one per project, with a version per save. It is not a playbook record: it cannot be run, scheduled, reviewed by the Playbook Reviewer or act as an owner, and a playbook edit cannot wipe it. It is shown in the playbooks area.
- **It only adds strictness.** The finished-work gate asks and sends back everything it did before. The profile acts only where the app would otherwise accept the work (or adds its findings to a question already asked), and it never accepts anything.
- **Matching by file name**, on the files the session added or changed only, so existing code can never block a session. No file is opened and nothing from a profile is run.
- **Text rules cannot be enforced.** The app cannot tell whether work meets a sentence. Enforce needs a named check the app already runs, or is the setting for files that match no language. Files that match none default to Enforce.
- **What others are told.** Acceptance decisions, the activity list, the daily digest and the workflow tell a language and a rule by position, with file names and result labels; saved names and rule text stay on the profile screen, in prompts and in the builder's send-back (Security's stricter option).
- **Who may change it.** Administrators and power users with access to the project may tighten; only administrators may loosen. A change counts as loosening when it could let a check pass that did not before or takes a rule out of the prompts: a lower mode, a removed or reworded rule or check, and any added or removed language or file name (an added one allows files that were not allowed).
- **Prompts.** Text a person saves on the screen reaches planner and builder prompts without the instruction gate; the project owner accepted this weakening. Anything a later improvement loop proposes must pass the gate and a person first.
- **Send-backs** are counted with the unfinished-work send-backs, which are never reset for a session, not with the owners' rounds, which reset after each approval.

**Consequences.** Rules are text, so an added rule counts as tightening whatever it says: a power user can write one that tells agents to do less. The app's own checks and gates still apply. A profile too long to reach the prompts whole is refused. Lines that name a safety topic are refused, also when they forbid something ("never log secrets"); such rules belong in the owners' instruction files. An enforced check that the project cannot run goes back to the agent, which cannot fix it, until a person is asked. Changes inside service repository submodules are not seen; only the submodule's path in the parent is. The improvement loop and the profile of the factory's own project are not built (it-776 Parts B and C).
