# 0036. Sessions that change a numbered register or an instruction file run one at a time

- **Status:** accepted
- **Date:** 2026-12-24

**Context.** On 2026-12-22 five planned sessions waited behind one session only because each also updated `docs/architecture/flows.md` or the threat model, so documents under `docs/` stopped holding work back. Since then merges into `rf/integration` have conflicted again and again on a few of them: the threat model, the decision-record index and `docs/security/builder-instructions.md` (it-720, with it-769's cases). Two sessions can also take the same gap or record number, which git may merge without a word.

**Decision** (the approved plan of it-720, Part A; scope set by Claude acting as operator under the project owner's delegation of 2026-12-22).

- **This reverses the 2026-12-22 rule, for these files only.** A plan that lists `docs/security/threat-model.md`, anything in `docs/decisions/` (the index included) or a `builder-instructions.md` as a file to change gets a `serial:` area beside the ordinary one (`lib/dispatch/areas.ts`), and such sessions run one at a time: one key for the threat model, one for all decision records, one per instruction file. `flows.md` and every other document still never collide.
- **Instruction files get no union merge.** It would put in force a combined text that no person accepted, and the instruction gate accepts one change at a time.
- **Integration hands back a number the branch doubled** (`lib/integration-numbers.ts`): more entries under it than at the merge base, more than one after the merge, and at least one added entry not already on integration. A duplicate already on `rf/integration` holds back no later session. Nothing is renumbered or resolved by the app.

**Consequences.** More waiting and fewer sessions in parallel. This reduces integration conflicts in these files and does not end them:

- Accepted work that is not yet merged holds nothing.
- A session that edits these files without listing them in its plan is not held at start.
- A plan that lists only a parent directory, such as `docs/security/`, is not held.
- Sessions whose areas were stored before this change are not held.
- The number check is skipped, with a warning, when git cannot read a ref or a file, and the merge goes ahead (`../security/threat-model.md`, gap 62).
