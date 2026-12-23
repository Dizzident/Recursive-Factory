# Parallel sessions

Not part of `SPEC.md`. Several execution sessions of the same project work at once, each in its own git worktree. Built on the intervention policy and autopilot (`docs/AUTONOMY.md`). Plan: `IMPLEMENTATION_PLAN.md` section 28.

## Settings and caps

| Setting | Where | Default | Meaning |
|---|---|---|---|
| `maxParallelSessions` | Project → **Autonomy** tab → "Parallel sessions" | 2 (`p-recursive-factory`: 3) | Execution sessions of this project that may run at once |
| `globalMaxParallelSessions` | Admin → System settings | 4 | Execution sessions across all projects (they share one Claude subscription) |
| `backgroundJobCap` | Admin → System settings | 2 | Claude background jobs (reflections, playbook runs, investigations) at once; was a constant |
| `planLaneSize` | Admin → System settings | 1 | Plan proposals for dispatched sessions at once, in their own lane |

All are whole numbers from 1 to 32 (anything else is rejected in the form and clamped when read). The project value is held to the global cap **when the dispatcher decides** (`effectiveSessionLimit`), so lowering the global cap applies at the next pass. Changing a project's value needs an administrator or a power user of the project (the same people who may change its policy). The panel says in plain words that more agents finish the queue sooner but use the subscription's limits faster and can produce merge conflicts.

**Plan lane.** `lib/claude/background-jobs.ts` has two lanes with their own caps and a priority within a lane. The dispatcher plans each batch through `runInPlanLane`, so a plan never waits behind long playbook runs.

## One worktree per session

- The shared checkout `code/<projectId>/repo` stays as the object store and is used for read-only one-shots (investigations, playbook collectors). Plans read their own checkout of the session's base (below). Sessions never work in it.
- `lib/git-worktrees.ts` creates `code/<projectId>/worktrees/<sessionId>` with `git worktree add -b <branch> <path> <base>` as the project's Unix user, through `lib/git-runtime.ts` (`runGit`: hooks, fsmonitor, askpass off; the token only for network commands). Branch: `rf/session-<id>`, or the branch the brief names ("create your branch `rf/x` from the local branch `rf/y`" sets branch and base). The base is fetched first when the session's user has a GitHub connection; otherwise the local refs are used. A local-only base branch works.
- **What new work starts from** (`lib/git-base.ts`; manual and dispatched sessions, and plans): a base branch named in the brief; else the local `rf/integration` when it is ahead of the default branch (the default branch is its ancestor and their contents differ); else the default branch, also when `rf/integration` is missing, equal or has diverged. A diverged integration branch is therefore not built on until the two are reconciled. `rf/integration` is always read from the local ref, never a copy on origin. The session records `baseBranch` and `baseCommit`; finished-work detection and the owner review count its own work from `baseCommit` (older sessions: from the default branch). This changes only where work starts: merging into the default branch is unchanged.
- **Plans** read a detached checkout of that base, `code/<projectId>/plan-checkouts/<commit>` (`lib/plan-checkout.ts`), shared by plans on the same commit and removed once unused and outdated. Submodules are not checked out there. If it cannot be prepared the plan fails with the reason; it never falls back to the shared checkout. The session picks its base again when it starts, so it can be newer than what its plan read.
- **Idempotent.** An existing worktree is reused; it is fast-forwarded only when it is clean and strictly behind its base. If the branch exists but the worktree is gone (removed after a push, or work rescued) it is recreated from the branch. A rescue branch that extends the session branch (see below) is applied first.
- **Dependencies.** `npm ci --prefer-offline` runs in each new worktree as the project user; the npm cache in the project user's home is shared by all worktrees. A failed install is logged, not fatal (the agent can run `npm ci` itself).
- **The session runs there.** `prepareSessionWorkspace` (`lib/session-workspace.ts`) records `worktreePath`, `baseBranch` and `branchName` on the session; the stream route and the background runtime start Claude with that working directory, finished-work checks (git, typecheck, tests, lint) run there, and Mark Completed's push runs from there. The session prompt says it is in its own worktree on that branch. If the worktree cannot be made, the session does **not** start in the shared checkout.
- **Legacy sessions.** A session that already has a Claude conversation but no worktree (started before this feature) keeps using the shared checkout; nothing moves its work.
- **The plan-time refresh never touches a worktree.** It updates the shared checkout only, and is skipped while a legacy session works there.
- **Keys.** Everything is keyed by session id (`SAFE_SESSION_ID` is checked before any path is built). Record ids are never reused (`nextSequentialId`), and nothing here relies on that: an existing worktree on a different branch than the session's is refused rather than handed over.
- **Cleanup.** When a session is accepted (completed) and its branch was pushed or had nothing to push, or when it fails, `cleanupSessionWorktree` removes the worktree and keeps the branch. If the push could not run (no GitHub connection, a failure), the worktree stays so it can be retried; a later push of a session whose worktree is gone pushes the branch **by name** from the shared checkout (never `HEAD`, never the default branch). A worktree whose agent is still running waits for the next autopilot scan.
- **Rescue.** Uncommitted and untracked changes are committed to `rf/rescued-session-<id>-<stamp>` before a worktree is removed; if that fails the worktree stays. Recreating the session's worktree picks the rescue commit up.
- **Boot.** `reconcileAllWorktrees` removes worktrees of sessions that no longer exist (rescuing first) and prunes git's registry. Worktrees of existing sessions are never touched.
- **Recovery.** An interrupted session is resumed in its own worktree, recreated from its branch (or rescue branch) when missing. Each conversation's Claude process runs in the agent host (`docs/AGENT_HOST.md`) in that session's worktree, one process per session; several sessions run side by side in the host, and a host update pauses and resumes all of them in their own worktrees.

