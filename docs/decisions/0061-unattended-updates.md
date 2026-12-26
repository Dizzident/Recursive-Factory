# 0061. The app moves `main` and the server updates itself

- Status: accepted
- Date: 2026-12-26
- Amends: `0003-worktrees-and-integration-branch.md` (a person merges into the default branch).
- Replaces: `0035-host-updater-report-only.md`; in `0049-release-manager.md`, the default-branch fast-forward (slices 5 and 6) and the deploy window (slice 2), which kept a deploy for a person.

## Context

The operator moved `main` and deployed by hand. The project owner, a person, decided both questions this record carries out:

- On 2026-12-25 the owner approved that the app moves `main` itself (answer 5 of the rework questions; the operator keeps the record of those answers).
- On 2026-12-26 at about 13:45 UTC, asked whether to sign in once a day and press an update button, the owner wrote in chat: "no, the app should update itself, I do not deploy it should be automated."
- The owner also said the app "can listen on localhost as well".

The default passwords stay as they are; that was decided separately and is not part of this record.

## Decision

### 1. The app moves `main` (`lib/auto-update/main-move.ts`)

A scheduler job (`main_move`, every 10 minutes) tries each project at most once an hour, and only while its "Merging to the main branch" rule resolves to Automatically. It fast-forwards GitHub's default branch, never forced, to the newest commit of `rf/integration` that:

1. is on `rf/integration`'s first-parent line after the default branch's tip, and every step of that line up to it is a merge the app recorded (`integrationState.mergedCommit`; the app moves `rf/integration` only after the merge passed its checks) or a commit the operator recorded (`dist/record-main-commit.js`, run by a person in the app container);
2. passed GitHub CI on exactly that commit: every `push` run of `.github/workflows/ci.yml` on `rf/integration` in this repository, newest attempt, finished with success; none, one still running, one failed or GitHub not answering all wait;
3. has no finding of a must-ask guard (`MAIN_MOVE_GUARDS`). The one guard built here stops the move while an open decision that the must-ask filter marks names a session or commit of the move. The must-ask guards from the delegate work add theirs to that list; a guard that throws stops the move.

Checks and push run in the git user's mirror (`lib/git-network.ts`, `fastForwardDefaultBranchOnGitHub`): the default branch is fetched again and must still be at the checked tip, the target must contain it, and a change under `.github` or to CODEOWNERS refuses the push. The push has no `+` and no `--force`. It uses the GitHub access the app already pushes `rf/integration` with (the token of `autopilotActorUserId`); nothing new is asked for. If that token may not push to `main` (a branch protection rule, or a token without write access to it), GitHub refuses, the app raises one notice and tries again an hour later; what is then missing is that permission on GitHub, which a person grants.

An intent record (`main_move:<projectId>`, phase `pushing`) is written before the push. A restart needs nothing else: the next attempt starts from GitHub's state again. A clock that went back starts the hour again from the new time.

`lib/auto-update/main-move.ts` joins `GATE_CODE_FILES` and `lib/git-network.ts` joins `diffHardStopPaths`, so a change to either needs a person to be merged.

Not adopted from 0049: the condition that Security and Architect owners are on, and the checks for derived commits and altered change-log lines. The merge review at integration already runs for every recorded merge.

### 2. The server updates itself (`scripts/host-updater.sh`)

**Who runs it.** The operator's own account (in the docker group, no sudo), from a copy installed outside every checkout, on a systemd user timer every 5 minutes, with `loginctl enable-linger` so it runs without a login. Not root: the earlier root timer is no longer needed. The installed copy, its config and its state folder belong to that account and nobody else can write them; agents, their sessions and the app cannot reach that account. What a commit on `main` changes reaches the server only through the image it builds, and through the files the updater holds (below).

**When.** Only when `main` on GitHub has a commit newer than the recorded one that descends from it, passed CI (every `push` run of the CI workflow on that commit, on `main` or `rf/integration`, read without a credential), the deploy checkout is clean and at the recorded commit, the running images are the recorded ones, the factory project's "Deploying" rule is Automatically, the server's off switch is not set, at least 15 GB are free, no session is running or being merged (the state helper, format 2, which also counts an agent turn that is still working), and no deploy by hand holds the deploy lock.

**A commit that changes the server itself waits for a person.** The updater holds a candidate whose diff since the last accepted point touches `docker-compose*.yml`, `compose*.yml`, `Dockerfile*`, `.dockerignore`, any `.env*`, `scripts/host-updater*`, `scripts/deploy-*`, `scripts/check-agent-host-network.sh` or `.github/**`, until a person runs `--accept <commit>` on the server. These are the files that run on the server outside the image, or decide what "passed CI" means.

