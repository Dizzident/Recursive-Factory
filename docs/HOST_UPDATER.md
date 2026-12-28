# Host updater

A script on the server that brings the server to the newest commit of `main` that passed GitHub CI, by itself, when the app is idle, and goes back to the earlier version when the new one fails a check. Why and what it may do: `decisions/0061-unattended-updates.md`. The project page of the factory's own project shows what it did under **Server Updates**.

It runs as the **operator's account** (in the `docker` group, no sudo), from a copy installed outside every checkout, on a systemd user timer every 5 minutes. No root is needed, and no session or agent installs or runs it.

## Its own checkout, and the folders that stay where they are

The updater checks out commits (detached) in a **checkout of its own**, `~/rf-deploy`, which nobody works in. It never touches the checkout people work in (on this server `/home/josh/Recursive-Factory`, with other worktrees attached): checking out commits there would move someone's work.

Compose's project directory becomes `~/rf-deploy`, but nothing the containers reach on the host comes from that checkout. The two host folders compose mounts are named by `RF_HOST_LOGS_DIR` and `RF_HOST_UPDATER_STATUS_DIR`, which the updater sets from `DATA_DIR` in its config, and the deploy lock is `DATA_DIR/deploy.lock`. With `DATA_DIR=/home/josh/Recursive-Factory/.data` the app keeps writing its logs to the same folder as today and reads the updater's status from the same place; the database, code and homes stay in their named volumes, which carry over because the compose project name stays the same. Nothing is moved or copied. A deploy by hand that sets neither variable mounts `./.data/...` of its own checkout, as before.

## First installation on this server, step by step

This is the riskiest update: it is done by hand, once, by the operator. Today the app runs from the compose project in `/home/josh/Recursive-Factory`. Nothing below needs root.

1. **Wait for `main`.** The commit with this updater (call it `C`) is on `main`, and GitHub CI passed on the commit `main` is at now (call it `M`; it contains `C`). The deploy scripts build only the commit `main` is at on GitHub (`scripts/check-deploy-commit.sh`, from the main-door work), so the first deploy is of `M`, not of an older `C`. The server needs `bash`, `git`, `flock`, `timeout`, `python3`, `curl`, `df`, systemd user services and Docker with the compose plugin.
2. **Find the compose project name:** `docker compose ls`. The row whose config file is `/home/josh/Recursive-Factory/docker-compose.yml` gives the name (without `COMPOSE_PROJECT_NAME` in `.env` it is `recursive-factory`). Call it `P`. The same name keeps the named volumes, and with them the database.
3. **The updater's own checkout:**
   ```bash
   git clone https://github.com/<owner>/Recursive-Factory.git ~/rf-deploy
   git -C ~/rf-deploy checkout --detach origin/main
   git -C ~/rf-deploy rev-parse HEAD                          # this is M
   ln -s /home/josh/Recursive-Factory/.env ~/rf-deploy/.env   # one .env, unchanged; compose reads it through the link
   stat -c '%U %a' /home/josh/Recursive-Factory/.env         # must be your account, and not writable by group or others
   chmod go-w ~/rf-deploy ~/rf-deploy/.git
   ```
4. **The status folder.** Docker created `/home/josh/Recursive-Factory/.data/updater-status` as root when the app started, so the updater cannot write it. It is empty; replace it with one of your own (`.data` is yours, so no root is needed). Do this right before the deploy in step 5, which mounts the new folder:
   ```bash
   rmdir /home/josh/Recursive-Factory/.data/updater-status
   install -d -m 700 /home/josh/Recursive-Factory/.data/updater-status
   ```
