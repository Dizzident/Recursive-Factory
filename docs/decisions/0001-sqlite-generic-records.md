# 0001 SQLite with one generic records table

- **Status:** accepted
- **Date:** 2026-02-21

**Context.** One application instance; the entity shapes change often.

**Decision.** SQLite through `better-sqlite3`. Most entities are JSON rows in `records(type, id, json, …)`; things that need columns or constraints (repositories, runtime sessions, scheduler, secrets) have their own tables (`lib/mock-db.ts`).

**Consequences.** A new field or record type needs no table change. Queries read all records of a type and filter in code. No database constraints between records. A data schema version guards shape changes (`../architecture/data-model.md`).