**When the app is never idle.** After 60 minutes busy it writes `quiesce.json` into the status folder: the app then starts no plan, new session, resumed session or new check of finished work (`lib/host-updater/quiesce.ts`, read by `isDispatchPaused` and the agent host's backoff); merges, reviews, scheduled jobs and a person's message to an agent still go on. Right before the switch the updater asks the app once more, counting turns that ended meanwhile; anything running then stops the update before the switch, and it waits again (giving up 150 minutes after it first found the app busy). Running turns end by themselves. After 90 minutes it gives up, removes the request and does not ask again for 3 hours. The app ignores a request longer than 3 hours or from the future, so a stale file cannot hold it. A turn is not cut off: the app's container is replaced while turns run in the agent host, which is not touched; the agent host is drained only when its code changed and the app reports no working turn, and the drain pauses a turn at its end, waiting up to 12 hours before it would interrupt one.

**Order of an update.** Free disk; the request that the app start nothing new; check out the candidate (detached); `docker build --target runtime` under a temporary tag; compare the agent host bundle; back up the database with SQLite's backup API inside the app container and open the copy again (`integrity_check`, data version); replace only the `app` container with the new image; check: running, login page on `127.0.0.1`, data version equals the candidate's, a scheduler job ran after the start, the agent host answers, the token isolation check, the network check; replace the agent host only if its bundle changed (drain, replace, wait-ready, resume-all, network check again); 10 minutes on probation (same container, no restart, login page). Only then is it recorded as deployed and `recursive-factory:local` moved to it. The backup is taken after the build, right before the switch, to keep the window short in which records can be written that a restore would drop (the request listed the backup before the build; this order is a deliberate change). A commit that tracks anything under `.data` is held, and before every container starts the folders compose mounts from the checkout must be the updater's own and not links (`mounts_ok`), else the update ends as `unsafe_mounts`. The request to start nothing new is made longer at every step, up to 3 hours from the update's start.

**When a check fails.** The newer version, while it still runs, holds new tasks in every project (`dist/hold-for-rollback.js --hold-all`). The app is stopped; if it still runs, the database is left alone and updates stop. The checkout goes back to the earlier commit, so that the earlier compose file starts the earlier image. Only when the database's data version changed is a copy of it saved (`failed-<time>-<commit>.sqlite`, with the backup API) and the backup put in its place. The earlier image starts (and the earlier agent host, if the new one may have replaced it) and holds new tasks again on the restored data, and the network check runs again. The commit is never tried again by itself; three failed updates in a row stop the updater until a person runs `--clear-failures`. One notice per failed update says what happened, where the saved copy is, and that new tasks are held (`lib/host-updater/notices.ts`). If the database cannot be put back, or the earlier version does not start, the earlier version is not started on newer data: the newer version starts again with new tasks held, updates stop, and a critical notice asks a person.

**Crash or power cut.** Each step is written to a phase file before it starts (the agent host's replace too, as `replacing`; going back then looks at the image it runs). Before the switch nothing has changed: the next pass undoes the checkout and may try once more; a second cut there counts as a failed update. After the switch, a new app that runs is checked again from the start; anything else is rolled back. One pass at a time (`flock`), never beside a deploy by hand (the same `.data/deploy.lock` that `scripts/deploy-web.sh` and `scripts/deploy-agent-host.sh` now take).

**Pruning.** Only its own tags (`recursive-factory:id-*`, `recursive-factory:build-*`): the running and the previous version are kept, and the newest three. Only its own backups (`auto-update-*`, newest three and the last known good one) and saved copies (`failed-*`, newest three). Nothing of another project, and no volume, container or build cache.

**What the app shows.** Under "Server Updates" on the factory's project page: the last outcome, and the last updates with time, from and to commit, result and why one failed. The daily digest gets one line (`lib/auto-update/digest.ts`). Off switches: the "Deploying" rule on the Autonomy page (Ask me), and `recursive-factory-updater --off` on the server.

### 3. The app also listens on 127.0.0.1

`docker-compose.yml` publishes the app's port on `${RF_HOST_BIND:-127.0.0.1}` and on `127.0.0.1`, at the same port. When `RF_HOST_BIND` is unset or `127.0.0.1` the two entries are equal and compose keeps one (compose-go merges equal `ports` entries since v2.4.0; the server has compose 5.8.1). No further address is opened and `.env` is unchanged. The agent-host network check now reads every published address with `docker port`; loopback is still never probed, and the one accepted address is still exactly `10.67.67.251:3100`.

## What a person still decides, and the risk that remains

- **Agent-written code is deployed without a person looking.** What protects the server is the chain: the app's merge review and checks, GitHub CI, the health checks and the rollback. Tests are written by agents too, so CI can pass a change that is wrong. A change that breaks only after the 10-minute watch (a slow leak, a scheduled job at night, wrong data written correctly) stays deployed until a person notices. A change that corrupts data in a way the checks do not see is not rolled back, and writes recorded between the backup and a rollback are kept only in the saved copy, not merged back.
- **What the operator account can do.** It can change the installed copy, its config and its state. That account is the operator's; an agent session runs as a per-project user and cannot reach it. Root on the server can change everything.
- **The page's off switch** is as strong as the sign-in: whoever can sign in as an administrator can turn updates on or off, but cannot choose what is deployed.
- **GitHub unreachable or CI never finishing:** nothing is deployed and the page says why. A GitHub account that can push to `main` and make CI pass is trusted as much as before.
- **A clock change** moves the hourly and waiting limits; a clock that went back releases the request at once and starts the hour again.

## Consequences

- `0035` is superseded; 0049's slices 2, 5 and 6 are replaced by this record.
- `docs/HOST_UPDATER.md` describes installing, the minute-by-minute run and the switches.
- The earlier report-only updater, if installed as root, keeps working with its old checkout (the state helper's format 1 is unchanged); remove its timer when installing this one.
