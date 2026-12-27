# Agent host

Not part of `SPEC.md`. Plan section 29. Branch `rf/agent-host`.

## Why

The agents' conversations used to be Claude CLI processes owned by the Next.js server: every restart or deploy of the
web app killed every running agent (section 27 then resumed them, so a restart was a pause). The **agent host** is a
separate, long-lived process that owns those CLI processes. The web app is a client of it:

- restarting or redeploying the **web app** does not touch a conversation at all;
- updating the **host** itself is a controlled pause and resume (`claude --resume`), not a kill.

```
 browser ──SSE──▶  app container (Next.js, root)          agent-host container (node, root)
                     │  HostSessionLink / HostClient        │  AgentHost
                     │  runtime recorder (DB, cost, turns)  │  ClaudeSessionManager ──spawn as project user──▶ claude
                     └────── JSON lines over /run/agent-host.sock (0600 root) ──────┘
                           shared volumes: data, code, homes, run
```

## What owns what

| | Agent host | Web app |
|---|---|---|
| Claude CLI processes (stdin/stdout) | yes, as the project's Unix user, in the session's worktree | no |
| Conversation log (`events.ndjson`, `stdout.ndjson`, `stdin.ndjson` under `<data>/runtime-sessions/<id>/`) | writes it; every event has a monotonically increasing offset (its line number in `events.ndjson`) | reads it (replay) through the host |
| State (starting, running, idle, paused, exited), Claude session id, cumulative cost | tracks it, persists it in `<data>/agent-host/state.json` | mirrors it in `claude_runtime_sessions` (`host_owned`, `host_state`, `paused_at`) |
| Database, app secrets, GitHub tokens, logs of the app | **none** (no `RF_DB_PATH`, `SESSION_SECRET`, `APP_ENCRYPTION_KEY`, GitHub credentials) | yes |
| Session status, turn state, cost ledger, autopilot | no | yes: the *runtime recorder* applies the host's events to the database |
| Pause set during an update | yes (state file) | resumes it (`lib/agent-host/reconcile.ts`) |

The host does not use the SQLite database at all. It writes files; the app turns the host's events into database
records. This keeps one writer per store and avoids sharing SQLite WAL files between containers.

### The app's cursor

Each runtime session row has `host_last_offset`: how many of the host's events for that conversation the app has
processed. A `HostSessionLink` (`lib/agent-host/session-link.ts`) subscribes from that cursor, hands each event to the
runtime recorder and advances the cursor. After a web restart a new link continues from the stored cursor, so nothing
the host did meanwhile is missed (processing is at-least-once and idempotent: the cost ledger entry is updated in place,
turn state follows the last event).

## Processes and environment

The host runs as root in its own compose service (`agent-host`, same image): `node dist/agent-host.js`. The image build
bundles `scripts/agent-host.mjs` with the `lib/` code it uses (`npm run build:agent-host`,
`scripts/build-agent-host.mjs`; npm packages stay external and load from `node_modules`), so the host shares
`ClaudeSessionManager`, `runtime-session-log` and `withProjectEnv` with the app instead of duplicating them. A change to
that code reaches the host only after the bundle is rebuilt and the host is redeployed.

- **Same environment rules as before.** The host builds each conversation's environment with `withProjectEnv`: no
  `SESSION_SECRET`, `APP_ENCRYPTION_KEY`, `GITHUB_*`, `NODE_ENV`, `npm_*` or `RF_*`. The host container does not even
  receive them.
- **Credentials travel per request.** The app sends only Claude credentials (`CLAUDE_CODE_OAUTH_TOKEN`,
  `ANTHROPIC_*`) in `start`/`resume`, filtered by `credentialEnvOnly`; the host never writes them to its state file or
  logs. A project's own stored login is read from its home directory (the homes volume is shared).
- **Project Unix users** are created where processes are spawned (`ensureProjectUnixIdentity`, deterministic uid), in
  the host container as in the app container.
- **Working directory and log folder are checked**: `cwd` must be inside the source code root, `snapshotDir` inside
  `<data>/runtime-sessions`.
