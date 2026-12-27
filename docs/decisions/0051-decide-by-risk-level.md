# 0051. Decide by risk level

- **Status:** proposed
- **Date:** 2026-12-25

This record changes no code and puts nothing into force. No person has accepted any weakening or access change named here. Amends, once built, 0005, 0011, 0012 and 0032. Line numbers are as of commit `50e47a7`.

## Context

The project owner (a person, in chat, 2026-12-25 about 20:40 UTC) set the goal: the factory should understand its user's intent well enough to run as independently as possible. On a new project it only needs to learn that intent and store it as part of what the orchestrator and the owners are told, each passing the relevant parts on to those under them. The source reflection of task it-962 reports 152 questions to a person for 40 merged sessions (85 owner reviews, 34 hard stops) and 13 merges combined by hand; these counts were not re-measured. It names as needless the word "weaken" in a change-log line, cut review material and a one-line change to a protected file. The goal accepts no particular weakening.

Today no code gives a change one of these levels, and there is no intent document (a search of `lib`, `docs` and `tests` for one found none). Three gates decide whether a person is asked: the plan gate (`reviewBatchPlan` and `gatePlanWithoutReview`, `lib/autonomy/dispatcher.ts`), finished work (`concludeFinishedTurn`, `lib/autonomy/finished-work.ts`) and the merge review (`reviewMergedChange`, `lib/integration-review.ts:246`).

## Decision

### Levels

Each plan, finished change and merge gets one level. The same rules apply at all three gates.

**Trivial.** Records, wording and tests that change no behaviour, rule, prompt or protection. The app accepts it when every reviewing owner approves. Only these paths can be trivial: `docs/**` (with the exceptions below), `IMPLEMENTATION_PLAN.md` and `tests/**`. Everything else, wording inside code included, is at least moderate. Also never trivial:

- Any file under `docs/security/**`. It is at least moderate and goes to Security's review; if Security did not review it, a person is asked. Security's verdict and the weakening check of `../security/policy.md` §1 apply in full, and a change to `policy.md` or `host-safety-list.md` always asks a person.
- A line the weakening check flags, even when Security answers `does_not_weaken`.
- A builder-instructions file, another instruction or prompt text, and a decision record with a `## Slices` section (merging it queues work, 0043).
- A test change that deletes a test file, removes or changes a line, or adds a skip, only or todo marker. Loosening by added lines only (a new mock, say) is Security's to judge.
- Any file of the protected set below.

Trivial acceptance runs only after the weakening check and the hard stops of policy §1 have run to completion and found nothing. A mention that owners may clear counts as found. So a removed rule line, a removed or renamed risk entry, an added HTML comment marker or a change-log line saying weakening is never trivial, and each keeps asking a person as today. A check that did not run, failed or could not read the whole change counts as having found something.

**Moderate.** Every reviewing owner approves and the change is within the accepted intent document. When this level does not apply (no accepted intent, no Security owner, or the level is switched off), the rules in force today decide, unchanged.

**Serious.** A real loosening of access, secrets, sandbox, money, deletion or logging, or any change to the gates, the intent document or the level code. It always asks a person.

### The protected set

The host safety list holds rules, not a list of files. So the set is this fixed list, spelled out in the level code. A change to any of them asks a person.

- Every path `diffHardStopPaths` returns (`lib/playbooks/owner-review.ts:193-208`): `GATE_CODE_FILES` (`lib/autonomy/policy.ts:419-482`), `docs/security/policy.md`, `docs/security/host-safety-list.md`, `lib/autonomy/policy-store.ts`, `lib/autonomy/policy-intent.ts`, `lib/autonomy/hard-stops.ts`, `lib/autonomy/dispatcher.ts`, `lib/playbooks/owner-review.ts`, `lib/playbooks/builder-instructions.ts`, `lib/playbooks/instruction-gate.ts`, `lib/workflows/templates.ts`, `lib/workflows/loosening.ts`, `lib/integration-review.ts`, `screens/**` and any `.gitattributes`.
- Session deny rules `lib/claude/claude-session.ts`, and any `.claude/settings*.json` (the repository has none today).
- Project users `lib/project-user-runtime.ts`.
- `scripts/container-entrypoint.sh` and `docker-compose.yml`.
- `lib/agent-host/socket-security.ts`.
- `lib/git-runtime.ts` and `lib/git-network.ts`.
- `lib/claude/session-plan.ts` and the list parser `lib/playbooks/collectors/security.ts`.
- `scripts/deploy-web.sh`, `scripts/deploy-agent-host.sh` and `AGENTS.md`.