## Dispatch

The dispatcher (`lib/autonomy/dispatcher.ts`) starts up to `min(project limit, global capacity)` sessions per project in one pass. In-flight sessions (running, or planned and able to start) count against the limit, so a pass does not plan past it. A plan waiting for a person's decision does not count, so it never holds back work that needs nobody; nor does a plan waiting for an unmerged session that changes the same code. New batches avoid such a plan's areas (`sessionsHoldingAreas`), except that up to two batches per waiting plan may use them while the plan waits for a running session (`BACKFILLS_PER_WAITING_PLAN`): it is not changing anything yet, and on 2026-12-22 one plan waiting behind a long session held back eleven batches. The plan then waits for those batches too, and its areas hold again, so it is never passed more than twice. A batch never uses a running session's areas. Once two plans per slot wait for a person, or two per slot wait for an area, no new batch is planned (`planningSlots`, `lib/parallel/capacity.ts`). Starting is guarded by a reservation, so two simultaneous starts cannot take the last slot.

**Area separation** (`lib/dispatch/areas.ts`). Each batch gets predicted areas: paths named in the task text, proposed change and source reflection (the file for `lib/`, `tests/` and `docs/`, e.g. `lib/autonomy/dispatcher` for `lib/autonomy/dispatcher.ts`; a directory such as `lib/claude/` covers every file in it; `app/(workspace)/projects` for pages, `app/api/projects` for API routes), else a keyword-to-directory map; nothing recognised means `unknown`. Two batches never run together when their areas overlap (equal or one inside the other); `unknown` overlaps everything, so such a batch runs alone. A batch that is planned holds a slot before its session exists. The waiting batches and the reason (a slot limit, or "changes lib/x, like … which is in progress") are recorded and shown on the project page. A session approved while a conflicting one runs waits with a `waitReason` and is started by the scan when the other finishes. Two sessions that change different files of one directory run side by side (2026-12-22: one session planned across 18 directories held back every other batch); the integration step runs the type check, tests and lint after each merge and hands back what breaks. The two largest shared files, `lib/mock-db.ts` and `lib/types.ts`, are mostly extended in different places, so two sessions may change each at once and a third waits (`SHAREABLE_AREAS`, `firstConflict`; 2026-12-22: one plan naming `lib/mock-db.ts` held back six batches). A directory around them (`lib`) still collides; when the two sessions' edits meet, integration hands the conflict back to the later one, and it catches two equal data-schema bumps that git would merge without a conflict. Every other hot file (`package.json`, `lib/autonomy/dispatcher`) is an area like any other, so tasks that name it are serialised. Shared documents (`AGENTS.md`, `CLAUDE.md`, `IMPLEMENTATION_PLAN.md`, `SPEC.md`) and everything under `docs/` never keep two batches apart: concurrent edits are resolved at integration (the second session is handed back; `IMPLEMENTATION_PLAN.md` is the exception, see "Union merge of the plan file" below), and a document's owner reviews the result. A plan that lists the whole `tests/` folder collides only through the test files it names.

The limit governs what the autopilot starts. A person who opens an approved session and starts it from the browser is not blocked (that session counts as running for everything else).

## Integration

`lib/integration.ts`, for projects whose limit is above 1 (with a limit of one there is nothing to combine).

1. A session that is accepted (completed) is queued (`integrationState`), in acceptance order.
2. One worker per project (a background job, keyed `integration:<projectId>`) uses a dedicated worktree `code/<projectId>/integration` (outside `worktrees/`, which is reconciled against sessions). `rf/integration` is created from `origin/<default>`, and recreated from it when it holds nothing the default branch lacks (empty, or already merged).
3. Branches are merged with `git merge --no-ff`, one at a time. After each clean merge `npm run typecheck`, `npm test` and `npm run lint` run (a missing script is skipped). A clean merge that passes is recorded on the session (`merged`, with the commit) and on the project's integration state.
   Before each merge, a project that declares `CURRENT_DATA_SCHEMA_VERSION` in `lib/mock-db.ts` is checked for a schema version collision: the branch and `rf/integration` both changed the number since their merge base, or the branch merged `rf/integration` and kept its own bump without going above it. Such a branch is not merged; it is handed back as a conflict, to renumber.