5. **Deploy `M` by hand from `~/rf-deploy`**, with the same project name, the live folders and the live lock, so that the image is built from exactly `M`. The deploy scripts stop unless the checkout is clean (the `.env` link is ignored by git, so it does not count) and `HEAD` is the commit `main` is at on GitHub; if `main` moved since step 3, run `git -C ~/rf-deploy fetch origin && git -C ~/rf-deploy checkout --detach origin/main` and use the new `M` below:
   ```bash
   cd ~/rf-deploy
   export COMPOSE_PROJECT_NAME=P RF_DEPLOY_LOCK=/home/josh/Recursive-Factory/.data/deploy.lock \
     RF_HOST_LOGS_DIR=/home/josh/Recursive-Factory/.data/logs RF_HOST_UPDATER_STATUS_DIR=/home/josh/Recursive-Factory/.data/updater-status
   scripts/deploy-web.sh
   scripts/deploy-agent-host.sh      # only if the agent host's code changed since the running version
   ```
   `docker compose ps` must then show both containers running, and the login page must answer on `http://127.0.0.1:3100/login` and on `http://10.67.67.251:3100/login`. Do not skip this step: the image running today has no `hold-for-rollback`, and versions before `C` ignore `--hold-all`; the updater starts an earlier version only after its script printed `HOLD-ALL-OK`, so going back from the first update would start the newer version on hold instead. The same holds for a later deploy by hand of a commit older than `C`. A later deploy by hand of an earlier commit than `main`'s tip (going back, or the earlier commit the updater took) needs `RF_DEPLOY_ROLLBACK=<that commit's full id>`, which the deploy scripts accept only for an ancestor of GitHub's `main`. The updater itself never runs the deploy scripts: it builds and starts with `docker build` and `docker compose` directly, so their commit check does not apply to it, and it deploys only commits that contain the recorded one on `main`'s line.
6. **Install the copy, the config and the timer:**
   ```bash
   loginctl enable-linger "$USER"     # the timer runs without a login
   install -d -m 700 ~/.local/lib/recursive-factory ~/.config/recursive-factory
   install -m 700 ~/rf-deploy/scripts/host-updater.sh ~/.local/lib/recursive-factory/recursive-factory-updater
   install -m 600 /dev/null ~/.config/recursive-factory/updater.conf
   ```
   Put into `~/.config/recursive-factory/updater.conf` (the keys are in the table below):
   ```
   DEPLOY_CHECKOUT=/home/josh/rf-deploy
   DATA_DIR=/home/josh/Recursive-Factory/.data
   ENV_FILE=/home/josh/Recursive-Factory/.env
   COMPOSE_PROJECT=P
   GITHUB_REPO=<owner>/Recursive-Factory
   HOST_PORT=3100
   ```
   Write the two systemd units below, then:
   ```bash
   systemctl --user daemon-reload
   ~/.local/lib/recursive-factory/recursive-factory-updater --record-deployed M
   systemctl --user enable --now recursive-factory-updater.timer
   ```
7. **Switch it on in the app:** on the factory project's Autonomy page set **Deploying** to Automatically. Until then every pass reports `policy_off` and does nothing. **Merging to the main branch** set to Automatically lets the app move `main` itself (`lib/auto-update/main-move.ts`); without it the updater still works, but `main` only moves by hand.
8. **Watch the first update:** the project page's **Server Updates** shows each pass; the log is `~/.local/state/recursive-factory-updater/updater.log`.

**Backing out of the installation:** `systemctl --user disable --now recursive-factory-updater.timer`, then deploy as before from `/home/josh/Recursive-Factory` (`scripts/deploy-web.sh` there). The project name, volumes and folders are the same, so the app comes back with its data. `~/rf-deploy` and the state folder can stay or be removed by a person.

**Deploys by hand afterwards** go through the lock: either from `~/rf-deploy` as in step 5, or from `/home/josh/Recursive-Factory`, whose own `.data/deploy.lock` is the same file as `DATA_DIR/deploy.lock` and whose `./.data` folders are the live ones. After any deploy by hand, run `--record-deployed <commit>` with `~/rf-deploy` at that commit; until then the updater waits (`hand_deploy_seen`).

## Configuration

`~/.config/recursive-factory/updater.conf` holds `KEY=VALUE` lines (no quotes, no spaces around `=`; `#` starts a comment line). It is read, never run.

