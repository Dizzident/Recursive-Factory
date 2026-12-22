# Proposed rule: retention of high-volume records

**Status: a proposal awaiting a person's decision. Nothing is implemented, and nothing is deleted or archived.** Deleting data always asks a person (`../security/policy.md` §1).

## Why

After two days the live database held 990 autopilot audit entries, 646 Claude usage records, 543 workflow messages and 412 playbook runs (figures from the task that asked for this, not measured here). Lists stay fast with them (`../decisions/0017-paged-lists-in-sqlite.md`), but the database, its backups and unindexed text search keep growing.

## Proposal

| Type | Keep in the database | Then |
|---|---|---|
| `autopilot_audit` | 12 months | export to a compressed file in the data root, then delete |
| `claude_usage` | 90 days in detail | replace by one total per project, source and day; keep the totals |
| `workflow_message` | 6 months after its run finished; all of an unfinished run | export with the run, then delete |
| `playbook_run` | 6 months; always the last 30 of each playbook, reference examples, and runs a pending proposal or open attention item points to | export, then delete |

Exports are root-only, like the database. Attention items, tasks and sessions are not covered.

## Questions for the person

1. Are these periods right, and must audit entries be kept longer?
2. Is deleting after an export acceptable, or should nothing ever be deleted (archive tables instead)?
3. Who may read an export, and for how long is it kept?

## Before anything is built

Backups do not exist (threat model, known gap "No backups"); they come first. Cost reports, budgets and grading read old rows, so each needs a check that the rule leaves what it reads.
