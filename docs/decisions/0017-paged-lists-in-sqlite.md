# 0017 Lists are filtered and paged in SQLite

- **Status:** accepted (amends `0001-sqlite-generic-records.md`)
- **Date:** 2026-12-22

**Context.** Screens and list APIs loaded every record of a type and filtered, sorted and counted in JavaScript. A long-running factory holds tens of thousands of entries.

**Decision.** Lists and counts that grow are queries over `records` using `json_extract`, with partial expression indexes (data schema 14) and keyset pagination (50 per page, at most 100). Records stay JSON in one table. The scope a user may see is applied inside the queries as well, as an extra filter only (`lib/list-scope.ts`).

- **Attention items:** the SQL query (`pageAttentionItems`, `countAttentionItems`) is authoritative for screens and counts. `listAttentionItemsForUser` has no production caller left; it is kept as the reference of the parity test in `tests/list-access.test.tsx`.
- **Pipeline:** power users and administrators still see every project's tasks unfiltered (`../security/threat-model.md` gap 29). A project filter narrows to the user's own memberships, administrators included.
- **Search** is `LIKE` over these fields only: tasks (id, description, proposed change, reflection text); sessions (id, initial prompt); audit (rule id, summary, outcome); playbook runs (id, report summary, error); workflow runs (id, title); thread messages (role, summary); attention items (title, detail, recommendation); investigations (query, summary); feedback (comment, theme); projects in the API (id, name, description); repositories in the API (name, description, GitHub name). Never secret or encrypted fields, tokens, cookies or conversation logs.

**Consequences.** Every filtered or sorted field needs an index expression identical to the query's. `LIKE` is unindexed and can be slow on a large list that is not narrowed (`../security/threat-model.md` gap 7); full-text search was not added. Jobs that need every row (dispatch, budgets, triage, reflection, collectors, owner review, duplicate checks) still read them all.
