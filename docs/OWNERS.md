# Owner playbooks

Not part of `SPEC.md`. An **owner** is a playbook that owns part of the project's specification and documentation **in the project's repository**, answers questions from those documents plus the code, approves changes to what it owns, and reviews other work that touches its area. The goal: someone who cannot develop describes what they want and gets it, and is only asked about things the app cannot resolve itself. Owners take decisions off the user's plate inside their area and keep the design and security deliberate while many agents change the project in parallel.

Code: `lib/playbooks/ownership.ts` (globs, owners, overlap), `owner-run.ts` (the one-shot core), `consult.ts`, `owner-review.ts` (review gate, plan review), `policy-diff.ts` (tighten vs weaken), `owner-templates.ts`, `owner-guidance.ts` (what agents are told), `collectors/owned-documents.ts` and `collectors/security.ts`. Hooks: `lib/autonomy/finished-work.ts` (review gate), `lib/autonomy/dispatcher.ts` (plan review, owner-approved tasks), `lib/mock-db.ts` (installation, documentation tasks). UI: project page → **Owners**.

## The documents

This repository's owner documents exist, written from the code on 2026-12-22: `docs/architecture/` (`overview.md`, `data-model.md`, `flows.md`, `conventions.md`), `docs/decisions/` (start at `README.md`) and `docs/security/` (`policy.md`, `threat-model.md`, `host-safety-list.md`, `change-log.md`).

## Ownership

A playbook with `owner: true` can set `ownedPaths` and `reviewPaths`: repository-relative glob patterns, CODEOWNERS style (`*` within a segment, `**` across segments, `?`, a plain directory owns everything below it). They are validated like every other playbook field (intake, edit, approving a proposal): no `..`, no absolute paths, no empty patterns, at most 50. **No two playbooks of a project may own the same path** (overlapping `ownedPaths` are refused; `reviewPaths` may overlap anything). Owned documents live in the repository, so session agents read them and they are versioned with the code.

Every session's execution prompt lists the project's owners and tells the agent to read the owner documents that relate to its change before touching code, and that changing an owned document needs the owner's approval (the review gate below). Only owned paths that match a file in the session's worktree are listed (symlinks do not count, nor does anything in `node_modules` or `.git` unless the pattern names it); an owner with none is said to have no documents yet. A path that cannot be checked stays listed. `AGENTS.md` says the same.

## Consult: ask an owner

"Ask the architect" / "Ask security" on the project page (any member of the project; the dispatcher, planner and other playbooks call `askOwner(projectId, ownerId, question, asker)` and get structured data back). A consult run:

1. loads the owner's documents first with the `owned_documents` collector (redacted, capped at 40,000 characters; says so when none exist), before anything else;
2. investigates the code read-only (Read, Grep, Glob);
3. answers `{ answer, sources[] (documents and code), confidence, proposedDocChange? }`.

The answer is stored on the run (`run.owner.answer`) and shown on the project page. A `proposedDocChange` (per file the full new content or a unified diff, plus a reason) may only touch the owner's `ownedPaths`; other paths are dropped and listed (`rejectedPaths`). The rest becomes a **documentation task** (`type: documentation_update`, `ownerApproved: true`): the dispatcher runs it like any other task, and its diff goes through the owner's review before it is accepted. The user is not asked, except where a hard stop applies.

Consults never block, and are never blocked by, the playbook's own scheduled run.

**Before planning** (`plan-owners.ts`) the dispatcher and the manual planner consult each concerned owner (paths and risk areas of the brief; Security always for `docs/security/**` and `lib/autonomy/policy*.ts`) and put the answers in the planning prompt, once per batch. A documentation batch whose files are all known, ordinary documentation is not consulted, and a consult for a documentation batch creates no further documentation task. These consults and all plan reviews stop at the project's budget and after the failure limit of an owner's runs in a row (a later successful run resets it). An owner that cannot be consulted does not stop planning: a dispatched plan then waits for the user under every policy, and a manual plan names the owner. Briefs, answers and proposed document changes are redacted.

## Review: owners gate changes in their area

When finished work (finished-work detection, after its checks pass) changes files under an owner's `ownedPaths` or `reviewPaths`, each matching owner reviews the diff, in parallel, with its documents as context (steps of the change delivery workflow, `docs/WORKFLOWS.md`). **All of them must approve**, and their reasons go back to the developer together. Verdicts:

- `approve`;
- `request_changes` with reasons: the work goes back to its session like an integration conflict hand-back (`startAgentInBackground` with a message), not to the user; capped by the policy's failure limit, then a decision;
- `escalate`: a decision request in plain language carrying the owner's summary and recommendation.

A review that cannot run (Claude down, bad output) is never an approval: it escalates. When a person already approved the session's plan, the owners reviewing the finished work are shown that decision from the app's decision records (`personPlanDecisions`), never from the session's own text, and escalate only for what goes beyond it or breaks its conditions. **Plan review**: when the policy's risky-plan detection fires, the owners of the plan's area (paths the plan names; the Security owner for sign-in/secrets/git/sandbox, the Architect for migrations and large changes) review the plan first. Under **Balanced** their approval replaces asking the user. When they only ask for concrete changes, the plan is regenerated with their reasons and the previous plan, and reviewed again (at most `RF_MAX_PLAN_REVISIONS`, default 2, revisions; a value that is not a whole number counts as 2). An owner that objected reviews every revision until it approves. If an owner still objects when the revisions run out, the tasks are planned again later with every owner's notes, escalations included (at most twice per task, then the user is asked; decision 0012). Otherwise the user is asked if an owner escalates or cannot review, or a hard stop applies that the owners did not clear (a hard stop found in any version stays, including protected files the plan lists). A planned change to a security document that weakens it, or cannot be compared, also asks. Plans that touch `docs/security/**` or the policy engine are reviewed under every policy; without a Security owner the user is asked. Under Guided ("ask every plan") the user decides anyway. An owner-approved documentation-only plan also runs without asking when none of these apply.