| Key | Meaning | Default |
|---|---|---|
| `DEPLOY_CHECKOUT` | absolute path of the updater's own checkout | required |
| `COMPOSE_PROJECT` | the compose project name, as `docker compose ls` shows it | required |
| `GITHUB_REPO` | `owner/name` on GitHub, for the CI results (read without a credential: the repository is public) | required |
| `HOST_PORT` | the app's port (`RF_HOST_PORT` in `.env`); the login page is checked on `127.0.0.1` there | required |
| `DATA_DIR` | the host folder with `logs`, `updater-status` and `deploy.lock`; must exist, belong to this account and not be writable by others | `<DEPLOY_CHECKOUT>/.data` |
| `ENV_FILE` | the one `.env` compose reads; `<DEPLOY_CHECKOUT>/.env` must then be a link to exactly this path, and the file and its folder must belong to this account and not be writable by others. Without it there may be no `.env` in the checkout at all. Checked by every pass that goes on to an update, by `--record-deployed`, and before every container start. Other files in the checkout (an ignored `.env.bak`) are not looked at | none |
| `BRANCH` | the branch the server deploys from | `main` |
| `REMOTE_URL` | where `main` is fetched from, without a credential | `https://github.com/<GITHUB_REPO>.git` |
| `FACTORY_PROJECT_ID` | the factory's own project | `p-recursive-factory` |
| `STATE_DIR` | lock, log, phase file, history and the recorded version | `~/.local/state/recursive-factory-updater` |
| `MIN_FREE_GB` | free space needed in Docker's folder and the state folder | `15` |
| `QUIESCE_AFTER_MINUTES`, `QUIESCE_LIMIT_MINUTES`, `COOLDOWN_MINUTES` | busy this long before the app is asked to start nothing new; how long that lasts; the pause after giving up | `60`, `90`, `180` |
| `WATCH_MINUTES` | probation after the checks | `10` |
| `BUILD_TIMEOUT_MINUTES` | the image build's limit | `45` |
| `SCHEDULER_WAIT_SECONDS` | how long the checks wait for a scheduler job after the start | `420` |
| `DOOR_TIMEOUT_SECONDS` | how long a pass waits for the app's answer about the door to main (1 to 600); no answer in time installs nothing | `120` |
| `MAX_FAILURES` | failed updates in a row before it stops | `3` |

`~/.config/systemd/user/recursive-factory-updater.service`:

```ini
[Unit]
Description=Recursive Factory host updater

[Service]
Type=oneshot
ExecStart=%h/.local/lib/recursive-factory/recursive-factory-updater
TimeoutStartSec=26h
```

One pass can wait up to 12 hours for an agent turn when the agent host is replaced, and up to 12 hours more when going back replaces it again; 26 hours covers both. If systemd stops a pass anyway, the next pass finishes or undoes the update from its saved step.

`~/.config/systemd/user/recursive-factory-updater.timer`:

```ini
[Unit]
Description=Recursive Factory host updater every 5 minutes

[Timer]
OnCalendar=*:0/5
RandomizedDelaySec=20

[Install]
WantedBy=timers.target
```

`--record-deployed` checks that the checkout is clean and at that commit, and records the running app and agent-host images. **Run it after every deploy by hand**; until then the updater does nothing ("changed by hand").

## A normal update, minute by minute

The timer looks every 5 minutes. When `main` has a newer commit:

