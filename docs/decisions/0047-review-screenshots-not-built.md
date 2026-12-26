# 0047. Review screenshots are not built yet; four weakenings are accepted for later tasks

- **Status:** proposed
- **Date:** 2026-12-25

0021 (the UX Designer owner) still holds: it reviews code and mockups, and no rendered page.

**Context.** it-715 asks for screenshots of the main pages, rendered from the code under review, for the UX Designer's and the owners' reviews, with nothing weakened. That cannot be shown to hold from the repository:

- `docker-compose.yml` and the `Dockerfile` hold no `security_opt`, seccomp or capability entry. Whether Docker's default seccomp profile blocks Chromium's sandbox is unverified; a person can check on the server.
- A one-shot review sends its prompt to Claude as text on stdin (`lib/claude/one-shot.ts:425`).
- The seed data and invited users have fixed passwords (`lib/mock-db.ts:1063`, `:1075`, `:1087`, `:4477`).
- A hard stop or a weakening is a person's decision (`../security/policy.md` §1 and §7).

**Decision.** Nothing that renders is built in this step: no browser or Playwright dependency, no container, volume, image stage, seccomp file, login, key, review, merge or gate change, and no deploy or CI change. `lib/screenshots/switch.ts:6` holds `screenshotsAvailable()`, which returns `false` and has no caller in the app.

## The four weakenings: accepted, none built

The project owner (a person) accepted these on 2026-12-25. The source is the approval of session s-1552's plan, recorded by the app on 2026-12-25 at 14:08 UTC, whose conditions say the project owner said so in chat about 11:30 UTC, chose the full version, and "accepts the four weakenings as this plan names them, and nothing wider". The session that wrote this record was shown those conditions; no other record of the acceptance was found under `docs/`.

| Weakening | As accepted | Accepted | Built |
|---|---|---|---|
| W1 | "Chromium's sandbox (a looser container sandbox profile or user namespaces so Chromium keeps its sandbox)" | project owner, 2026-12-25 | no |
| W2 | "a new picture channel into the review prompts, so screenshots made by unaccepted code reach the UX Designer's and the owners' reviews" | project owner, 2026-12-25 | no |
| W3 | "a new per-job credential (test values only, never real ones)" | project owner, 2026-12-25 | no |
| W4 | "a wider reach for code under review (it is built and run to render pages)" | project owner, 2026-12-25 | no |

Nothing wider is accepted. In particular `--no-sandbox` and an unconfined seccomp profile are not.

**The switch.** Searches of this change, each with no reader found:

- `grep -rnE 'process\.env|getSystemSettings|systemSettings' lib/screenshots`: no match.
- `grep -rnE 'process\.env|getSystemSettings|systemSettings' lib | grep -iE 'screenshot|render'`: no match.
- `grep -rniE 'screenshot|rf_render|renderer' lib`: matches only in `lib/screenshots/switch.ts`.
- `grep -rnE 'screenshotsAvailable|screenshots/switch' app components lib scripts tests`: the definition and `tests/screenshots-off.test.ts`; no other caller.

The test reads the switch and the text of `package.json`, `docker-compose.yml` and the `Dockerfile`. It does not show that no weakening exists.

## Follow-up tasks

Each needs a person's approval before it starts. The session that wrote this record could not add them to the app's queue; a person does.

- (a) The sandbox and the renderer container (W1, W4).
- (b) Per-job credentials (W3). Security must clear this step.
- (c) The review hook and picture input (W2). First a person confirms with one real call that the CLI accepts images.
- (d) The rest of the renderer, only where it needs none of W1 to W4.

## Renderer requirements (not built)

- Off until switched on.
- Chromium keeps its sandbox; never `--no-sandbox`. If that is impossible, stop and say so.
- The container enforces a loopback-only network: the browser reaches nothing but the app it renders.
- No app secrets, live data or app volumes. A throwaway database with fake data.
- Runs as the project user, renders the exact judged commit, and does not use the app's start script.
- A clean slate for each job: restart a read-only renderer container with in-memory temp folders and empty the job folders. Never by killing a project user's other sessions.
- One job at a time, with a fake-based test covering a process that left its group and files left behind.
- Screenshot files are not readable by project-user processes. The app refuses links, limits size and count, and checks that each file is an image. Deleting a project removes the folders.
- A data schema version bump if anything is stored.
- Chromium in a separate image target, with `runtime` last. `scripts/ci-local.sh`, CI, the deploy steps and `../architecture/conventions.md` are stated truthfully while any `ci.yml` part waits for a person.
- Logging as `AGENTS.md` says.
- `../architecture/overview.md` gains the renderer, and `../architecture/data-model.md` ("Files next to the database") gains the `rf_render` volume and its folders, with who writes and reads each.

## Review-hook requirements (not built)

- No pictures when the change touches the UX Designer's builder instructions file, or anything else its approval can unlock without a person (the task searches the code and lists them); the review material says so.
- The trial merge commit is passed as its own value, never in `change.judged`. Stored approval records are the same with the feature on or off.
- One overall time limit for waiting in the queue and rendering. After it, or after a failed picture run, the review goes ahead on the code alone and says so.
- A retry without pictures passes the same spend and usage-limit checks as the first call, records its cost under the same run, and never follows a timeout or sign-in failure. A test shows the refusal.
- Screenshots never clear a stop.

**Consequences.** Reviews see no screenshots until follow-up tasks are approved and built. A task that builds the renderer changes `tests/screenshots-off.test.ts` on purpose.
