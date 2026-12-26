# Host updater

A script on the server that brings the server to the newest commit of `main` that passed GitHub CI, by itself, when the app is idle, and goes back to the earlier version when the new one fails a check. Why and what it may do: `decisions/0061-unattended-updates.md`. The project page of the factory's own project shows what it did under **Server Updates**.

It runs as the **operator's account** (in the `docker` group, no sudo), from a copy installed outside every checkout, on a systemd user timer every 5 minutes. No root is needed, and no session or agent installs or runs it.

## Before you install

1. Deploy this version once by hand (`AGENT_HOST.md`, "Deploys without an outage"). The running app must hold `scripts/host-updater-state.mjs` with format 2, `dist/hold-for-rollback.js --hold-all` and the quiesce request (`lib/host-updater/quiesce.ts`).
2. The server needs `bash`, `git`, `flock`, `timeout`, `python3`, `curl`, `df`, systemd with user services, and Docker with the compose plugin.
3. On the Autonomy page of the factory's project, set **Deploying** to Automatically. **Merging to the main branch** set to Automatically lets the app move `main` itself (`lib/auto-update/main-move.ts`); the updater works without it, but then `main` only moves by hand.
4. If a root timer of the earlier report-only updater is installed, remove it: `systemctl disable --now recursive-factory-updater.timer` as root. The new one needs no root.

## Install (once, as the operator's account)

A dedicated deploy checkout: the updater checks out commits there (detached), so it must not be a checkout anyone works in. Compose's project directory becomes this folder: the app's logs then go to `<checkout>/.data/logs` and its status folder to `<checkout>/.data/updater-status`. The named volumes (database, code, homes) carry over as long as `COMPOSE_PROJECT` is the name `docker compose ls` shows today.

```bash
loginctl enable-linger "$USER"     # the timer runs without a login; no password is asked on this server
git clone https://github.com/<owner>/<repository>.git ~/rf-deploy
git -C ~/rf-deploy checkout --detach <the commit that runs now>
install -m 600 <the checkout deployed today>/.env ~/rf-deploy/.env   # the same .env as today, unchanged
chmod go-w ~/rf-deploy ~/rf-deploy/.git
install -d -m 700 ~/.local/lib/recursive-factory ~/.config/recursive-factory
install -m 700 ~/rf-deploy/scripts/host-updater.sh ~/.local/lib/recursive-factory/recursive-factory-updater
install -m 600 /dev/null ~/.config/recursive-factory/updater.conf
```

`~/.config/recursive-factory/updater.conf` holds `KEY=VALUE` lines (no quotes, no spaces around `=`; `#` starts a comment line). It is read, never run.

| Key | Meaning | Default |
|---|---|---|
| `DEPLOY_CHECKOUT` | absolute path of the deploy checkout | required |
| `COMPOSE_PROJECT` | the compose project name, as `docker compose ls` shows it | required |
| `GITHUB_REPO` | `owner/name` on GitHub, for the CI results (read without a credential: the repository is public) | required |
| `HOST_PORT` | the app's port (`RF_HOST_PORT` in `.env`); the login page is checked on `127.0.0.1` there | required |
| `BRANCH` | the branch the server deploys from | `main` |
| `REMOTE_URL` | where `main` is fetched from, without a credential | `https://github.com/<GITHUB_REPO>.git` |
| `FACTORY_PROJECT_ID` | the factory's own project | `p-recursive-factory` |
| `STATE_DIR` | lock, log, phase file, history and the recorded version | `~/.local/state/recursive-factory-updater` |
| `MIN_FREE_GB` | free space needed in Docker's folder and the state folder | `15` |
| `QUIESCE_AFTER_MINUTES`, `QUIESCE_LIMIT_MINUTES`, `COOLDOWN_MINUTES` | busy this long before the app is asked to start nothing new; how long that lasts; the pause after giving up | `60`, `90`, `180` |
| `WATCH_MINUTES` | probation after the checks | `10` |
| `BUILD_TIMEOUT_MINUTES` | the image build's limit | `45` |
| `MAX_FAILURES` | failed updates in a row before it stops | `3` |

`~/.config/systemd/user/recursive-factory-updater.service`:

```ini
[Unit]
Description=Recursive Factory host updater

[Service]
Type=oneshot
ExecStart=%h/.local/lib/recursive-factory/recursive-factory-updater
TimeoutStartSec=6h
```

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

```bash
systemctl --user daemon-reload
~/.local/lib/recursive-factory/recursive-factory-updater --record-deployed <the commit that runs now>
systemctl --user enable --now recursive-factory-updater.timer
```

`--record-deployed` checks that the checkout is clean and at that commit, and records the running app and agent-host images. **Run it after every deploy by hand**; until then the updater does nothing ("changed by hand").

## A normal update, minute by minute

The timer looks every 5 minutes. When `main` has a newer commit:

