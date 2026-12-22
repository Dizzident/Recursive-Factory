# Threat model

Owner: Security. Mitigations name their code. Gaps are open weaknesses; none is linked to a task ID because the repository records none for them (tasks live in the app database).

## Assets

| Asset | Where |
|---|---|
| App secrets (`SESSION_SECRET`, `APP_ENCRYPTION_KEY`) | environment of `app` |
| GitHub tokens and app credentials | database, encrypted |
| Claude credentials | environment or project user's home |
| Database, conversation logs, app logs | data and log volumes |
| Project source code and the factory's own code | code volume, GitHub |
| Claude spend and subscription limits | cost ledger, budgets |

## Actors

- **Users**: `admin`, `power_user`, `standard`; project members.
- **Agents**: Claude sessions and one-shots running as a project user. Treated as able to make mistakes and to be steered by text.
- **`rf-git`**: the only user whose processes hold a GitHub token. Runs `git` only, in private mirrors (`lib/git-network.ts`). Reads bundles that agents' checkouts produced.
- **Third-party content in prompts**: repository files, task text, feedback, logs, CI results. May contain instructions.
- **Network attackers** reaching the published port.

## Trust boundaries

| Boundary | Control |
|---|---|
| Browser → app | signed cookie, per-action and per-route checks (`lib/auth.ts`, `lib/access-control.ts`) |
| App ↔ agent host | root-only Unix socket, versioned protocol, path checks (`lib/agent-host/`) |
| Agent ↔ host filesystem | per-project Unix user, stripped environment, root-only data (`lib/project-user-runtime.ts`) |
| App → GitHub | encrypted token, hardened git runner, branch-only push (`lib/git-runtime.ts`) |
| Project user ↔ `rf-git` | separate uid, 0700 mirrors, git bundles through files the app opens; bundles verified and fsck'ed, no hooks or filters (`lib/git-network.ts`) |
| App → Claude | read-only one-shots, redaction of collected context, budgets and turn limits (`lib/claude/one-shot.ts`, `lib/playbooks/text.ts`) |

## Threats and existing mitigations

| Threat | Mitigation |
|---|---|
| Agent reads app secrets or data | stripped environment; 0700 root folders |
| Agent reaches another project | separate users and folder modes |
| Agent publishes or rewrites code | no GitHub credentials; app-only push, never forced |
| Agent's checkout tricks the app's git (hooks, config, proxies) | `HARDENING_ARGS`, `findUnsafeGitConfigKeys` |
| Prompt injection through collected content | owners and playbooks are read-only and told the content is data; output is schema-checked; hard stops; owner review |
| Harmful change accepted automatically | checks, owner review, weakening classifier, hard stops, a person merges |
| Secrets in logs | redaction by key and token shape |
| Forged login or stolen token store | HMAC cookie; AES-256-GCM for GitHub secrets; scrypt passwords |
| Runaway spend or retries | spend limits, failure limits, backoff (`lib/autonomy/guards.ts`) |
| A workflow edit removes or bypasses a review | edits of delivery and release are another administrator's decision, bound to one version (`lib/workflows/loosening.ts`, `editing.ts`, `lib/autonomy/decisions.ts`) |
| Stored step text carries a secret or a hostile link to a browser | redaction of known secret shapes and key names only, so others get through; app-only links (`lib/workflows/thread.ts`, `links.ts`) |

## Known gaps

Highest first. None has a task ID.
A gap's number never changes and a new gap goes at the end with the next number, so later entries are not in priority order.