- **Closing the app never signals the host's children.** The app owns no Claude process. The only thing that stops a
  conversation is an explicit `stop` (Mark Completed / failed, the 30-minute idle expiry) or `pause`.

## Protocol (version 1)

`lib/agent-host/protocol.ts`. JSON lines (one object per line, max 8 MiB) over the Unix socket. Every frame carries
`v` (the protocol version) and `id`.

`HostInfo.features` lists what a host can do beyond the first version without a new protocol number. `model`: it passes
`options.model` and `options.effort` to the CLI. The app asks for it before each start; without it, a session that has a
model or effort set is not started and waits (`HostOutdated`, `lib/agent-host/client.ts`): no failure is counted, and other work on the host
goes on. Update the host to end the wait.

```
request   { "v":1, "id":"…", "op":"send", "runtimeSessionId":"…", "text":"…" }
response  { "v":1, "id":"…", "ok":true, "result":{…} }  |  { …, "ok":false, "error":{ "code":"not_found", "message":"…", "hostProtocol":1 } }
push      { "v":1, "id":"<subscribe id>", "push":"event", "offset":12, "at":"…", "event":{…} }
          { …, "push":"state", "state":{…} }   { …, "push":"end", "reason":"…" }
```

| op | what it does |
|---|---|
| `hello` | host info: protocol, version (`package.json` version `+RF_BUILD_ID`), boot id, pid, start time, uptime, draining, conversation counts |
| `start` | start (or restart) a conversation's process: runtime session id, app session id, project, cwd, log folder, spawn options, optional first message (`messageKind` `execution` or `continuation`), credentials |
| `send` | a message into the running conversation (echoed to the log as a `user_message` event) |
| `permission` | answer a tool permission request |
| `interrupt` | ask the CLI to stop the current turn (a `control_request` interrupt; the process keeps running) |
| `stop` | end the process (state `exited`) |
| `pause` | wait for the end of the current turn (interrupt after `timeoutMs`), record the Claude session id, stop the process (state `paused`) |
| `resume` | `claude --resume <id>` in the same worktree, with only a short continuation message |
| `status` | host info and the state of one or all conversations |
| `subscribe` | replay the log from `fromOffset`, then push live events and state changes on the same connection |
| `unsubscribe` | end a subscription |
| `drain` / `undrain` | refuse new work and pause every conversation with a turn running / cancel that |
| `remove_temp` | delete the temp folders of a conversation that is not running or paused: runtime session id and project id, never a path |

Errors have a `code` (`not_found`, `already_running`, `not_running`, `draining`, `execution_prompt_refused`,
`pause_failed`, `invalid_request`, `protocol_mismatch`, …); the client maps them to `HostRequestError`.

### Versioning

- Bump `PROTOCOL_VERSION` for any change an older peer would misread. Additive changes that old peers ignore (a new
  optional field, a new event type the UI treats as unknown) need no bump.
- The peers do not negotiate down: a frame with another `v` is refused. The host answers with a `protocol_mismatch`
  error carrying its own version and closes the connection; the client raises `ProtocolMismatch` (not
  `HostUnreachable`), the stream shows "Agent host needs an update", health reports `protocol_mismatch`.
- Deploy order for an incompatible change: drain and update the host first (it only talks to its own version after
  the update), then the app; with a bump both must be deployed together (`deploy-agent-host.sh` then `deploy-web.sh`).

### Replay and offsets

The log is the truth. `subscribe(fromOffset)` pushes the events from the offset in pages of 500, waiting for the socket
to drain between pages. When the cursor reaches the end of the log it pushes the state and registers the subscriber in
the same synchronous step, so no event falls between replay and live tail. An unsubscribe or a closed connection stops a
replay. Offsets never go backwards, also across pause/resume and across a host restart (the host recounts the log on
start).

#### The offset index

