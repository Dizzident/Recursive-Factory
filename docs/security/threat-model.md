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
- **The Team Manager** (`lib/team-manager/`): a scheduled part of the app that resumes, re-queues and nudges work, files tasks and changes priorities with no person asking (the list in `operations.ts`). Parts of what it does follow a model that read untrusted text.
- **Network attackers** reaching the published port.

## Trust boundaries

| Boundary | Control |
|---|---|
| Browser → app | signed cookie, per-action and per-route checks (`lib/auth.ts`, `lib/access-control.ts`) |
| App ↔ agent host | root-only Unix socket, versioned protocol, path checks (`lib/agent-host/`) |
| Agent ↔ host filesystem | per-project Unix user, stripped environment, root-only data (`lib/project-user-runtime.ts`) |
| App → GitHub | encrypted token, hardened git runner, branch-only push (`lib/git-runtime.ts`) |
| Project user ↔ `rf-git` | separate uid, 0700 mirrors, git bundles through files the app opens; bundles verified and fsck'ed, no hooks or filters (`lib/git-network.ts`) |
| App → Claude | read-only one-shots, started so that they load no settings, hooks, MCP servers, plugins or instruction files of the project, with a new, empty home (`lib/claude/one-shot-isolation.ts`, limits in gap 95), redaction of collected context, budgets and turn limits (`lib/claude/one-shot.ts`, `lib/playbooks/text.ts`) |

## Threats and existing mitigations

| Threat | Mitigation |
|---|---|
| Agent reads app secrets or data | stripped environment; 0700 root folders |
| Agent reaches another project | separate users and folder modes |
| Agent publishes or rewrites code | no GitHub credentials; app-only push, never forced |
| Agent's checkout tricks the app's git (hooks, config, proxies) | `HARDENING_ARGS`, `findUnsafeGitConfigKeys` |
| Prompt injection through collected content | owners and playbooks are read-only and told the content is data; output is schema-checked; hard stops; owner review |
| Harmful change accepted automatically | checks, owner review, the Security owner's verdict on changed security documents (the word match only hints, gap 64), hard stops, a person merges |
| Secrets in logs | redaction by key and token shape |
| Forged login or stolen token store | HMAC cookie; AES-256-GCM for GitHub secrets; scrypt passwords |
| Runaway spend or retries | spend limits, failure limits, backoff (`lib/autonomy/guards.ts`) |
| A workflow edit removes or bypasses a review | edits of delivery and release are another administrator's decision, bound to one version (`lib/workflows/loosening.ts`, `editing.ts`, `lib/autonomy/decisions.ts`) |
| Stored step text carries a secret or a hostile link to a browser | redaction of known secret shapes and key names only, so others get through; app-only links (`lib/workflows/thread.ts`, `links.ts`) |

## Known gaps

Each known gap is a file of its own in [`known-gaps/`](known-gaps/), and [`known-gaps/index.md`](known-gaps/index.md), which the app writes at each merge, lists them (decision 0060). Gaps 1 to 100 keep their numbers as `001.md` to `100.md`, each holding its entry as it stood on 2026-12-26; gaps 101 to 119, numbered on the operator's guards branch (B8 and B9) before this rule reached it, are `101.md` to `119.md`, and gap 120, numbered on the operator's automatic-updates branch the same way, is `120.md`; a citation such as "gap 45" means `known-gaps/045.md`. A new gap is a new file named `<session id>-<n>.md` (for example `s-1610-1.md`), starting with its title in bold, so two sessions that each add one never touch the same file. Paths written in a gap stay relative to `docs/security/`, as they were. Edit an existing gap only when your task changes that risk; removing one hides a known risk and is read as such.

Until 2026-12-26 this section said: "Highest first. None has a task ID. A gap's number never changes and a new gap goes at the end with the next number, so later entries are not in priority order." The order of 1 to 97 is kept in the index; none of them has a task ID.