1. **Token isolation: verified in the deployed container on 2026-12-22, recheck after changes.** The token is only in the environment of git running as `rf-git`, never in arguments (`lib/git-network.ts`, `tests/git-network.test.ts`). `scripts/check-git-token-isolation.mjs` passed in the app container: a project user cannot read that environment, find the key in any command line, or open a mirror or another project's hand-over file (a planted key in a command line was found, so the scan works). In that container even root cannot read `rf-git`'s environment (no ptrace capability). Run the check again after a change to `lib/git-network.ts`, `lib/project-user-runtime.ts`, the Dockerfile or the container's capabilities. Without root (development) there is no second user and the developer account's processes can still read the token. s-1288 changed `lib/project-user-runtime.ts`: the re-run is pending until the operator deploys, and the verification above does not cover that change.
2. **Claude auto-update runs as root.** The daily job runs `npm install -g <package>@latest`, and the image build also installs `@latest` (`lib/claude/auto-update-job.ts`, `Dockerfile`). The job's npm and claude get only an allowlisted environment (`buildMaintenanceEnv`, `lib/maintenance-command.ts`), but a malicious package would still run as root and could read the database or the app process's environment. A proxy URL with a password is still passed on.
3. **Default passwords.** Seeded accounts and invitations have known passwords; nothing forces a change (admins see a warning). An agent that can reach the app's port could try them.
4. **No sign-in rate limit or lockout.** The cookie lacks the `secure` flag; sessions cannot be revoked except by deactivating the user (`lib/auth.ts`).
5. **Built-in OAuth provider** (`lib/oauth.ts`): a client secret is hard-coded in the source, tokens are stored in plain text, token introspection needs no client authentication, PKCE is optional.
6. **Narrow tool denial.** Sessions deny only `rm`, `sudo` and two command patterns for the paid smoke check (gap 18); other deletions within the project user's reach, and other tools, are still possible.
7. **No network, CPU, memory or disk limits for agents.** They run inside the `app` and `agent-host` containers with outbound network access; one can exhaust the host or send data out.
8. **Sessions of one project share a Unix user.** One can read or change another's worktree, the shared checkout and the project's Claude token, or stop its processes.
9. **Environment filtering is a deny list.** A new app secret whose name does not match the patterns would reach agents.
10. **No secret scan before a branch is pushed**; the daily audit looks afterwards.
11. **Parent-repository bookkeeping pushes the default branch** (`commitAndPushParent`).
12. **Conversation logs are unredacted** and hold whatever a tool printed.
13. **Hard-stop and risk detection is keyword based**; unusual wording can pass. A bare "key" ("the key is never checked") is not a credentials mention at all.
14. **No backups** of the database or volumes (`../architecture/data-model.md`).
15. **Route role rules are per page and action.** `canAccessRoute` (`lib/access-rules.ts`) is not used as a gate.
16. **The runtime image installs development dependencies.** `Dockerfile` runs `npm ci` without `--omit=dev`, so test and lint packages and their install scripts are part of the image the app and agent host run. The image build also runs the `rolldown` bundler (`scripts/build-agent-host.mjs`), so its native binary is in that image too.
17. **Cancelling a workflow run does not stop its agents.** Its session and playbook runs carry on, and a delivery session that then finishes gets a new run that can accept and integrate its work (`lib/workflows/engine.ts`, `delivery.ts`). Do not treat cancel as a stop.
18. **Paid Claude calls from a session shell.** A session can make paid Claude calls that are not in the cost ledger and that the autopilot budgets do not limit. The denied patterns for the smoke check (`lib/claude/claude-session.ts`) are not a wall: other spellings, and calling `claude` directly, get through.
19. **The security change log can miss or misstate accepted work.** Work a person accepts gets a change-log line only if its session wrote one: `recordSecurityChanges` (`lib/playbooks/owner-review.ts`) runs only on automatic acceptance. The app does not check a session-written line against the accepted diff, yet `alreadyLogged` (same file) makes it skip the follow-up task when the diff adds a line with that session's id.
20. **The owner document search can be raced.** When it builds a session's first prompt, the root app process searches the agent-writable worktree (`ownedPatternMayExist`, `lib/playbooks/owner-guidance.ts`). It checks a directory with `lstat` and then opens it, so an agent of the project (gap 8) that swaps it for a symlink in between can make root list a directory of the agent's choosing. The agent can learn whether a file there matches an owner pattern: the answer (a path listed or not) goes into the session prompt. No file is read and no name is returned. Each try is bounded by the race window and the search by its entry limit (10,000 per pattern). The fix is to run the search as the project user, or to open directories without following links, which Node's `opendir` does not offer.
21. **Git config can replace the plan file's union merge.** The root `.gitattributes` merges `IMPLEMENTATION_PLAN.md` with git's built-in `union` driver, and sessions of the project can write the git config and `.git/info` that the integration merge reads (gap 8). Just before that merge the app now refuses, keeps the session queued and asks a person when any config git reads there (includes followed) sets `merge.<name>.driver`, `merge.default`, `branch.<name>.mergeoptions` or `attr.tree`, when `info/attributes`, `info/grafts` or `shallow` has any line that is not blank or a comment, or when any of these cannot be read (`findMergeOverrides`, `lib/git-runtime.ts`). An agent can therefore stall integration, and the push of work merged earlier in the same run, until a person removes the setting. The merge command also pins the `ort` strategy and the settings for rerere, renames, the default driver, renormalisation, the diff algorithm and `core.attributesFile`, reads `.gitattributes` from the commit merged into, not from the worktree, and signs and verifies nothing. The git commands that prepare and make the merge, and this check, ignore replacement refs; those commands also ignore the commit-graph and multi-pack index and run no garbage collection (the push step that follows does not). Against a redirect left behind it refuses a worktree whose folder or `.git` is a link, or whose git directory is not named for it, does not point back to it or holds a link at its top (not tamper-proof: an agent owns all of these files), or an `rf/integration` that is a symbolic ref, and switches the worktree back to that branch if another is checked out (`lib/integration.ts`). **Still open:** these are lists of the settings known to matter; independent review twice found more, so others may exist. An agent can change config or attributes between the check and the merge (as in gap 24). A session can commit its own `.gitattributes` that selects git's built-in drivers for other files; finished work that does so asks a person (`diffHardStopPaths`), judged from the changed paths git lists. Filter commands (`filter.<name>.clean`, `smudge`, `process`) named in git config and selected by a committed `.gitattributes` still run, as the project user, while the integration worktree is reset and merged: they do not choose the merged text directly, but they can act during the merge, and one that fails sends the session back. Refusing them would also stop projects that use git LFS; no person has decided this. Git does not verify every object it reads, so forged contents in the object store (gap 8) are not detected. Also not covered are sessions' own merges or the trial merge of the send-back message (gap 27). The security change log (`docs/security/change-log.md`) is union-merged too: when two sessions edit the same existing line, both versions are kept, and a missing or duplicated line is not flagged at integration.
22. **Project folder modes: closed in the code, not checked on the live host.** `applyProjectOwnership` and `scripts/bootstrap-project-users.mjs` now close project folders and checkouts to other project users. Remaining: `RF_SHARED_GID`, if an operator sets it, makes it the group of project folders and checkouts, so projects can read and write each other's files; non-root development runs change no modes; the modes on the live host are still unchecked.
23. **Root follows links inside folders a project user controls.** The app reads and writes files in project homes and checkouts as root (for example `writeDefaultGitIdentity`, `lib/claude/oauth-token-store.ts`, `checkoutProjectRepositories`), so a project can use a link to reach another project's files or system files, whatever the folder modes.
24. **The shared-log conflict rule assumes nobody changes the repository during the merge.** Sessions of the project can write the integration worktree, its index, the refs and the git config (gap 8), so an agent acting between the checks of `resolveSharedLogConflicts` (`lib/integration.ts`) and its commit can put other content into the merge commit. Such an agent can also write `rf/integration` directly. Nothing in the app detects either.
25. **Text shaped like a git SSH remote is not redacted as an email address.** `redactText` (`lib/playbooks/text.ts`) keeps `git@host:owner/repo` and `ssh://git@host[:port]/owner/repo`. A person's address whose local part is `git` written that way gets through (also one ending in `url=git`, or a quoted or bracketed `git` after a space, colon or comma), as does any host name, and any path of two or more words, in such a remote.
26. **The second check of set-aside mentions can be wrong or steered** (`lib/autonomy/policy-intent.ts`). It reads plan text, which a task or repository file can shape, and runs in the shared checkout, whose Claude instruction and settings files sessions of the project can write (gap 8). It sees only the sentence, its neighbouring sentences and the nearest heading, so a removal stated further away is missed. Its tool denial is a deny list. A wrong `ruled_out` leaves the result the word rules alone would give, because the check cannot remove a stop. Its accuracy has not been tried with a real model.
27. **The completion check of sent-back work is not tamper-proof.** `containsIntegration` (`lib/autonomy/finished-work.ts`) reads the shared repository, which sessions of the project can write (gap 8). An agent can move `rf/integration` to a commit its branch already contains, which also drops the saved commit; write git objects or config that change what git reports; or change a ref or the checkout between the check's git commands or between the check and acceptance. Its ancestry questions ignore grafts, but the other git commands that follow, including the integration worker's merge, honour a grafts file, so that merge is no sure backstop. The check is skipped for a session whose integration status is `escalated`, including one a person then resumes. Work that was never sent back is inspected at whatever is checked out, which need not be the session's branch. The check is a guard against unfinished work, not against an agent that sets out to pass it. The trial merge of the send-back message runs in the same repository as the project user, so a merge driver named in git config (gap 21) runs there too.
28. **Owner review shortcuts read what an agent can write.** A second-round reviewer may drop an earlier request on evidence it finds in the session's worktree, which the session can change after the checks, so it can differ from the committed diff. The version-only test that leaves out the Architect, and the hashing and encryption words that keep a `lib/mock-db.ts` change-log task, are read from git in an agent-writable repository (gap 8); the word match also misses a sensitive change whose diff names none of them.
29. **The improvement pipeline shows power users other projects' tasks.** The unfiltered pipeline, its search, task detail (including a playbook proposal) and the dashboard's queued count are limited by role only, so a power user (and an administrator) reads tasks of projects they do not belong to (`pipelineScope`, `lib/list-scope.ts`; `app/(workspace)/improvement-pipeline/page.tsx`). Changing a task's status still needs membership, and approving or rejecting a proposal still needs `canAccessPlaybookProject`; the project filter narrows to the user's own projects. This is how the pipeline behaved before the lists were paged, and was kept.