`events.idx` next to `events.ndjson` holds one 8-byte start offset per event (a non-empty line), so a replay reads only
the bytes it needs and the count is the file size / 8 (`lib/claude/event-log-index.ts`). Both are root-only (0600 in the
0700 session folder). The index holds offsets only, is used only with the log of its own folder and is never sent
anywhere. It is derived data, so deleting it is safe:

- the whole index is compared with a scan of the log the first time a host process uses a folder, and again when either
  file changed other than by the host's own append;
- before an append the last indexed line must end at the end of the log, and on a read every entry of the range must
  start a line and bound exactly one complete line;
- any difference rebuilds it (temporary file, then rename) before events are returned; conversations from before the
  index get one the same way;
- a torn last line (a crash mid-write) is ended with a newline and reported as an unreadable event;
- when the index cannot be written it is dropped and reads scan the log.

The logger scope is `claude.event-log-index`: ids and offsets, never event contents.

The stream route (`/api/claude/stream`) turns this into SSE: each event frame has `id: <offset>`; a browser reconnecting
sends `Last-Event-ID` and continues after it (or `?from=`). A fresh page load asks for `?tail=1000`: the route takes the
log's length from `status`, subscribes from there and first sends a `history` frame (start offset, Claude session id,
total cost, auth mode label) on a heartbeat. "Load earlier messages" reconnects with a window 1000 events larger.
Without `tail` the replay starts at 0. The route's sign-in, project and session ownership checks come before any of
this. Replayed `exit` events are informational: only the frame with `final: true` ends the stream.

## Private temp folders

`lib/agent-host/temp-folders.ts`; decision `decisions/0054-private-temp-folders.md`. Each conversation's process gets
`TMPDIR` set to its own folder, `/run/rft/<16 random hex>` (mode 0700, the project's user). `/run/rft` is 0711 and the
host's own (root): project users pass through it and cannot list or change it. No compose volume is mounted at `/run`,
so the folders are in the agent host container's own layer and the web app cannot see them (read from
`docker-compose.yml`, not checked on a server). If the root is not as described, the record cannot be saved or the folder
cannot be made, the conversation starts without `TMPDIR` and the host logs a warning. Hosts before it-1015 made
32-character names; a recorded folder with such a name is still used and removed. The shorter name leaves more room for
Unix socket paths under `TMPDIR` (Linux allows about 107 characters), but a deeply nested or long-named socket can still
be too long.

The host records each folder in `state.json` before making it, and reuses it when the conversation starts or resumes
again. After each reconcile pass with a reachable host that is not draining, the app (`temp-cleanup.ts`) sends
`remove_temp` for a conversation the host reports `exited` whose app session's row says completed or failed. A row that
is missing or cannot be read keeps the folder, and the app logs it (a missing row once per folder per app process).
`status` lists the recorded folders by ids (`tempFolders`); a host without the
feature lists none, so an older host is never asked. The host refuses an unknown conversation, another project and a
running or paused conversation; it removes in the background, one removal per folder at a time. The contents are deleted
as the project's user (never uid or gid 0, which is refused); only the emptied folder is removed by the host itself, as
root, with a non-recursive `rmdir`. After a failure it waits 10 minutes.

After the host update, the operator checks that `/run/rft` in the agent host container is `drwx--x--x root` and that a
finished session's folder disappears.

## Socket security

The socket can start a process as any project user, so it is reachable by root only.

- The folder (`/srv/recursive-factory/run`, a named volume mounted in both containers) is `0700 root:root`; the socket
  is created under `umask 0177` and `chmod 0600`, owned by root.
- On start the host verifies the folder and socket modes and owner (`checkSocketPermissions`) and **refuses to start**
  when they are wrong. The entrypoint also keeps the folder at 0700 in both containers.
- Project users (and agents, which run as them) cannot traverse the folder, and could not connect to a 0600 socket
  anyway: connecting needs write permission on it. Agents also do not see `RF_*`, so they do not know where it is.
- The host publishes no TCP port. The app and the host are the only containers with the volume; agent processes run
  inside the host and app containers as unprivileged users.

