# Security policy

Owner: Security. The expectations as the code enforces them today. Known weaknesses are in `threat-model.md`; host rules for agents are in `host-safety-list.md`.

## 1. A person is always asked (hard stops)

Whatever the intervention preset or override (`applyHardStops`, `lib/autonomy/policy.ts`):

- credentials, secrets or tokens;
- payments, plan or billing changes;
- deleting repositories, projects or data;
- changing user access or roles;
- force pushes or rewriting history;
- changing the intervention policy or the host safety list;
- anything an agent says needs a human decision.

**Owners may clear a stop on a plan** (approved by the person who owns this project on 2026-12-22; `clearStopsByOwners`, `lib/autonomy/policy.ts`): for credentials, deleting things, user access and the intervention policy only, when the Security owner finds that the plan only mentions each one, every owner who reviewed approves (Security and the Architect both take part), no owner finds that the plan does it, and the plan lists no protected file (below). The plan then runs; each cleared stop is in the audit list (`owner_cleared_stop`) and in a daily attention item for a person to check. Payments, force pushes and an agent asking for a human are never cleared. Finished work is not covered: a diff that touches a protected file still asks a person.

**Stricter-only changes** (approved by the person who owns this project on 2026-12-22, decision 0012): for credentials, user access and the intervention policy, the Security owner may also find that the plan does the thing but only makes it stricter (`tightens`): it removes access, adds a check or a stop, or keeps a credential out, and nothing becomes allowed that was not. The same conditions then clear the stop. It is never `tightens` when the plan reads, prints, stores, copies or moves a credential value (even to check that it is gone), grants anyone access, turns a check off, or adds an exception or a switch that turns a protection off; any owner's `acts` keeps the stop, and a finding that is malformed or has no visible reason counts as `acts`. Deleting is not covered: a stricter deletion still asks a person. Nor is a plan that changes the code deciding when a person is asked (`GATE_CODE_FILES`: the hard-stop reading, the dispatcher, finished-work and decision handling, owner review and the weakening check): only a person can confirm such a change is stricter.

**Mockups and the UX Designer** (conditions of decision `dec-ca1090f2b741`, Claude acting as operator, to whom the project owner delegated these decisions in chat on 2026-12-22). A plan that lists a file under `screens/**`, and finished work that changes one, asks a person, whatever owners say (`diffHardStopPaths`). The UX Designer never clears a hard stop, and its approval never stands in for asking a person: only Security and the Architect clear stops.