4. A **conflict** (`git merge --abort`) or **failing checks** (reset to the previous head) leaves `rf/integration` exactly as it was, and the session is resumed in its own worktree with a message: update onto the latest `rf/integration` with `git merge rf/integration`, resolve, run the checks, commit. Nobody is asked. When it finishes it is accepted again and re-queued (the retry count is kept).
5. After `MAX_INTEGRATION_RETRIES` (3) hand-backs, or when the session cannot be resumed, the state becomes `escalated` and an attention item is raised. The session page shows the state, and any project member can **Retry integration** there on a completed, escalated session: it is queued again with a fresh count of 3. From then on each hand-back of that session first checks the project's daily and monthly spend limit; over it, no agent is started and the session is escalated again.
6. When the queue is empty and something was merged, `rf/integration` is pushed (branch-only, no force) for review when the project's acting user has a GitHub connection, and an attention item "rf/integration is ready to merge into main" is raised with an audit entry.

**What stays manual.** The app never merges into the default branch. With `merge_to_default_branch` = `ask` (p-recursive-factory) it only surfaces "ready"; with `auto` it still only surfaces it and says the operator merges. After a person merges `rf/integration` the next run notices its work is in the default branch and starts the branch again. A squash merge leaves the old commits unmerged; delete or reset `rf/integration` then.

**Merging early.** The execution prompt asks a session with its own worktree to run `git merge rf/integration` (a merge, not a rebase) before it reports done, so a conflict surfaces in the session that caused it. It is a written rule; integration still hands a conflicting branch back. The `integration merge conflict` log entry names the source session, both branches and the files. `scripts/run-data-upgrades.mjs` and `lib/mock-db.ts` are one dispatch area, so schema work does not run side by side.

### Union merge of the plan file

In this repository only (other projects are not changed), the root `.gitattributes` merges `IMPLEMENTATION_PLAN.md` and `docs/security/change-log.md` with git's built-in `union` driver, so sessions that each append a section, or add a change-log line at the top, no longer conflict there. The change log was added on 2026-12-22 by the operator as the deciding person: nearly every security session adds a line there, so work waiting for review kept being handed back (s-1288 three times); each line is still reviewed by the Security owner with its own session.

**A union-merged `IMPLEMENTATION_PLAN.md` must be checked by a person or the owner before it is used as a task list.** This is a written rule only. The app does not enforce it, and new sessions can start from `rf/integration` before anyone has looked.

Limits:

- Edits to the same or neighbouring lines keep both versions, so a checkbox can end up both ticked and unticked.
- Blank lines between sections can blur.
- Two sessions can pick the same section number without git flagging it.
- The first integration after this change can still conflict, and checkouts and branches without the file get no protection.
- A merge made in GitHub's web interface may not honour the setting (not verified).

`merge=union` is the only merge driver allowed here; any other driver needs a separate Security decision (`tests/gitattributes-merge.test.ts`). Finished work that adds or changes any `.gitattributes` asks a person. Git config or `.git/info/attributes` can replace the driver: the app's integration merge refuses to run when it finds that, but can be raced, and your own merges are not checked (`docs/security/threat-model.md`, known gap 21).

## When a pass runs

See `docs/AUTONOMY.md`, "When the dispatcher looks": events, the adaptive fallback check, and rejected plans releasing their session (and with it the areas it held).

## Data

Schema v8 (`lib/mock-db.ts` and `scripts/run-data-upgrades.mjs`, kept equal by a test): `Project.maxParallelSessions` (backfilled: 2, factory 3), system settings `globalMaxParallelSessions`, `backgroundJobCap`, `planLaneSize`; optional session fields `worktreePath`, `baseBranch`, `branchName`, `areas`, `waitReason`, `integrationState`. The branch summary and the waiting batches live in metadata (`integration_state:<project>`, `dispatch_waiting:<project>`).

## Security

Agents still never get GitHub credentials, app secrets, the database or logs. Pushes are branch-only (never the default branch, never forced, explicit URL, no hooks) and write only `rf/integration`, `rf/session-<id>` or the session's recorded branch. Changes under `.github` and to CODEOWNERS are held back for a person to apply, and the session's worktree is kept until the default branch has them (`architecture/flows.md`, GitHub traffic). Every git command of a worktree goes through the hardened runner; `extensions.worktreeConfig` in a checkout's config now blocks authenticated commands (per-worktree config is not covered by the config check).

## What holds a slot

Only a session whose agent is working (or starting) holds one of the project's slots. A session whose agent finished its turn and waits for checks, owner review or a person's decision does not, so waiting work never keeps the factory idle; its areas still count until its change is merged, and if it is sent back to work it may briefly run above the limit. A dispatched session whose planning was interrupted by a restart (no plan decision after 10 minutes, not waiting to start) is closed at the next dispatch pass and its tasks go back in the queue without a hold (`releaseInterruptedPlans`).