Tested in `tests/agent-host-socket.test.ts`: folder 0700, socket 0600, owner, no group/other bits, detection of loosened
modes or a wrong owner, refusal to start with wrong permissions, stale socket removal, the real bundled entry point. The check
that a project user's connect fails with `EACCES` needs root (`it.skipIf(!root)`): it runs only when the suite runs as
root (for example `npm run docker:test`); elsewhere the mode and owner checks stand in for it.

## Network

`app` is on the compose `default` network and `agent-host` on its own, `agents` (`docker-compose.yml`): a normal bridge,
because the host needs Claude, npm and git. The two talk over the socket, so the host needs no network path to the app.
This reduces the agents' path to the app's login and does not close it (threat model Known gap 58).

`scripts/check-agent-host-network.sh` (operator; both deploy scripts run it) checks the running containers. A throwaway
container on the app's network must reach the app (the control, without which a blocked probe proves nothing). From
inside `agent-host`, the app's addresses, the host's Docker gateways on the published port and a non-loopback published
address must be blocked, and `registry.npmjs.org:443` must connect. Anything it cannot read or run is a failure.
One published address and port may connect: 10.67.67.251 port 3100, which the project owner accepted on 2026-12-25. It is fixed in
the script, not a setting. The last line of a check that passed says when this exception applied.

Rollout: run `deploy-agent-host.sh` **first**, then `deploy-web.sh`. The other way round the web deploy's network check
fails, because the old agent host is still on the app's network. This needs a running app with
`dist/agent-host-ctl.js` (see "Deploys without an outage").

## Pause, resume, drain

**pause(conversation)**: if a turn is running, wait for its `result` (up to `pauseTimeoutMs`, default 10 minutes, or the
request's `timeoutMs`); then send an interrupt and wait a grace period (15 s); then stop the process (SIGTERM, SIGKILL
after 5 s). New `send`s are refused meanwhile (`draining`). A conversation without a Claude session id (it never got its
`init`) cannot be resumed: pause fails with `pause_failed` and it becomes `exited`. Otherwise a `paused` notice event is
logged, the state is `paused` with `pausedAt` and `pauseReason` (`drain` or `manual`).

**resume(conversation)**: `claude --resume <claudeSessionId>` in the same worktree and sends a **short continuation
message** (`CONTINUATION_MESSAGE`: check `git status`, the branch and `git log`, continue the approved plan, do not redo
committed work). The execution prompt is never re-sent: the host refuses `start` with `messageKind: "execution"` for
any conversation that already has a Claude session id (`execution_prompt_refused`), and the app only builds the
execution prompt for a session with no conversation (`initialExecutionPrompt`, commit cc648bd).

**Cost** is the sum over all processes of the conversation (the CLI reports a total per process); the host rewrites
`totalCostUsd` of `result` events to the cumulative value, so the app's ledger entry stays correct across resumes.

### Updating the host (drain)

1. `drain`: the host stops accepting `start`/`resume`, pauses every conversation with a turn running at the end of that
   turn, in parallel (reason `drain`), writes the pause set to the state file and answers with what it paused and what
   failed. An idle conversation is left alone: its turn is over and it may wait for a person's answer. Once the app knows
   of the drain it starts no new check of finished work, for at most half an hour (`isHostDraining`,
   `lib/agent-host/backoff.ts`). It knows at once when it asked for the drain itself, and otherwise from its next pass
   over the host (every 15 s, later while the host cannot be reached). A check that is running already goes on, and when
   its work cannot be sent back because the host is away, a person is asked. A message for a paused conversation is
   refused with a reason, not reported as sent.
2. The host container is replaced (new image). The paused children were already stopped, idle ones end with the
   container; the pause set is on the data volume. A later message starts an idle one again with `claude --resume`.
3. The new host starts **not draining**, loads the state file (paused conversations stay paused; conversations that were
   running when a host crashed become `exited`, reason `host_restarted`).
