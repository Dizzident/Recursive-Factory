# Host updater (report only)

A script on the server that looks, every 15 minutes, whether a newer version waits to be deployed, and tells the app. The project page of the factory's own project shows what it found under **Server Updates**.

It **only reports**. It never builds, fetches, backs up, deploys or moves a branch: you deploy by hand, as before. Deploying or moving `main` without a person has not been accepted (`decisions/0035-host-updater-report-only.md`).

Run it as root on the server. The **operator** installs it; no session or agent does.

## Before you install

1. Deploy the web app once with this version (`scripts/deploy-web.sh`). The running app must hold `scripts/host-updater-state.mjs` and mount `./.data/updater-status`.
2. The server needs `bash`, `git`, `flock`, `timeout`, `setpriv`, `setsid`, `getent`, `keyctl` (the `keyutils` package on Debian) and Docker with the compose plugin installed for the whole system. A plugin that lives only in a user's `~/.docker` is not found, because the script gives docker an empty configuration folder.
3. The deploy checkout and its `.git` folder must not be writable by group or others (`chmod go-w <checkout> <checkout>/.git`), and `git status` must be clean.
4. The deploy checkout must belong to an account that is not root, has a primary group other than group 0 and can reach the checkout's path. git runs as that account, so that account must be able to read everything `git status` looks at.

**Only the operator's account and root should be able to write the deploy checkout.** git runs there as the checkout's owner, with that account's primary group, no other groups, no new privileges, no controlling terminal and none of the caller's open files, working folder or session keyring, and it runs what the checkout's own `.git/config` names (a content filter, for example). The script turns hooks and fsmonitor off and checks the write bits of the two folders; it does not check the files inside or access control lists.

The script does not check that the owner is the operator's account: any account that is not root and has a primary group other than 0 is accepted, so the operator has to set the owner correctly. A checkout owned by root is refused, and so is an owner with no account or with group 0 as its primary group. A pass cannot check when git cannot read something or prints any warning from `git status`, or when `.git` belongs to another account than the checkout. Files that root left in the checkout (after `sudo git pull`, for example) can cause this: give them back to the owner (`chown -R <owner> <checkout>/.git`, and the same for the files concerned).

## Install

Copy the script out of the checkout, so that a change in the checkout does not change what root runs:

```bash
install -m 700 -o root -g root scripts/host-updater.sh /usr/local/sbin/recursive-factory-updater
install -d -m 700 -o root -g root /etc/recursive-factory
install -m 600 -o root -g root /dev/null /etc/recursive-factory/host-updater.conf
```

`/etc/recursive-factory/host-updater.conf` holds `KEY=VALUE` lines (no quotes, no spaces around `=`; `#` starts a comment line). It is read, never run.

| Key | Meaning | Default |
|---|---|---|
| `DEPLOY_CHECKOUT` | absolute path of the checkout you deploy from (letters, digits, `.`, `_`, `-`, `/`) | required |
| `COMPOSE_PROJECT` | the compose project name, as `docker compose ls` shows it | required |
| `BRANCH` | the branch the server deploys from | `main` |
| `FACTORY_PROJECT_ID` | the factory's own project | `p-recursive-factory` |
| `STATE_DIR` | lock, log and the recorded commit | `/var/lib/recursive-factory-updater` |

Then record the commit that is running now. Until you do, every pass reports that it does not know which version is running and looks no further.

```bash
/usr/local/sbin/recursive-factory-updater --record-deployed <commit>
```

**Run this after every deploy by hand.** The updater cannot see what is running; it trusts this record.

### Timer

`/etc/systemd/system/recursive-factory-updater.service`:

```ini
[Unit]
Description=Recursive Factory host updater (report only)
After=docker.service

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/recursive-factory-updater
```

`/etc/systemd/system/recursive-factory-updater.timer`:

```ini
[Unit]
Description=Recursive Factory host updater every 15 minutes

[Timer]
OnCalendar=*:0/15
RandomizedDelaySec=30

[Install]
WantedBy=timers.target
```

```bash
systemctl daemon-reload
systemctl enable --now recursive-factory-updater.timer
```

With cron instead, one line in root's crontab: `*/15 * * * * /usr/local/sbin/recursive-factory-updater`.

## What the page says, and what to do

| Message | What to do |
|---|---|
| No new version on the server. | Nothing to deploy from the server's branch. Work that is on the integration branch but not merged into that branch is not reported, also when the server has already fetched it. |
| Skipped for now: the app is busy. … | Nothing. If it stays for hours, see "Busy for a long time". |
| Waiting: the integration branch needs attention. … | Answer what "Integration branch" on the same page asks. |
| Waiting: the updater does not know which version is running. … | Run `--record-deployed <commit>`. |
| A newer version is waiting. … | Deploy by hand (`AGENT_HOST.md`, "Deploys without an outage"), then `--record-deployed`. The branch differs from the recorded commit: after you go back to an older commit, it says this too. |
| The integration branch has work the server does not have yet, … | Bring the branch to the server as you do today, then deploy and `--record-deployed`. |
| The updater could not check the app or the server, … | Read the log. |
| The updater has not reported since … | Check the timer (`systemctl status recursive-factory-updater.timer`), then the log. |
| The updater status could not be read. … | Look at `<checkout>/.data/updater-status/status.json` and reinstall the script. |

On the factory's own project, no "Server Updates" block means the app sees no report file: none has been written, or the folder is not mounted. Other projects never show it.

### Busy for a long time

The log line `busy=…` names why, also for the integration message. The kinds are listed in `architecture/flows.md`, "Host updater". Some last until somebody acts: a workflow step that waits for an answer, a session started but never heard from, and a task left marked as being planned.

## Log and files

- Log: `<STATE_DIR>/updater.log`, readable by root only. It holds step names, commits, outcomes, exit codes and why a pass stopped. It is not rotated: add a `logrotate` rule if you want one.
- To see why a step failed, run that step's command by hand: the script discards what commands print. Exit code 124 means the step ran out of time.
- Report: `<checkout>/.data/updater-status/status.json`, mounted read-only into the app.
- The script itself never opens `.env`; `docker compose` reads it, as for every compose command.
- It refuses to run, and writes no report, when the config file, the state folder, the checkout or the status folder can be written by others, or the checkout's owner is one git may not run as (above). The page then shows the last report, and after 45 minutes that nothing has arrived.
- If the report cannot be saved (a full disk, say), the pass fails and the log says so.

## After an update of the updater

The installed copy does not update itself, while the state helper runs from the app's image. After deploying a version that changes `scripts/host-updater.sh` or `scripts/host-updater-state.mjs`, install the script again. If the two differ in the form of the answer or in the busy kinds it can name, the pass says "could not check"; an older helper that only checks less is not noticed.
