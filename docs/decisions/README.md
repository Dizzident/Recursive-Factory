# Decision records

Owner: Architect. One short record per significant decision. These first records were written afterwards from the code; dates are those of the commit that introduced the decision.

## Format

File `NNNN-short-name.md` for the records numbered before 2026-12-26; a new record is `<session id>-<n>-short-name.md` (for example `s-1610-1-cache-design.md`), so two sessions never take the same name (decision 0060). Each has: title, **Status** (`accepted`, `superseded by NNNN`, `proposed`), **Date**, **Context**, **Decision**, **Consequences**. A decision is changed by a new record that supersedes it. A part of one may be changed by a dated paragraph in the record itself ("Changed on") that says who accepted it, as in 0032, 0046 and 0053. Every number from 0001 to 0065 has its file.

## Index

[`index.md`](index.md), which the app writes at each merge, lists every record. The table below, with a one-line summary of each, was kept by hand until 2026-12-26 and is no longer added to.

| Record | Decision |
|---|---|
| `0001-sqlite-generic-records.md` | SQLite with one generic records table |
| `0002-project-unix-users.md` | A Unix user per project |
| `0003-worktrees-and-integration-branch.md` | A worktree per session, one integration branch |
| `0004-agent-host-process.md` | Agent conversations live in a separate process |
| `0005-owner-review-by-area.md` | Owners review by area |
| `0006-event-driven-dispatch.md` | Event-driven dispatch with a fallback timer |
| `0007-auto-permission-mode.md` | Auto permission mode with denied tools |
| `0008-no-github-credentials-for-agents.md` | Agents hold no GitHub credentials |
| `0009-playbook-workflows.md` | Ordered playbook workflows on an engine of our own |
| `0010-authenticated-git-as-separate-user.md` | Git that carries a GitHub key runs as its own user |
| `0011-owners-clear-plan-stops.md` | Owners may clear some hard stops on a plan |
| `0012-owners-clear-stricter-changes.md` | Owners may clear stricter-only changes; plans are redone before a person is asked |
| `0013-reflect-once-on-a-cheaper-model.md` | Reflect at most once, on a cheaper capped model |
| `0014-second-check-of-set-aside-stops.md` | A second check of set-aside hard stops, which can only add them |
| `0015-send-back-completion-conditions.md` | Sent-back work must contain the current integration tip; a saved commit only adds a condition |
| `0016-cheaper-owner-review-rounds.md` | Repeat reviews see the last round (reversals marked, relied-on wording quoted: prompt text; the mark is read since 0046); no design review for version bumps; Security reviews `lib/mock-db.ts` |
| `0017-paged-lists-in-sqlite.md` | Lists are filtered, counted and paged in SQLite, with the access scope as an extra filter |
| `0018-ci-watch.md` | The app reads CI logs unattended and queues fixes; outside text never chooses a branch |
| `0019-held-back-protected-files.md` | `.github` and CODEOWNERS changes are held back from review pushes for a person to apply |
| `0020-owner-builder-instructions.md` | Owners own the instructions to planners and builders, read only from the reviewed blob |
| `0021-ux-designer-owner.md` | A UX Designer owner; mockups always need a person; its approval never replaces one |
| `0022-project-file-work-as-project-user.md` | File work in project folders runs as the project's user |
| `0023-closed-protective-forms.md` | Only closed protective forms set a hard-stop mention aside |
| `0024-npm-audit-as-project-user.md` | The dependency audit runs as the project's user, with the maintenance environment |
| `0025-owners-joint-review.md` | Owners review together in a members-only chat; code limits what the ranking changes |
| `0026-disk-maintenance.md` | Disk is freed by deleting only rebuildable folders, as the project user; an alert from 85% |
| `0027-published-port-on-loopback.md` | The app's port is published on loopback by default; `RF_HOST_BIND` opens it |
| `0028-durable-project-cleanup.md` | Deleting a project records what is left to remove and retries it; contents are removed as the project user |
| `0029-live-refresh-change-counters.md` | Open pages poll per-project change counters and refetch when they move |
| `0030-quality-manager-owner.md` | A Quality Manager tries to break every finished change; its findings need evidence and its approval replaces nobody's |
| `0031-tool-permission-decisions.md` | A tool permission with no browser attached becomes an owner-only decision that can only deny |
| `0032-review-at-integration.md` | The merged change is reviewed before `rf/integration` moves; held work is sent back or kept out. Two ways to end held work as merged without the app's merge were added on 2026-12-26; no person has accepted them |
| `0033-attention-repeats.md` | Repeats in the attention inbox fold on an identical title and keep the earlier text |
| `0034-developer-profile.md` | A per-project developer profile limits languages and adds rules; it only adds strictness, and only administrators loosen it |
| `0035-host-updater-report-only.md` | Superseded by 0061. The script on the server only reported whether a newer version waits |
| `0036-team-manager.md` | A Team Manager finds stuck work; its own runs act only through a capped, closed list; it also owns the change delivery and incident workflows |
| `0037-serialise-numbered-documents.md` | Sessions whose plans change the threat model, the decision records or an instruction file run one at a time, and integration hands back a gap or record number the branch doubled |
| `0038-security-verdict-on-weakenings.md` | The word match on security documents is a hint; Security's verdict per file sends a weakening to a person |
| `0039-acceptance-carries-forward.md` | A person's acceptance counts for a later commit of the session only when it is the accepted work merged with rf/integration, apart from tests and renumbering, and Security finds nothing newly weakened |
| `0040-waiting-plans-give-way-on-yes.md` | A plan that waits to start gives way to more urgent work only on a person's yes; batches are capped at 10 code areas and oversized plans are split without losing a pending question |
| `0041-named-weakening-asks-a-person.md` | A plan that writes `Weakening to accept:` goes to a person even when every owner approves; only that wording is matched |
| `0042-agents-removed.md` | Agents are removed: two fixed instruction sentences replace their prompts, and the refusals that needed an agent are kept |
| `0043-design-first.md` | A design-first task gets a design session that writes a decision record with slices; once merged, each slice becomes its own task |
| `0044-decision-rules-first-slice.md` | Decision rules are stored and matched but answer nothing; the only choices are reject and always ask |
| `0045-what-owner-reviewers-read.md` | Owners read the session's live folder for finished work only while it is clean at the judged commit; otherwise a person is asked |
| `0046-marked-reversals-and-commit-match.md` | A request marked as reversing an earlier one goes to a person; finished work is accepted on its own only when every reviewing owner saw the checked commit; nothing is merged or narrowed; since 2026-12-26 requests go back before another owner's question for a person, which is kept and asked later |
| `0047-review-screenshots-not-built.md` | Review screenshots are not built yet: only a switch fixed to off; four weakenings are accepted for later tasks, which each need a person's approval |
| `0048-finished-review-reuse-shadow-mode.md` | A merge review logs whether the finished-work review could have been reused; the owners are still asked and nothing is skipped |
| `0049-release-manager.md` | Proposed, not built: an opt-in Release Manager owner does routine release work by code; each loosening is fixed off, accepted by nobody; its fast-forward and deploy window are replaced by 0061 |
| `0050-numbered-documents-three-at-once.md` | Up to three sessions at once may change the threat model or the decision records; instruction files still take one at a time |
| `0051-decide-by-risk-level.md` | Proposed: trivial, moderate and serious levels with an app floor that Security can only raise; an intent document a person accepts; nothing is built or accepted yet |
| `0052-disk-alert-per-filesystem.md` | The app's disk alert keeps one keyed item per filesystem and a closed item quiets only what it names; playbook key matching is not built |
| `0053-account-kinds.md` | Accounts are a person's, the operator's or a delegate's; the operator cannot sign in and answers no question about going over the budget, changing the policy, or giving a playbook a larger budget or a more frequent schedule, and its accepted work is pushed with an administrator's connection; since 2026-12-26 its yes to finished work is never a person's and stands in only for an owner that itself called its question ordinary (accepted by the project owner), and is refused where the work needs a person |
| `0054-private-temp-folders.md` | Each agent conversation gets a private temp folder in the agent host, removed after its session ends; two weakenings accepted by a person on 2026-12-25 |
| `0055-session-end-reason.md` | Why a failed session ended is stored apart from `closedReason`, so a rejected or stopped session is worded neutrally and stays restartable; the project's success rate counts it as a failure, the sessions playbook does not count a rejected plan as one |
| `0056-change-log-words.md` | At finished work and merge review, Security's verdict can clear a change-log line that says weaken or loosen; plans still ask |
| `0057-must-ask-by-effect.md` | The owner's must-ask list is checked by what a change does: refused where the effect happens (pushes, spending limits, upgrades, deploys), else read from the changed code; only a person's yes to that very effect counts, but all owners together may settle a change that only makes one of six approval rules stricter; the operator may accept held work once |
| `0058-delegate-trial.md` | Proposed and built, off by default, not accepted as a whole: an AI proposes answers to routine questions to measure agreement; it cannot answer; a words check holds back only some must-ask questions, so how it treats them is measured |
| `0059-notices-by-condition.md` | A notice belongs to a condition: the app closes what its own tests show is over, a playbook's finding never rewords a notice, joins only its own and is shown there, one playbook has at most 10 notices besides critical and high ones and one that lists the rest, and what only the user can do is one list of the app's own notices; no person has accepted it |
| `0060-app-writes-its-records.md` | The app writes one change-log entry per merge from its records; `docs/security/change-log.md` is frozen; an agent's change to a file only the app writes is refused |
| `0061-unattended-updates.md` | The app fast-forwards `main` to tested work at most hourly, and a timer of the operator's account deploys tested `main` with backup, health checks and rollback; accepted by the project owner on 2026-12-25 and 2026-12-26 |
| `0062-must-ask-at-the-door-to-main.md` | Proposed: finished work is not asked about must-ask matters; what takes effect before any deploy holds the merge, the rest waits before `main` (`mayGoToMain`), all of it asked in one question a day; deploys build only `main` as GitHub has it; a person's yes counts for that very effect wherever it comes up; a rejected effect is undone on `rf/integration` by a commit the app makes |
| `0063-isolated-one-shot-calls.md` | The app's own Claude calls load nothing from the project and run on its login only when the app recorded it; a changed or missing login refuses the call. Proposed and built, accepted by nobody |
| `0064-limits-on-queued-work.md` | "Hold new tasks", at most a quarter of the starts for work on the factory itself, and five smaller owner tasks a day; none of them is a safety check. Proposed and built; only the five tasks were accepted |
| `0065-reuse-of-unchanged-reviews.md` | An owner is not asked again about exactly the same finished work |