4. The app's reconcile loop (`reconcileHost`, every 15 s and before each autopilot scan; or `resume-all` from the deploy
   script) resumes every conversation paused with reason `drain`, once (a pass in flight is shared, the host rejects a
   second resume), if its session is still executing. A session finished meanwhile is stopped instead of resumed, and so
   is a conversation whose turn ended by itself with success, once the app has recorded all of it: nothing was
   interrupted, so it is not told to continue (`finishedItsTurn`, `lib/agent-host/reconcile.ts`). A
   host that is still draining resumes nothing.

If the operator drains and walks away, nothing resumes until the host is replaced or the drain is cancelled
("Resume paused conversations" in the admin page, or `agent-host-ctl.mjs resume-all`, which also sends `undrain`).

`lib/agent-host/update.ts` has the orchestration functions (`drainAgentHost`, `resumeAfterUpdate`,
`getAgentHostHealth`); the admin page (System Settings) has the buttons "Update agent host (pause conversations)" and
"Resume paused conversations" (admin only, logged as request lifecycle, server actions `drainAgentHostAction` /
`resumeAgentHostAction`); `scripts/agent-host-ctl.mjs` is the CLI path for the deploy scripts.

The host cannot restart its own container (no Docker socket): the button pauses, the operator replaces. That is why the
deploy script exists.

## Paused conversations: alert and display

`lib/agent-host/paused.ts`, checked by every reconcile pass, also when the host is unreachable or speaks another protocol.

- A conversation paused for more than 5 minutes whose session is still executing raises one `warning` attention item
  per pause, naming the app session and runtime session and linking to the session page. It carries no conversation
  content or errors. An acknowledged or dismissed alert is not raised again for the same pause.
- Not raised for manual pauses (known only while the host answers), nor while a drain still has turns running.
- The item is `membersOnly`: only members of the project see it or can acknowledge or dismiss it, also among administrators.
- It closes itself (acknowledged, no user) once the conversation is no longer paused (`closeSystemAlert`, for reconcile
  only).
- The project and session pages show **Resuming** (host healthy and the pause not overdue, or just resumed and still
  starting) or **Paused** (host draining or unreachable, manual pause, or overdue).

## Deploys without an outage

Both scripts are run by the **operator** on the server, never by an agent (agents have no Docker access). The host updater (`HOST_UPDATER.md`) runs neither: it replaces the containers itself, in the same order (the app first, the agent host only when its bundle changed: drained, each turn paused at its end, then replaced and resumed), and both scripts take the same deploy lock (`.data/deploy.lock` of their checkout, or `RF_DEPLOY_LOCK`; the updater's is `DATA_DIR/deploy.lock`, see `HOST_UPDATER.md`) so that a deploy by hand never runs beside it. After a deploy by hand, record it: `recursive-factory-updater --record-deployed <commit>`.

**Both scripts** first run `scripts/check-deploy-commit.sh` (decision 0062): the checkout must be clean, with no changed or
new file, and at the commit `main` is at on GitHub now, read with `git ls-remote` from the checkout's `origin`. `main` moves
only through the door to main, so a deploy builds only what the owner's daily question let through. GitHub that cannot be read
stops the deploy. A rollback to an earlier commit of `main` names it: check that commit out and run the script with
`RF_DEPLOY_ROLLBACK=<its full id>`; it goes on only when that commit is on `main`'s history on GitHub (see also "Going back to
an earlier version"). A commit that was never on `main` is never deployed this way.

Then they run `scripts/exposure-guard.mjs`: a deploy that would open the app to more places than the owner approved stops before anything is built, and the app asks the owner (`decisions/0057-must-ask-by-effect.md`). It is given the very words the script then starts the containers with. It runs on the server and needs `node` there.

**Web only** — `scripts/deploy-web.sh`: build, `docker compose up -d --no-deps --force-recreate app`, wait for the port,
print the host status as the new app sees it. The host and every conversation keep running; the new app reconnects to
the socket, follows each conversation from its cursor, and browsers reconnect with `Last-Event-ID`. `RF_HOST_PORT`
behaviour is unchanged.

**Agent host** — `scripts/deploy-agent-host.sh`: build; check that the app container has the control tool;
`agent-host-ctl drain` (stops on failure, host untouched);
`up -d --no-deps --force-recreate agent-host`; `agent-host-ctl wait-ready`; `agent-host-ctl resume-all`; final status.
Each step has its own failure message with the recovery command; `DRAIN_TURN_TIMEOUT` (default 600 s per turn) and
`READY_TIMEOUT` (120 s) are tunable. If a step fails after the drain, the pause set is still on the data volume and the
app resumes it by itself once a host is up.

`agent-host-ctl.mjs`, bundled the same way, runs inside the app container (it needs the socket and the database):
`docker compose exec app node dist/agent-host-ctl.js status|drain|resume-all|wait-ready`.

Rollout of the change to bundled entry points: run `deploy-web.sh` **first**, then `deploy-agent-host.sh`. The host
deploy runs the control tool in the app container, so it stops before draining if that container has no
`dist/agent-host-ctl.js` yet. The protocol is unchanged, so the new app works with the old host in between.

First deployment of this change: the app and host come up together (`docker compose up -d --build`); a conversation that
was running in the old (in-process) app is interrupted by that one restart as before and is resumed by section 27
recovery through the host.

### What waits before main

`docker compose exec -T app node dist/main-door.js [projectId [commit]]` (`scripts/main-door.mjs`, bundled like the tools
above) prints, for each project or the one named, whether `main` may move to the commit (rf/integration's tip when none is
named), with `main` read from GitHub as the daily question reads it, and every matter on the owner's must-ask list that has no
person's yes yet. It changes and asks nothing. Exit code 0 = may go to main, 2 = waits (the lines say why, also when GitHub
cannot be read), 1 = the check failed.