- **Minute 0 to CI:** the commit waits until every CI run on it has passed (`ci_waiting`). The updater reads the results from GitHub without a credential. When `main` moved on and its newest commit is still in CI (or failed, waits for a person, or was rolled back), the newest earlier commit that is ready is taken instead, and the newest one on a later pass. An earlier commit is ready when it contains the running version, passed CI (asked about by itself, at most two such questions a pass), was never rolled back, brings no held file or link, and no later commit on `main` changes a file it brings (so never a commit that `main` reverted or replaced). Only the last 200 commits and the 100 newest push runs are looked at, so on a busy repository the walk can find nothing and the update waits for the newest commit. Right after such an update the page says `up_to_date` until the next pass looks at the newest commit again.
- **The door to main, every pass:** with Deploying set to Automatically, the updater asks the running app about the whole change from the running version to the candidate (`dist/host-update-door.js`, `scripts/host-update-door.mjs`, which asks `mayGoToMain` in `lib/must-ask/main-door.ts` with the recorded version in place of GitHub's `main`). Every step since the running version must be a merge, undo or records commit the app made, and nothing on the owner's must-ask list in that change may lack a person's yes. Only an answer that ends with 0 within `DOOR_TIMEOUT_SECONDS`, is at most 8 KB long and whose first line names exactly the candidate (`DOOR-ALLOWED <commit>`) lets the pass go on; the script prints only its answer on stdout (the app's log lines go to stderr) and at most ten reasons (`lib/host-updater/door-answer.ts`). One that waits for a person's answer (`door_waiting`, exit 2, `DOOR-WAITS`), one that could not read or check all of it where no person's answer ends that (`door_unchecked`, exit 3, `DOOR-UNCHECKED`: a step the app did not make, a change it could not read as a whole, a judgement that failed), or anything else, an older app without the script included (`door_unavailable`), installs nothing and starts nothing new. The owner answers in the app (the daily question about work before main); the next pass asks again.
- **While the app is busy:** it waits (`busy`). The wait counts from the first commit it waited for, also when `main` moves on meanwhile to a commit that contains it; an outcome that is not about the app or CI (for example `policy_off` or `needs_person`) ends the wait, and the next one starts afresh. After 60 minutes busy it asks the app to start nothing new (`quiescing`): no plan or planning job, new or resumed session, check of finished work, merge, scheduled job (except the updater's notices), playbook run or owners' review, or workflow step starts; what runs finishes. A person can still write to an agent or ask an owner, and the updater waits for that turn or consult too. One-shot investigations are not stopped and not seen. Sessions queued for a merge stay queued and do not count as busy. After 90 more minutes it gives up and lets the app work again for 3 hours.
- **The app is idle (minute 0 of the update):** free disk is checked, the app is asked to start nothing new for the update's length, and the checkout moves to the commit.
- **Minutes 0 to about 10:** `docker build` of the new image under a temporary tag. The old app keeps serving.
- **About 10:** the database is backed up inside the app container (SQLite's backup), and the copy is opened and checked. The app is asked once more whether anything runs (a turn a person started, or work that began before the request and still runs); if so, the checkout goes back, the update stops before the switch and waits again (`quiescing`, and `gave_up_waiting` 150 minutes after it first found the app busy). That is not a failure of the commit.
- **About 10, for about a minute:** the app container is replaced with the new image. **In a normal update this is the only time the app is away**, while the new version starts and upgrades the data. The agent host keeps running, so agents are not touched.
- **About 11 to 18:** checks: running, the login page on `127.0.0.1`, the data version, a scheduler job that ran after the start (up to 7 minutes), the agent host, the token isolation check and the network check.
- **Only if the agent host's code changed:** it is drained (with no turn running, this is quick; it waits up to 12 hours for a turn rather than cut it off), replaced and resumed, then the network check runs again. Turns pause and resume, as in `AGENT_HOST.md`, "Updating the host". The drain does not ask the app first; a turn that a person started during the checks is paused at its end and resumed.
- **About 18 to 28:** probation: the same container must keep running without a restart, and the login page must answer.
- **About 28:** recorded as deployed; `recursive-factory:local` points to the new image; old images and backups are pruned (copies of failed versions are kept and counted); the app may start new work again (`up_to_date`).

**How long the app is away:** about one minute, while the new app container starts and upgrades the data. Agents keep working in the agent host meanwhile. From the request to start nothing new until the end of the watch (about 28 minutes, longer while the app was busy) no new work starts. When the agent host is replaced, each running turn pauses at its end for the time the replace takes (seconds to a minute).

## When something fails

Any failed check goes back: the newer version holds new tasks in every project, the app stops (if it does not stop, the database is left alone and updates stop), the checkout goes back to the earlier commit, the database goes back to the backup **only if its data version changed** (what the newer version wrote is kept as `backups/failed-<time>-<commit>.sqlite` in the data volume, and never deleted by the updater), the earlier image writes the holds into the database, the earlier app starts with new tasks held, the earlier agent host comes back if the new one may have replaced it, and the network check runs again. If the database cannot be put back, the earlier image's own script does not hold new tasks in every project (it must end with 0 and print `HOLD-ALL-OK`; a script older than `--hold-all` prints nothing and is refused; it is tried twice unless it ended with 2, a plan still being written), or the earlier version does not start, the newer version starts again with its holds written first, so that one of them runs, and updates stop. For the newer version an end with 2 counts too, since the projects' own holds are written first and it honours them. If its holds cannot be written or it does not start either, no version runs: the pass reports `nothing_running` and fails, a critical desktop notice "Recursive Factory is not running" appears on this account's desktop (`notify-send`, at most one an hour, while a desktop session runs), `systemctl --user status recursive-factory-updater` shows it failed with the reason in the journal, and later passes start nothing until a person deploys by hand. The page lists the update with its reason, and one notice says what happened and what to do. The commit is never tried again by itself. A cut at any step (crash, restart, power cut) is finished or undone by the next pass.

The page, the notices and the desktop notice are written for a person who does not program: each says what happened, what it means for them and what to do, with no command, file or commit id, and for anything only the operator can do they say "tell the person who looks after the server" (`UPDATER_MESSAGES`, `components/parallel-sessions-panel.tsx`; `lib/host-updater/notices.ts`). This table is for that person.

| Message on the page (outcome) | What the operator does |
|---|---|
| The last update did not work, so the server went back … (`rolled_back`) | Read the notice. Check the step of every switch (below: `main` equals `rf/integration` in every project). New tasks are held in every project: release the hold on the Autonomy page once you have looked. If the database was put back, records written by the newer version are only in the saved copy. A newer commit on `main` is tried by itself. |
| Three updates in a row did not work … (`stopped_after_failures`) | Find out why, then `recursive-factory-updater --clear-failures`. While it is stopped this outcome is shown whatever runs, also after a deploy by hand. After a failed rollback, first check that the app runs and which version (`docker compose ps`), deploy by hand if needed, then `--record-deployed`. |
| … no version of the app was running … (`nothing_running`; also a desktop notice "Recursive Factory is not running", at most hourly) | Deploy by hand (above), then `--record-deployed`. The updater starts nothing by itself. |
| … changes how the server itself runs … (`needs_person`) | Read the change: `git -C ~/rf-deploy diff <recorded>..<commit> -- 'docker-compose*.yml' 'compose*.yml' 'Dockerfile*' .dockerignore '.env*' '*/.env*' scripts .github .data`, and `git -C ~/rf-deploy diff --raw <recorded>..<commit> \| grep -E ' (120000\|160000) '` for links and submodules. A link or anything tracked under `.data` should be refused. If you accept it: `recursive-factory-updater --accept <commit>`. Even then nothing starts while a mounted folder is a link or others can write it (`unsafe_mounts`). |
| A new version holds work that waits for your answer … (`door_waiting`) | Nothing on the server: the owner answers the open question about work before main in the app. The log says what the door named. |
| The app could not check all of a new version … (`door_unchecked`) | Nothing if it passes. If it lasts a day (the app then also raises a notice on the factory's project, `lib/host-updater/notices.ts`): the log says what the door named (a step the app did not make, or a change it could not read); an owner or the administrator looks at that work in the app. |
| The server could not ask the app whether the new version may go live … (`door_unavailable`) | Nothing if it passes; it asks again every 5 minutes. If it lasts: is the app running and does its image have `dist/host-update-door.js` (versions before this one do not)? Run `docker compose exec -T app node dist/host-update-door.js <project> <recorded> <commit>` from `~/rf-deploy` with the project name set, and read what it prints. |
| Someone is updating the live app by hand … (`hand_deploy_running`) | Nothing: the updater waits until the deploy lock is free. If it stays, find the process that holds `DATA_DIR/deploy.lock` (`fuser`). |
| Someone changed the live app by hand … (`hand_deploy_seen`) | `--record-deployed <commit>` after making the checkout match. |
| The published code no longer contains the version that runs … (`main_rewritten`) | Someone rewrote `main`. Decide by hand; the updater never goes back by itself. |
| The tests on GitHub failed … (`ci_failed`), waits for its tests (`ci_waiting`) | Nothing; a newer commit is tried by itself. |
| The server could not reach GitHub … (`github_unreachable`) | Nothing; it tries again. |
| The server's disk is too full … (`disk_low`) | Free space. The updater prunes only its own images and backups. |
| The server could not check the app or itself … (`check_failed`) | Read the log. Every pass that stops on an error says so there ("the pass stopped early"). |
| The server keeps N copies of the app's data from failed updates (M MB) … | They can hold records no other copy has. Keep them until you have looked; delete them in the data volume's `backups` folder when you decide to. |
| The server has not reported on updates since … | `systemctl --user status recursive-factory-updater.timer`, then the log. |

## Every switch of versions: main equals rf/integration

Every switch of the live app from one version to another, back or forward, by the updater or by hand, has one more step: in every project, `main` equals `rf/integration` (the operator's decision of 2026-12-27). An earlier version records its merges for the door to main in a way a later one only partly reads: a later version's change log names such a merge, where the session's own record names it, as "merged by an earlier version of the app, which wrote no entry" (`lib/records/entry.ts`), but the door to main (`mayGoToMain`, `lib/must-ask/main-door.ts`) judges every step since `main` by the records of the running version. With `main` equal to `rf/integration` at the switch, no step that one version combined waits before `main` to be judged by the other.

- **Before going forward by hand, and before switching the updater on:** check that `main` on GitHub and `rf/integration` of each project name the same commit. Where they differ, wait until the app's own move of `main` (or the owner's answer to the day's question about work before main) has caught `main` up, and switch only then.
- **On the updater's way back and forward:** the updater cannot read the projects' branches, so it checks nothing. It writes the step in its log at the switch ("going back from … to …: step of every switch: …" when it starts going back, and "went forward from … to …: step of every switch: …" when an update is recorded as deployed). The operator reads it there and checks the step by hand. While they differ, the door judges the steps the other version combined by the running version's records, and a step it cannot match to them keeps `main` where it is.
- **After going back to a version that does not move `main` by itself** (one without `lib/auto-update/main-move.ts`, such as fd35454b, the live version on 2026-12-27): nothing moves `main` while it runs, so the operator moves `main` by hand, a plain fast-forward to `rf/integration` once its tests on GitHub passed, and the day's question about work before main is not asked either.
- **A person who does not program** does nothing here; the notices tell them to tell the person who looks after the server.

## How to stop it

- On the page: **Deploying: Ask me** on the factory's Autonomy page. The next pass does nothing (`policy_off`).
- On the server: `recursive-factory-updater --off` (and `--on` again). It takes no lock, so it works while a pass runs; an update that already runs finishes or is undone first.
- Entirely: `systemctl --user disable --now recursive-factory-updater.timer`.

A deploy by hand while it is installed: run it with the deploy lock (`scripts/deploy-web.sh` and `scripts/deploy-agent-host.sh` take it themselves: `RF_DEPLOY_LOCK`, or `.data/deploy.lock` of their checkout), or wrap another command in `flock -n <DATA_DIR>/deploy.lock <command>`. Then `--record-deployed`.

## Log and files

- Log: `<STATE_DIR>/updater.log` (commits, outcomes, steps, why a pass stopped; rotated at 5 MB). The build's output is in `last-build.log`, the network check's in `last-network-check.log`.
- `<STATE_DIR>/phase`: the update in progress; the next pass finishes or undoes it. Do not edit it.
- `<STATE_DIR>/deployed`, `previous`, `failed`, `failures`, `accepted`, `history.json`.
- For the app (read-only mount): `<DATA_DIR>/updater-status/status.json` (with the count and size of saved copies), `history.json` and, while it waits for the app, `quiesce.json`.
- It refuses to run as root, and refuses a config file, state folder, checkout, `DATA_DIR` or status folder that others can write.
- Children run with an empty environment, without the caller's Docker or git settings. It never opens `.env`; `docker compose` reads it.

## After an update of the updater

The installed copy never updates itself. A commit that changes `scripts/host-updater.sh` waits for your `--accept`; after it is deployed, install the copy again (the `install -m 700` line above).