What "does it" means, per category (the owners' checklist; if an owner cannot tell, it does it):

| Stop | Does it | Only mentions it |
|---|---|---|
| Credentials | reads, stores, adds, changes, rotates, prints or moves a credential, secret or token; changes how one is kept, redacted or who gets it | keeps it out of logs, prompts or files without changing the redaction; tests that it stays out; names it in a document |
| Deleting | deletes or overwrites data, repositories, projects, branches, records or files other than its own temporary ones; changes what deleting does | its own tests or scripts remove what they created (a test's temp folder); documents deletion |
| User access | changes who has access, a role or a membership, or how access is checked | names a role in a message or a test fixture; the project's Unix user (that is the sandbox, a risky area instead) |
| Intervention policy | changes the presets, gates, hard stops, the host safety list or how any is applied | reads the policy to show it; documents it; quotes a rule in a test |

Only stricter (`tightens`, credentials, access and policy only): closes a folder to other users, removes a role's permission, adds a stop or a check that can only ask more often, keeps a credential out of a place it reached before. When a plan both tightens one thing and loosens another, it does it.

Detection reads words, not meaning (`lib/autonomy/hard-stops.ts`): a mention is set aside only when its whole sentence is one of the closed protective forms (`PROTECTIVE_FORMS`; in full in `../decisions/0023-closed-protective-forms.md`). There is no free text; every other mention counts (a credential only when the plan acts on it, see below). A credentials mention also counts only when the plan does something with it: a handling verb (read, store, add, rotate, use, need and so on) within a few words in the same clause, a negation just before it, or a negated safeguard after it ("the password is not required"); naming secrets only to guard or test them is not a stop (`actsOnMention`). The person who owns this project approved this narrowing on 2026-12-22. The same day they approved dropping "project user" from the access stop: here it names the Unix account a project runs as, so it stopped every sandbox plan; adding, removing or inviting project members still stops, and sandbox changes stay risky plans that the owners review. Finished work that changes `docs/security/host-safety-list.md`, `lib/autonomy/policy.ts` / `policy-store.ts` / `policy-intent.ts` / `hard-stops.ts` / `dispatcher.ts`, `lib/playbooks/owner-review.ts`, `lib/integration-review.ts` (when the review of a merge is skipped), the workflow templates or loosening rules, or any `.gitattributes` file (it picks the merge driver) asks a person (`diffHardStopPaths`, `lib/playbooks/owner-review.ts`), judged from the session's own changed files whether or not an owner reviewed them; when those cannot be read and no owner reviewed the work, it asks too (`concludeFinishedTurn`, `lib/autonomy/finished-work.ts`). The Security owner reviews changes to the policy engine, the hard-stop reading and the workflow review rules. A change that weakens a security document is escalated even if the owner approved it (`lib/playbooks/policy-diff.ts`). The threat model's numbered risk entries are read as risks, not rules (approved by the person who owns this project on 2026-12-22): an entry removed and added again under the same name, one for one, may change its status or wording; an entry that disappears or is renamed is a weakening, and a new entry and every other line are checked like the rest of the security documents. In every security document an added HTML comment marker counts as a weakening (it can hide rules), and renamed files are compared as a deletion and an addition.

**A second check at the plan gates** (`lib/autonomy/policy-intent.ts`): when the word rules set a mention aside as written in a protective form, or a sentence with a negator or protective word only names a credential, a one-shot on the cheap model (`haiku`, file tools denied, capped at 0.05 USD and 60 s) is asked whether the sentence, with its neighbours and heading, only rules the action out. It can only **add** a stop: it never removes one the words found, and its categories follow the same owner-clearance rules (payments and force pushes are never cleared). An error, timeout, missing login, spent budget, unreadable or incomplete answer, more than 30 sentences, a sentence too long to send whole, or redaction that moves the sentence breaks adds the stop. The whole plan is redacted before anything is taken from it: the sentences sent, and the sentences named in the gate reason, are redacted (when redaction moves the sentence breaks, none is sent or named). It is on by default; `RF_HARD_STOP_JUDGE=0` turns it off. It does not run under "ask every plan", on task dispatch or on finished work, and does not read a credential that is only named in a sentence without a negator or protective word.

**Merges into `rf/integration`** (decision `dec-8c65700cafe7`; `lib/integration-review.ts`). Before the branch moves, owners review the exact merged change and a merge that changes a protected file asks a person, unless that exact result (same tree, measured from the very commit the merge starts from) was approved by every matching owner, shown all of their area, or, for the protected files too, accepted by a person on the finished-work decision. Work that was held once gets no such skip: its merge is reviewed again whatever a person accepted since, and a change to a protected file holds it every time. A send-back the Quality Manager would use to put off a person's question holds the work instead (the rule of finished work). An unreadable or cut change, or a review that escalates, fails or cannot run, holds the work instead of combining it. A person can only send such work back or keep it out; neither combines anything, and work sent back is then accepted by a person, never automatically. After "Keep it out", after "Send it back", or after requested changes that could not be sent to the agent (too many tries, the spend limit, or the agent did not start), a Retry does not combine the work, whatever owners would answer: a merge that succeeds is held without asking them, and one that conflicts is sent back to the agent. This lasts until a person accepts the work on a finished-work decision that records the commit its branch is at.

**Instructions to planners and builders** (`../OWNERS.md`; `lib/playbooks/instruction-gate.ts`): owners' rules reach prompts only from the git blob an owner review accepted, hashed against its id. Without a person only one thing changes them: rules added to a file whose first version a person accepted, on that owner's review, when no check finds anything in an added line. The first version, a removed, reworded or moved line, and any added line a check finds anything in need a person's yes on the decision that shows the lines. No rule permits anything this policy forbids.

## 2. What agents may and may not do

- Project processes (sessions, one-shots, checks, git) run as the project's Unix user (`lib/project-user-runtime.ts`). With `RF_STRICT_PROJECT_USERS=1` (set in the image) the app refuses to run them without root.
- One exception, accepted by a person on 2026-12-22: git that is given a GitHub key runs as the user `rf-git`, outside the project range, with an environment built from scratch, in private mirrors and never in a checkout (`runAsGitNetworkUser`; `../decisions/0010-authenticated-git-as-separate-user.md`). Strict mode refuses it without root.
- Their environment has the app's secrets removed: `SESSION_SECRET`, `APP_ENCRYPTION_KEY`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `GITHUB_TOKEN`, `GH_TOKEN`, names containing `SECRET`, `ENCRYPTION`, `PASSWORD` or `PRIVATE_KEY`, and `RF_*`, `npm_*`, `NODE_ENV` (`stripAppSecrets`).
- A **Claude credential may be present** (`CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_*`). It must never be written to files, logs, commits or messages. Nothing blocks an agent from reading it.
- Sessions deny `Bash(rm *)`, `Bash(sudo *)`, `Bash(npm run smoke:reviewer-schemas *)` and `Bash(node *smoke-reviewer-schemas.mjs*)` (`DEFAULT_DISALLOWED_TOOLS`, `lib/claude/claude-session.ts`); permission mode is `auto` unless an administrator sets `manual`.
- A tool permission (`manual` mode) is answered only by the conversation's owner, in the conversation or, to deny, from a decision; no administrator, policy, owner playbook or timer answers it (`canAnswerDecision`, `lib/autonomy/decisions.ts`; `lib/claude/permission-requests.ts`).
- One-shots (plans, reviews, playbooks, investigations) are read-only: `Read`, `Grep`, `Glob`; shell, edit and web tools denied (`lib/claude/one-shot.ts`).
- Typecheck and test runs get no Claude login (`withoutClaudeLogin`).
- Agents cannot read the database or the app's log files, and get no GitHub credentials: app data and log folders are root-only (`scripts/container-entrypoint.sh`).

## 3. GitHub

- Agents never hold GitHub credentials; the app pushes (`lib/git-runtime.ts`).
- Session and integration branches are pushed branch-only: never the default branch, never forced, to an explicit URL, without hooks (`pushSessionBranch`; the git-user path checks the branch again, `pushReviewBranchToGitHub`). The app never merges into the default branch.
- The app does not push a change to a protected file: anything under a root `.github` (workflow files included) and `CODEOWNERS` at the root or in `docs/`, ignoring case, whatever the entry's type (`lib/git-protected-paths.ts`). A commit changes one when its value differs from every parent's. A session or integration branch with such a change in its unpublished commits is pushed as a filtered review branch that takes these files from the default branch's tip, committed as the app (`Recursive Factory Bot`, not the owner or the agent); when that cannot be built, nothing is pushed. A person applies the held files by hand. The parent's default-branch push is refused whole. The detector and the derived commit read only the private mirror, with no key and no call to GitHub. A filtered review push first reads GitHub's tip of that one branch with the app's key (a read, no change on GitHub); a review push with no such change does the same once the app database holds the record of an earlier filtered push of the repository. The branch is fetched only when the mirror lacks the tip. A review push may write only `rf/integration`, `rf/session-<id>` or the session's recorded branch. Limits: threat-model gap 34.
- Exception in the code: parent-repository bookkeeping (submodule add, remove, path migration) commits and pushes the parent's default branch (`commitAndPushParent`, `migrateLegacySubmodulePaths`).
- The token is given only to network git commands run by `rf-git`, in its environment and never in arguments (`lib/git-network.ts`). Every git command runs with hooks, fsmonitor, credential helpers and askpass off and non-HTTPS protocols refused (except local files). A checkout whose config could run programs or reroute traffic is refused before a GitHub operation (`findUnsafeGitConfigKeys`). The integration merge is refused, and a person is asked, while git config sets a merge driver, `merge.default`, merge options of a branch or `attr.tree`, while `info/attributes`, `info/grafts` or `shallow` has an active line, or when any of these cannot be read (`findMergeOverrides`; limits in threat-model gap 21).
- The app process also uses the stored token itself, unattended and read-only, in two places: the Deployment Check collector (`lib/playbooks/collectors/deployment.ts`, lists Actions runs) and the CI watch every 10 minutes (`lib/ci-watch/`, approved by the deciding person on 2026-12-22). The watch makes only GET requests to the Actions runs, jobs and job-logs endpoints and to the check-run annotations endpoint, the last only to label a run GitHub did not start. GitHub's documentation gives `repo` as the scope an OAuth or classic token needs for annotations on a private repository; the narrowest fine-grained permission for it was not verified, nor was the call tried against GitHub. The other three need only read access to Actions. A log redirect is followed only over https to the GitHub hosts in `lib/github.ts`, without the token, and not to a private, loopback or link-local address. The rule above for git commands is unchanged.
- Code from a mirror reaches a checkout only after a fetch with the current user's key succeeded in that operation. Bundles from checkouts are verified and fsck'ed. Submodules must be github.com `owner/repository` addresses from the committed `.gitmodules`.

## 4. Stored secrets

- GitHub access tokens and GitHub app settings are encrypted with AES-256-GCM keyed from `APP_ENCRYPTION_KEY` (`lib/security/secrets.ts`); required in production. A development fallback key exists outside production.
- `SESSION_SECRET` signs login cookies; required in production (`lib/auth.ts`).
- User passwords are hashed with scrypt and a per-user salt (`lib/mock-db.ts`). A changed password has at least 12 characters and is not a default.
- A project's own Claude token is a 0600 file in the project user's home (`lib/claude/oauth-token-store.ts`), readable by that project's agents.
- `.env` files are ignored by git and the Docker build (`.gitignore`, `.dockerignore`).

## 5. Logging and redaction

- Server code logs through `getLogger`; values under keys containing `token`, `password`, `passwd`, `secret`, `authorization`, `cookie` or an API key, and known token shapes, are redacted (`lib/logging/logger.ts`, `redaction-patterns.ts`).
- Text given to agents from the app (collectors, review material, decision answers) is redacted (`lib/playbooks/text.ts`).
- One thing is no longer redacted there (accepted by a person on 2026-12-22): the user `git` in an SSH remote followed by a repository path, `git@host:owner/repo` or `ssh://git@host[:port]/owner/repo`, so that push errors name the repository. It is the fixed SSH account of git hosts, not a person or a credential. Every other email address, token and URL pattern is unchanged (threat model gap 25).
- Secret values are never put in documents, findings, commits or messages. The Security collectors report presence, length and age only.
- Conversation logs are **not** redacted; they are root-only (folders 0700, files 0600).

## 6. Access control

- Sign-in: signed, `httpOnly`, `sameSite=lax` cookie, 12 hours; deactivated users are rejected (`lib/auth.ts`).
- Every server action and API route does its own check: `requireSessionUser`, `requireRole`, `requireProjectAccess`, `getSessionUser` plus `hasProjectAccess`. Server actions are public POST endpoints. There is no middleware that does it for them.
- Admin pages require `admin`; agent and playbook management require `admin` or `power_user`; deleting a project requires membership and `admin` or `power_user`; deleting a repository requires membership and `admin`.
- The session stream and message routes also require that the session belongs to the caller.
- Policy changes: administrators and power users of the project (`canChangePolicy`). Anyone else's change becomes a decision only those people can answer.
- The agent host socket is root-only (folder 0700, socket 0600), and the host refuses to start otherwise (`lib/agent-host/socket-security.ts`). It checks that working and log folders are inside their roots (`lib/agent-host/host.ts`).

## 7. Changes to this policy

Tightening is the Security owner's call. Weakening, or removing a host safety list entry, is a person's decision. Accepted security changes are recorded in `change-log.md`.

Adding a rule to an owner's instructions on that owner's review alone (section 1) is a loosening, accepted by Claude acting as operator, to whom the project owner delegated these decisions in chat on 2026-12-22 (decision dec-28d5f10f23bd). Removing or rewording a rule always stays with a person, clarifications included.

Owner review weakenings accepted by the deciding person on 2026-12-22 (decision `dec-b588b7c6ea22`), with their conditions in `../OWNERS.md` (its items (a), (c), (d) and (f); item (b), a cheaper Architect model and budget, was declined): a `lib/mock-db.ts` change that Security reviewed gets no change-log task unless it touches hashing, encryption or redaction; the Architect does not review version-only `package.json` edits (only version strings of dependencies that already exist, with a Security owner reviewing; never for plans); a second-round reviewer may drop a repeated request after finding the evidence itself; and an overlapping scheduled playbook run is logged at info, not warn.

## Workflows

- Edits of the change delivery and release workflows wait for a person as listed in the table in `../WORKFLOWS.md` (`lib/workflows/loosening.ts`, `editing.ts`). An administrator approves, never the one who asked unless there is no other active administrator (`lib/autonomy/decisions.ts`).
- A diff to `lib/workflows/templates.ts` or `loosening.ts` asks a person (`diffHardStopPaths`).
- Thread text is redacted before storage and in the live view; its links must be app paths (`lib/workflows/thread.ts`, `links.ts`). The live stream re-checks access before every push.
- Cancelling a run does **not** stop agent activity (`cancelRun`, `lib/workflows/engine.ts`): stop the session itself.