## Going back to an earlier version

An app version from before 2026-12-26 knows neither the switch "Hold new tasks" nor the order of a design's slices. Put in place
of a newer one, it starts every queued task it is allowed to start. The **operator** therefore does this before a rollback of
the web app, while the newer version still runs:

1. Where a project's queue must not start, and where slices of a design are queued, set "Hold new tasks" on its Autonomy page, if
   it is not set.
2. Run `docker compose exec -T app node dist/hold-for-rollback.js` (`scripts/hold-for-rollback.mjs`, bundled like the tool
   above). For each project with the switch on it writes the hold on every queued task (`holdUntil` in the year 9999), which
   every version understands, and keeps the holds the tasks had. It starts nothing and can be run again.
3. Go on only when it ends with exit code 0. Code 2 means a plan is still being written: an earlier version would put its tasks
   back in the queue without a hold. Wait until the plan is done, then run it again. Code 1 is an error.
4. Read the two lists the command prints, ids only: the held tasks that have reached the failure limit, and the open questions
   about starting work. The earlier version asks "Work keeps failing" about each task of the first list although it is held, and
   about any other queued task that reaches the limit there.
5. Roll back at once. A task queued after step 2, on either version, carries no such hold.
6. Before the rollback and again before going forward: `main` equals `rf/integration` in every project, a step of every switch of
   versions (`HOST_UPDATER.md`, "Every switch of versions: main equals rf/integration"). Where they differ, wait until `main` has
   caught up before switching.

On the earlier version no button releases these tasks. Approving a question about starting one of them does, one that the earlier
version opened itself included: that ends its hold and starts it, there as here. **During a rollback the operator account answers
none of these questions** ("Work keeps failing", "Start work on queued improvements", "Over budget"). No code stops it: the
earlier version accepts its answer to the first two. A person who approves one starts that work knowingly.