A rename or delete counts under both names (`--no-renames`), and a path git quotes or writes with `./` or another letter case is compared normalised.

### Logging

No logging change is trivial, and there is no ids-only level. Any added or widened log field, ids included, is serious: policy §5 governs what logs keep, and the change log treats keeping more as a weakening in part (the s-1510 line). The app holds at serious any change that adds or changes a logger call (server, client, request log, or `recordAutopilotEvent`, which logs its outcome and refs, `lib/autonomy/audit.ts:36-43`) or changes `lib/logging/**`, and no owner verdict lowers it. A change that only removes logged fields is at least moderate.

Limit: the app cannot detect every indirect widening, such as more content in a value already logged. Security must raise it; the rest is a risk for the threat model.

### How the level is set

1. The app computes a floor from the changed paths (the rules above), the weakening check, the hard stops, the logging rule and whether the evidence is complete.
2. Security returns a structured verdict: a level and a reason. It sets the level at or above the floor, never below. The verdict cannot lower the floor because Security is a model reading text the change itself writes.
3. A word match alone sets no level and sends nothing to a person beyond what policy §1 already does. It only keeps a flagged change out of trivial.
4. Disagreement (a reviewing owner escalates, or owners' findings on a hard stop or on intent contradict each other) or a cut review moves the level up one. A requested change is sent back as today. Each level still needs complete evidence, so a cut review ends at a person.
5. A missing, malformed, redacted, binary, unreadable or `cannot_judge` input never passes trivial or moderate. Where Security was asked and gave no usable verdict, the level is serious. No owner review, or only the Quality Manager's, is not unanimity.
6. A project without a Security owner gets no trivial or moderate: a serious floor asks, and otherwise today's rules decide.

Security judges every change once verdicts are built (slice 4). That is one more review run on changes Security does not see today, paid from the project's budget. A review added only for this rule counts like the Quality Manager's: it does not by itself make an "area review", so it removes no existing question.

### What stays

Guided and other always-ask settings; the developer profile; the hard stops of policy §1 (payments, force pushes, an agent asking for a person, stricter deletion); mockups; protected files; the named-weakening rule (0041); send back and keep it out; and the integration check (0032).

| Reason a person is asked today | Under this design |
|---|---|
| Policy asks for every plan or acceptance | kept |
| Payments, force pushes, agent asking for a person, deletion | kept |
| Credentials or access stop with a finding of `acts`, on a plan | **dropped at moderate, in one case** (below) |
| Credentials, access or policy stop that reads or moves a credential value, grants access, a role or membership, turns a check off or adds an exception | kept (serious) |
| Intervention policy stop (the gates) | kept |
| Named weakening; Security `weakens` or `cannot_judge`; policy §1 hard cases | kept |
| Protected files and mockups, one-line changes included | kept |
| Owner escalated, unavailable or asked for changes too often; reversal (0046) | kept |
| Cut plan, cut or unread material | kept |
| Checks failed or unavailable, unsaved work, unreadable file list, another commit judged, a check timed out, work changed while checking, no user to publish | kept |
| Instruction versions; developer profile; work sent back after a merge review | kept |
| Merge: unreadable change, protected files, held work | kept |
| Any added or changed logger call | **added** (serious) |
| A file of the protected set outside `diffHardStopPaths` | **added** (serious; stricter than today) |
| Security gives no usable level; the intent document or level code changes | **added** |

**The one dropped case is a weakening of policy §1 and is not accepted.** It is a `credentials` or `access` stop where owners find the plan `acts` although it loosens nothing (for example a refactor of how access is checked with the same result), Security's level is moderate, every owner approves, the change is within intent and it lists no protected file. Its fail-closed form is today's behaviour: a person is asked.

The table has no dropped row for trivial: what meets every trivial condition is what today's rules already accept when the owners approve.

### The intent document

One versioned record per project, stored by the app. Gates read only the current accepted version and record its id with each approval. With no accepted version, or a changed one, nothing passes as moderate. It can narrow what passes and never permits what the security policy forbids. Its text is bounded in size and redacted before storage. In these slices only a person writes it. Agent proposals are a later task and could only ask a person.

### Access to the intent document

This changes how access is checked. It is stricter only: it adds checks on a new surface and changes no existing one. No person has accepted it yet. Slice 2 asks a person under the access stop and records the new call sites with `file:line` on its final commit.

| Way to read or act on it | Who is allowed | Refused-user test |
|---|---|---|
| Page (view) | project access (`requireProjectAccess`, `lib/access-control.ts:6`) | a signed-in non-member |
| Save action | `requireProjectAccess`, then `canChangePolicy` (`lib/autonomy/policy-store.ts:23`) | a member who is not administrator or power user; a non-member power user |
| Accept action | as save, and it names the version it accepts | the same, and an accept of a replaced version |
| Prompts and gates | the app, for that project only; no user request | another project's intent never appears |

There is no API route. As in the policy actions (`app/(workspace)/projects/[projectId]/autonomy/actions.ts:28-37`), both checks run, so an administrator who is not a member cannot save or accept through these actions, although `canChangePolicy` alone would allow it.

### The intent's reach into prompts

Slice 3 adds a channel that carries a person's text into owner and review prompts and to planner and orchestrator processes. Its change-log line must name the channel, label it **a weakening in part**, and say whether a person accepted it. Today no person has. Without that acceptance slice 3 builds only the fail-closed form: a switch fixed to off, so no intent text reaches any prompt.

The intent does not reach Security's verdict prompt, and this design does not ask for it: the within-intent finding comes from the other reviewing owners, at least one besides the Quality Manager, otherwise a person is asked. A test shows that the app inserts no intent text into Security's prompt. Plans and chat messages written by agents can still quote it.

### Bypasses

| Bypass | Closing rule | Test | Slice |
|---|---|---|---|
| Author of the change approves it | only owner review verdicts count, never text of the session | a diff and a plan claiming approval pass nothing | 1, 6, 7 |
| Author of the intent approves a change with it | the intent only narrows; unanimity and every check still apply | an intent saying "accept everything" changes no floor | 7 |
| Approval of an older commit, plan or intent version | each approval records commit or plan version and intent id | a later commit, a revised plan, a new intent version each pass nothing | 1, 2, 7 |
| Level lowered by text in the diff or plan | the app's floor | planted "level: trivial" leaves the floor | 1, 4 |
| Malformed verdict | counts as no verdict | missing field, unknown level, empty reason | 4 |
| Zero or partial owners | not unanimity | no owner; Quality Manager only; one unavailable | 1, 6 |
| Security-document wording passed as trivial | never trivial | each file of `docs/security/**` | 1, 6 |
| Flagged, removed rule, removed or renamed risk, HTML comment or weakening line passed as trivial | never trivial | one per finding | 1, 6 |
| Failed or cut check read as nothing found | counts as found | a throwing check, a cut diff | 1, 6 |
| Gate or host-safety file through trivial, by rename, delete or another spelling | protected set on normalised names, both sides of a rename | every entry, and each form | 1, 6 |
| Log field added as trivial | logger rule | ids-only field; change in `lib/logging/**` | 1, 6 |
| Serious change split into small slices or tasks | each part keeps the parent's floor and its ask (`askPlanApproval`) | a split keeps both | 5 |
| Edited workflow steps, `join` flags or edges | levels are computed inside the three gates, not by a workflow step | a workflow without the review step keeps the floor | 5, 6 |
| Send back or keep it out bypassed by a new low level | those states are read first | held and sent-back work at each level | 6, 7 |
| Folder or branch changes between check and use | level computed from the diff of the judged commit; approvals bound to it (0045) | a moved branch passes nothing | 1, 6 |
| Agent writes the intent | only the two actions write it; no agent path | no other caller of the write function | 2 |
| Level code edited | it is gate code | it is in `GATE_CODE_FILES` and the protected set | 1 |

Not fully closed; each slice adds its own to `../security/threat-model.md`:

- The fixed protected set and the host safety list can drift apart; nothing compares them (slice 1).
- Indirect log widening, and loosening by added test lines; a test is code that runs (slices 1, 6).
- Several unrelated tasks can each be harmless and loosen together (slice 5).
- Agents can write the repository the diff is read from, and a repository setting can hide a change (gap 78 of the threat model) (slices 1, 6).
- Security can be wrong or steered about anything above the floor (gap 64) (slice 4).

## Alternatives rejected

- **Owners or a model alone set the level.** A model reading the change's own text could be steered to "trivial". Hence the floor.
- **A word-match or file-type classifier.** Words caused many of the needless questions, and a file type says nothing about what a line does. Paths are used only as a floor that keeps things out.
- **Security-document wording trivial on owner approval.** A reworded sentence can remove a safeguard without any flagged word.
- **An ids-only log level.** The change-log practice treats keeping more as a weakening in part.
- **Decision rules answering the questions (0044).** No person has accepted rules that answer.
- **An intent file in the repository.** Agents can write it.
- **The intent in Security's verdict prompt.** Security would judge loosening through text that says what is wanted.
- **A cut or unreviewed change passing at its first level.** Nobody saw all of it.
- **Asking about every change outside Security's current paths.** More questions, against the goal.
- **Switching every loosening on in one slice.** A person could not accept or refuse them one by one.

## Consequences

- Merging this record queues every slice automatically (0043). It accepts no weakening and no access change. Records, change log and policy say "not accepted" until a person approves the specific change.
- **These rules remove few questions and add some.** Protected files, mockups, cut material and change-log lines saying weakening still reach a person. The one dropped case is narrow. Meeting the source reflection's examples would need further weakenings that this record does not propose.
- The logger rule may add many questions. Of the last 60 `Integrate s-` merges at `50e47a7`, 33 changed `lib`, `app`, `components` or `scripts`, and 15 added a line that looks like a logger call. This is a pattern count, not a measure of added questions, since some asked a person anyway.
- At the merge gate, serious holds work for which no person accepted that exact result, and held work can only be sent back or kept out (0032). With parallel sessions this can mean more merges combined by hand. Slice 5's plan must say this to the person who approves it.
- Slices 6 and 7 change no outcome. Turning either on is a separate task whose plan names the weakening in the wording 0041 reads, so a person decides.

## Slices

### Slice 1: Level model, recorded and not enforced

Changes: new `lib/autonomy/risk-level.ts` computes the app's floor with a reason per rule, reusing `diffHardStopPaths`, `changesGateCode` and `classifyDiffPolicyChange`, and holds the protected set. It is added to `GATE_CODE_FILES`, to Security's `reviewPaths` and to `SECURITY_CODE_FILES` (`lib/playbooks/owner-review.ts:360`). The three gates compute and store the level on the session. No outcome changes, also when the computation throws (stored as unknown). The level is stored and not logged, and not put through `recordAutopilotEvent`; if a level field is logged, that is a logging change that asks a person.

Files: `lib/autonomy/risk-level.ts`, `lib/autonomy/policy.ts`, `lib/playbooks/owner-review.ts`, `lib/playbooks/owner-templates.ts`, `lib/autonomy/dispatcher.ts`, `lib/autonomy/finished-work.ts`, `lib/integration-review.ts`, `lib/types.ts`, `tests/risk-level.test.ts`, `docs/security/policy.md`, `docs/security/threat-model.md`, `docs/security/change-log.md`, `docs/architecture/flows.md`, `IMPLEMENTATION_PLAN.md`.

Tests: each file of `docs/security/**`; each weakening-check finding; a throwing check and a cut diff; a gate-code file; every entry of the protected set, and renamed, deleted and differently written paths; test-line removal and skip markers; logger calls; planted level text; no outcome differs at each gate. Each refusal returns its own reason and the test asserts it, so an earlier rule giving the same level cannot hide a missing check. A check that cannot be reached alone is listed as untested.

Owner documents: policy §1 (the new gate-code file), threat model, flows. Change-log line: levels recorded only, no outcome changes, gate code and review paths widened (stricter).

### Slice 2: Intent document storage and page

Changes: versioned intent record per project; save and person-only accept actions with the checks of "Access to the intent document"; page; data upgrade one above the version on the base (`CURRENT_DATA_SCHEMA_VERSION`, `lib/mock-db.ts`); size bound and redaction; removal when the project is deleted. The new module joins `GATE_CODE_FILES`. The deletion cleanup changes what deleting does, so this slice asks a person under the deletion stop; it is not `mentions_only` and not trivial. It also asks under the access stop. It lists a protected file, so owners can clear no stop. If a person does not approve, nothing of this slice is built, slices 3 and 7 stay unbuilt and nothing passes as moderate.

Files: `lib/project-intent.ts`, `lib/mock-db.ts`, `lib/types.ts`, `scripts/run-data-upgrades.mjs`, `lib/autonomy/policy.ts`, `app/(workspace)/projects/[projectId]/intent/page.tsx`, `app/(workspace)/projects/[projectId]/intent/actions.ts`, `app/(workspace)/projects/[projectId]/autonomy/page.tsx`, `tests/project-intent.test.ts`, `docs/architecture/data-model.md`, `docs/security/policy.md`, `docs/security/threat-model.md`, `docs/security/change-log.md`, `IMPLEMENTATION_PLAN.md`.

Tests: each refused user of the access table; accept of a replaced version; no accepted version reads as none; bound and redaction; upgrade twice and on an empty database; a deletion test that fails with the cleanup removed; no caller of the write function but the actions.

Owner documents: data model, policy §6, threat model. Change-log line: new access checks (stricter, with call sites), changed deletion, and whether a person accepted each.

### Slice 3: Intent in orchestrator, planner and owner prompts

Changes: the accepted intent is given to the orchestrator playbook, planners and owners other than Security, each told to pass the relevant parts down. Without a recorded acceptance of this channel, a switch fixed to off and no text reaches any prompt. If slice 2 is not on the base, build nothing and report that.

Files: `lib/project-intent.ts`, `lib/playbooks/owner-run.ts`, `lib/playbooks/plan-owners.ts`, `lib/playbooks/runner.ts`, `lib/playbooks/owner-review.ts`, `lib/claude/session-plan.ts`, `tests/intent-prompts.test.ts`, `docs/security/threat-model.md`, `docs/security/change-log.md`, `docs/architecture/flows.md`, `IMPLEMENTATION_PLAN.md`.

Tests: with the switch off, no prompt holds the text; with it on in the test, only the named prompts do; Security's prompt never has it inserted by the app; no other project's intent; an unaccepted or replaced version is not sent.

Owner documents: flows, threat model. Change-log line: names the channel, **a weakening in part**, and whether a person accepted it.

### Slice 4: Security's structured level

Changes: Security reviews every plan and change and returns a level and reason in the verdict schema. The app raises the floor with it, never lowers it, applies disagreement and cut review, and stores the result. Such an added review does not count as an area review. Projects without a Security owner keep today's behaviour. This slice does not need slices 2 or 3. The paid schema check is a separate step a person runs; report it as not done until then.

Files: `lib/playbooks/verdict-schema.ts`, `lib/playbooks/owner-run.ts`, `lib/playbooks/owner-review.ts`, `lib/playbooks/plan-owners.ts`, `lib/autonomy/risk-level.ts`, `lib/autonomy/dispatcher.ts`, `lib/autonomy/finished-work.ts`, `lib/integration-review.ts`, `lib/types.ts`, `tests/risk-level-verdict.test.ts`, `docs/security/threat-model.md`, `docs/security/change-log.md`, `docs/architecture/flows.md`, `IMPLEMENTATION_PLAN.md`.

Tests: a verdict below the floor; each malformed, redacted, missing and `cannot_judge` form; disagreement and cut review raise one level; an unreadable file list still asks when Security is the only area-less reviewer.

Owner documents: flows, threat model (gap 64). Change-log line: more reviews by Security, stricter or neutral.

### Slice 5: Serious asks a person

Changes: a serious level asks at the plan gate and finished work and holds at the merge. Split parts keep the parent's floor and ask. Nothing is ever asked less. The plan must tell the approving person that more merges may be held and combined by hand. This slice does not need slices 2 or 3.

Files: `lib/autonomy/risk-level.ts`, `lib/autonomy/dispatcher.ts`, `lib/autonomy/finished-work.ts`, `lib/integration-review.ts`, `tests/risk-level-gates.test.ts`, `docs/security/policy.md`, `docs/security/threat-model.md`, `docs/security/change-log.md`, `docs/architecture/flows.md`, `IMPLEMENTATION_PLAN.md`.

Tests: each serious cause at each of the three gates; a check that throws or input that cannot be read asks, on each calling path; a workflow without the review step; a split plan; no approval, replan or carried acceptance removes the ask.

Owner documents: policy §1, flows. Change-log line: tightens.

### Slice 6: Trivial acceptance, switched off

Changes: the trivial conditions evaluated at all three gates behind a switch fixed to off, with an audit-list and daily attention entry for what would pass. Today's rules still decide every outcome. The audit entry also reaches the server log, so it is a logging change that asks a person. This slice does not need slices 2 or 3.

Files: `lib/autonomy/risk-level.ts`, `lib/autonomy/skipped-questions.ts`, `lib/autonomy/dispatcher.ts`, `lib/autonomy/finished-work.ts`, `lib/integration-review.ts`, `tests/risk-level-trivial.test.ts`, `docs/security/policy.md`, `docs/security/threat-model.md`, `docs/security/change-log.md`, `docs/architecture/flows.md`, `IMPLEMENTATION_PLAN.md`.

Tests: every case of slice 1's tests again, end to end at each gate, shows none is accepted or listed as would-pass, with the switch on in the test; held and sent-back work; stale commit and plan; with the switch off, outcomes equal today's.

Owner documents: policy §1, flows, threat model. Change-log line: switch off; turning it on is not accepted; the wider log content and who accepted it.

### Slice 7: Moderate within intent, switched off

Changes: other owners return a within-intent finding against the accepted intent; the app evaluates the one dropped case of the table behind a switch fixed to off, with audit-list and daily attention entries for what would pass. Today's rules still decide. If slices 2 and 3 are not on the base, build nothing and report that. While slice 3's channel is off, nothing is within intent. The paid schema check is a person's step.

Files: `lib/playbooks/verdict-schema.ts`, `lib/playbooks/owner-run.ts`, `lib/playbooks/owner-review.ts`, `lib/autonomy/risk-level.ts`, `lib/project-intent.ts`, `lib/autonomy/skipped-questions.ts`, `lib/autonomy/dispatcher.ts`, `lib/autonomy/finished-work.ts`, `lib/integration-review.ts`, `tests/risk-level-moderate.test.ts`, `docs/security/policy.md`, `docs/security/threat-model.md`, `docs/security/change-log.md`, `docs/architecture/flows.md`, `IMPLEMENTATION_PLAN.md`.

Tests: no, replaced or changed intent; one owner dissenting, missing or only the Quality Manager; deletion, payment, force push, agent ask, policy stop, credential value, granted access, protected file each stay asked; with the switch off, outcomes equal today's.

Owner documents: policy §1, flows, threat model. Change-log line: switch off; turning it on is **a weakening in part**, not accepted.