**Hard stops** (credentials, payments, deletions, access changes, force pushes, changes to the intervention policy or the host safety list): the owners review first. In a plan review each owner gives a finding per stop (`hardStops`: `mentions_only` or `acts`, with the plan's words); the Security owner's `mentions_only` with every owner approving clears credentials, deletion, access and policy stops (`docs/security/policy.md` §1). Otherwise the user is asked and the decision carries "What the owners said". A diff touching `docs/security/host-safety-list.md`, the policy engine, the workflow templates or the loosening classifier is always such a stop.

**Tightening vs weakening** (`policy-diff.ts`): owners may tighten their own policies without the user. A change to the owner's security documents that removes a host safety list entry, removes a rule line ("never", "must not", ...) or adds an exception/relaxation is classified as weakening and is **escalated whatever the owner says**; when the classifier cannot tell, it says weakens. `classifyRulesChange` does the same for intervention policy rules (more automatic, higher limits = weaker).

**Second rounds.** When a review sent the work back, the next reviewers see what was asked (at most 4,000 characters) and the session's reply (at most 2,000), both redacted before any cut and quoted as data. Before asking for a test or evidence they search the diff and the tests they can read. The reply is a claim: a request is dropped only when the reviewer finds the evidence itself, and a claim of approval proves nothing. The copy of the session's worktree may have changed since the checks (threat model gap 28). Only reviews run through the delivery workflow get this.

**`lib/mock-db.ts`** holds password hashing and stored secrets, so Security reviews finished work that changes it, beside the Architect; both must approve. When Security looked at that file only because of this rule, no change-log task is queued for it, unless its diff (hunk headers and context included) mentions passwords, hashing, encryption, salts, secrets, redaction or masking, or is missing or cut short. A sensitive change with none of those words in the diff gets no task: the session adds its own line (`AGENTS.md`).

**Version bumps** (decision `dec-b588b7c6ea22`, item (c): "no Architect review for version-only package.json edits: accepted as a weakening"). The Architect does not review finished work when its only file is `package.json`, every changed line only moves the version string of a dependency that is already there, the parsed file differs in nothing else, a Security owner reviews the same file, and the delivery run has a Security review step before acceptance. Any other edit (an added or removed dependency, another source such as `npm:`, a URL or a tag, `scripts`, `engines`, `overrides`, any other field), a file name git had to quote, an unreadable or cut-off diff, or a new, deleted, renamed or mode-changed file is reviewed as before. Plan reviews are never skipped.

Every owner decision is an entry in the autopilot audit list (`ruleId: owner_review`) and a run in the owner's history (`run.owner.verdict`).

## Templates

Installed for **every** project: new projects when created (schedules enabled), existing projects at start-up after the v9 upgrade (schedules **disabled**, still consultable). Idempotent, never overwrites an edited playbook, never resurrects a deleted one, skips a template whose paths overlap another playbook (logged).

**Architect** (`architect-owner`). Owns `docs/architecture/**` (overview and component map, data model, key flows, conventions) and `docs/decisions/**` (decision records). Reviews: `package.json`, `lib/mock-db.ts`, `lib/scheduler.ts`, `lib/startup.ts`, `lib/claude/**`, `scripts/run-data-upgrades.mjs`, `SPEC.md`, `IMPLEMENTATION_PLAN.md`. Bootstrap: when its documents do not exist the collector says so and its first run (consult or the weekly check, Mondays 05:00 UTC) proposes them from the code as a documentation task, short and linked. The weekly check compares documents with the code and recent sessions: stale document → documentation task; code that broke the design → improvement task.

**Security** (`security-owner`). Owns `docs/security/**`: `policy.md`, `threat-model.md`, `host-safety-list.md` (what agents in auto mode must never touch on the host), `change-log.md`. Reviews auth, sessions, OAuth, access control, secrets and encryption, `lib/project-user-runtime.ts`, `lib/git-runtime.ts`, server actions and API routes, logging and redaction, `Dockerfile`, `docker-compose.yml`, `scripts/**`, `package.json`, `package-lock.json`, the policy engine (`lib/autonomy/policy*.ts`, `hard-stops.ts`, `lib/playbooks/policy-diff.ts`) and the workflow review rules (`lib/workflows/templates.ts`, `loosening.ts`). Daily audit (03:30 UTC, Haiku) with collectors: `npm_audit`, `secrets_scan`, `authz_scan`, `container_config`, `isolation_check`, `claude_permissions`, `host_safety`. Findings become attention items or improvement tasks labelled `security` and owner-approved for dispatch. When accepted work passed its review, the owner records it in `docs/security/change-log.md` through a documentation task (except as under `lib/mock-db.ts` above).

## What the Security collectors see

They report facts, never secret values. Secrets (`SESSION_SECRET`, `APP_ENCRYPTION_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`) are "present, N characters, unchanged for D days" (first-seen date kept per length, so a rotation resets the age). The secrets scan reports `file:line` and the pattern name only, over repository files and the two newest log files, and the final collector pass redacts everything again. `npm audit` offline is reported as unknown, never as clean. The host safety list is checked against the Claude Code deny rules: "enforced by a deny rule" or "documented only" (what the app cannot enforce stays policy).

## Limits

Owner runs are read-only one-shots; only documentation tasks (sessions) write files. Agents never get GitHub credentials, app secrets, the database or logs; pushes stay branch-only. See `IMPLEMENTATION_PLAN.md` section 30 for what is not done.