After the newer version is back, the switch is still set. Releasing it gives each task the hold it had before, or one the app
set meanwhile (a rejected plan, a failure's waiting time, a failed launch), whichever ends later. A hold that was ended
meanwhile stays ended. Setting the switch again does not do this. To call the rollback off, release the switch, and set it again if the
queue must still wait.

An image from before the script was added has no `dist/hold-for-rollback.js`, and does not need it: it does not know the switch.

## When the host is unreachable

- The browser gets a non-fatal stream frame (`code: agent_host_unreachable`, `retry: 5000`) and the session page shows
  an "Agent host unreachable" banner; it reconnects by itself and replays from where it stopped. Follow-up messages
  answer 503 `agent_host_unreachable` ("nothing was lost, try again"). Nothing is dropped: output is in the host's log,
  input is not accepted until the host is back.
- Links resubscribe with exponential backoff (1 s … 30 s).
- The autopilot (recovery, dispatcher) keeps its work queued: after an unreachable result it waits an exponential
  backoff (1, 2, 4 … 15 minutes; `lib/agent-host/backoff.ts`), and the attempt is not counted as a failed resume.
- The scheduler and the rest of the app are unaffected.

## Interplay with interrupted-session recovery (section 27)

`findInterruptedSessions` skips sessions the host owns (running, idle or paused): an app restart no longer interrupts
anything, and a conversation paused for a host update is resumed by the update flow, so recovery never resumes it twice.
Recovery still applies to conversations the host does not have: a host crash with a lost state file, a conversation
that exited, a session started before the host existed. `reconcileHost` first marks conversations the host no longer
knows (or reports `exited`) as exited in the database, so recovery sees them.

## Health

`getAgentHostHealth()` → `ok | draining | unreachable | protocol_mismatch` with host version, protocol (app and host),
boot time/uptime, running/idle/paused/exited counts and warnings. It feeds:

- the **deployment collector** (`Agent host: reachable, version …, protocol 1 (app 1), up … h; conversations running …,
  idle …, paused …` / `Agent host: UNREACHABLE …` / `PROTOCOL MISMATCH`) and so the **Deployment Check** playbook, whose
  instructions now name an unreachable host, a mismatch, a host stuck draining and conversations that stay paused;
- the admin page, System Settings tab (status, version, protocol, uptime, counts, warnings, the update buttons);
- `agent-host-ctl.mjs status` (exit code 2 when unreachable or mismatched) and the compose healthcheck of the host.

## Troubleshooting

| Symptom | Look at |
|---|---|
| "Agent host unreachable" banner | `docker compose ps agent-host`, `docker compose logs --tail=100 agent-host`; the socket `ls -l` in the `rf_run` volume must be `srw------- root` in a `drwx------` folder |
| Host exits at start: "Refusing to start: the control socket is not private" | the run folder or socket has the wrong mode/owner (a volume with other permissions); fix and restart |
| Host exits: "must run as root" | the container user was changed; the host starts processes as project users and needs root |
| Protocol mismatch | the app and the host run different versions: run `deploy-agent-host.sh` (host) / `deploy-web.sh` (app) so both match |
| Conversations stay paused | the host is still draining (`status`: `draining: true`) → "Resume paused conversations"; or Claude login unavailable (reconcile logs `could not resume a conversation`) |
| A conversation shows `exited` / "host restarted" | the host crashed or its container was replaced without a drain; recovery resumes the session through the host within a few minutes |
| Events missing in a session after a web restart | `host_last_offset` of the runtime session row vs the host's `nextOffset` (`status`); the app catches up on its own once it can reach the host |

Logs: `getLogger("agent-host")` (host: request lifecycle per operation, state, drain), `agent-host.link`,
`agent-host.reconcile`, `agent-host.update`, `agent-host.release` (app). Rotation and redaction are the same as for the
app (daily files `app-%DATE%.log`, 14 days; the host's `./.data/logs` mount is shared). Credentials are never logged:
request logs carry ids and outcomes only.

## Claude CLI version

The app's daily auto-update job updates the `claude` binary of the app container; the host runs the CLI of its own
image. Rebuild the image and run `deploy-agent-host.sh` to move the host to a newer CLI (the conversation resumes on
the new CLI).

## Not verified against the real thing

No real Claude CLI ran (a session has no login): the tests use a mock CLI that speaks the stream-json protocol. Not
verified: the `interrupt` control request against a real CLI (if the CLI ignores it, `pause` falls back to stopping the
process after the grace period; the turn is then lost but the conversation resumes from its last saved state), the
compose service and the deploy scripts against a real Docker stack, and project user creation inside the host container.