- **Minute 0 to CI:** the commit waits until every CI run on it has passed (`ci_waiting`). The updater reads the results from GitHub without a credential.
- **While the app is busy:** it waits (`busy`). After 60 minutes busy it asks the app to start nothing new (`quiescing`): no plan, new session, resumed session or new check of finished work starts; what runs finishes, and merges, reviews, scheduled jobs and a person's message to an agent still go on. After 90 more minutes it gives up and lets the app work again for 3 hours.
- **The app is idle (minute 0 of the update):** free disk is checked, the app is asked to start nothing new for the update's length, and the checkout moves to the commit.
- **Minutes 0 to about 10:** `docker build` of the new image under a temporary tag. The old app keeps serving.
- **About 10:** the database is backed up inside the app container (SQLite's backup), and the copy is opened and checked. The app is asked once more whether anything runs (a merge, a review, a job or a turn that started during the build); if so, the update stops before the switch and waits again (`quiescing`, and `gave_up_waiting` after 150 minutes).
- **About 10, for about a minute:** the app container is replaced with the new image. **In a normal update this is the only time the app is away**, while the new version starts and upgrades the data. The agent host keeps running, so agents are not touched.
- **About 11 to 18:** checks: running, the login page on `127.0.0.1`, the data version, a scheduler job that ran after the start (up to 7 minutes), the agent host, the token isolation check and the network check.
- **Only if the agent host's code changed:** it is drained (with no turn running, this is quick; it waits up to 12 hours for a turn rather than cut it off), replaced and resumed. Turns pause and resume, as in `AGENT_HOST.md`, "Updating the host".
- **About 18 to 28:** probation: the same container must keep running without a restart, and the login page must answer.
- **About 28:** recorded as deployed; `recursive-factory:local` points to the new image; old images and backups are pruned; the app may start new work again (`up_to_date`).

## When something fails

Any failed check goes back: the newer version holds new tasks in every project, the app stops (if it does not stop, the database is left alone and updates stop), the checkout goes back to the earlier commit, the database goes back to the backup **only if its data version changed** (what the newer version wrote is kept as `backups/failed-<time>-<commit>.sqlite` in the data volume), the earlier image starts and holds new tasks again, the earlier agent host comes back if the new one may have replaced it, and the network check runs again. If the database cannot be put back or the earlier version does not start, the newer version starts again with new tasks held, so that one of them runs, and updates stop; if that fails too, the app stays away until a person deploys by hand. The page lists the update with its reason, and one notice says what happened and what to do. The commit is never tried again by itself.

| Message (outcome) | What to do |
|---|---|
| The last update failed … (`rolled_back`) | Read the notice. New tasks are held in every project: release the hold on the Autonomy page once you have looked. If the database was put back, records written by the newer version are only in the saved copy. A newer commit on `main` is tried by itself. |
| Automatic updates stopped after three failed updates (`stopped_after_failures`) | Find out why, then `recursive-factory-updater --clear-failures`. After a failed rollback, first check that the app runs and which version (`docker compose ps`), deploy by hand if needed, then `--record-deployed`. |
| … changes files that run on the server itself (`needs_person`) | Read the change (`git -C <checkout> diff <recorded>..<commit> -- docker-compose.yml Dockerfile .dockerignore scripts .github .data`). Anything tracked under `.data` should be refused: it can replace a folder compose mounts. If you accept it: `recursive-factory-updater --accept <commit>`. Even then nothing starts while a mounted folder is a link (`unsafe_mounts`). |
| The running version was changed by hand (`hand_deploy_seen`) | `--record-deployed <commit>` after making the checkout match. |
| main no longer contains the running version (`main_rewritten`) | Someone rewrote `main`. Decide by hand; the updater never goes back by itself. |
| GitHub CI did not pass (`ci_failed`), waits for CI (`ci_waiting`) | Nothing; a newer commit is tried by itself. |
| could not reach GitHub (`github_unreachable`) | Nothing; it tries again. |
| Not enough free disk space (`disk_low`) | Free space. The updater prunes only its own images and backups. |
| could not check (`check_failed`) | Read the log. |
| has not reported since … | `systemctl --user status recursive-factory-updater.timer`, then the log. |

## How to stop it

- On the page: **Deploying: Ask me** on the factory's Autonomy page. The next pass does nothing (`policy_off`).
- On the server: `recursive-factory-updater --off` (and `--on` again). An update that already runs finishes or is undone first.
- Entirely: `systemctl --user disable --now recursive-factory-updater.timer`.

A deploy by hand while it is installed: run it with the deploy lock, from the deploy checkout (`scripts/deploy-web.sh` and `scripts/deploy-agent-host.sh` take it themselves), or wrap another command in `flock -n <checkout>/.data/deploy.lock <command>`. Then `--record-deployed`.

## Log and files

- Log: `<STATE_DIR>/updater.log` (commits, outcomes, steps, why a pass stopped; rotated at 5 MB). The build's output is in `last-build.log`, the network check's in `last-network-check.log`.
- `<STATE_DIR>/phase`: the update in progress; the next pass finishes or undoes it. Do not edit it.
- `<STATE_DIR>/deployed`, `previous`, `failed`, `failures`, `accepted`, `history.json`.
- For the app (read-only mount): `<checkout>/.data/updater-status/status.json`, `history.json` and, while it waits for the app, `quiesce.json`.
- It refuses to run as root, and refuses a config file, state folder, checkout or status folder that others can write.
- Children run with an empty environment, without the caller's Docker or git settings. It never opens `.env`; `docker compose` reads it.

## After an update of the updater

The installed copy never updates itself. A commit that changes `scripts/host-updater.sh` waits for your `--accept`; after it is deployed, install the copy again (the `install -m 700` line above).
