# 0021 A UX Designer owner keeps the look and feel

- **Status:** accepted
- **Date:** 2026-12-23

**Context.** Nothing owned the design. The mockups in `screens/**` are the reference a person approved, but no owner compared new pages and components with them. The project's owner asked for a UX Designer of the same class as the Architect and Security.

**Decision.** A third owner template, `ux-designer-owner`, owns `docs/design/**`, reviews the interface and runs a weekly check (`../OWNERS.md`). Change delivery has a named UX review step; saved copies got it at data schema v17 (`../WORKFLOWS.md`).

Conditions, decided by Claude acting as operator, to whom the project owner delegated these decisions in chat on 2026-12-22 (decision dec-ca1090f2b741):

- A change to `screens/**` always asks a person (`diffHardStopPaths`).
- The UX Designer clears no hard stop and its approval never stands in for asking a person. Only Security and the Architect clear stops.
- The UX review counts only as a direct input of acceptance; a UX review that did not finish blocks acceptance.
- Route paths with `()` or `[]` reach the owners of a plan, for every owner.
- It is enabled in `p-recursive-factory`; elsewhere it starts as the other owners do (on in new projects, schedule off in existing ones).

**Consequences.** Interface changes cost one more owner run and can ask a person more often. Its own approval still does what every owner's does elsewhere: its findings become owner-approved tasks, and rules added to its builder instructions after a person accepted the first version take effect on its review (`0020-owner-builder-instructions.md`). It reads code and mockups, not rendered pages. Security's role in clearing stops (`0011-owners-clear-plan-stops.md`) is unchanged.
