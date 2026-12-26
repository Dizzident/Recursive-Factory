# 0052. Each agent conversation gets a private temp folder that is removed after its session ends

- **Status:** accepted
- **Date:** 2026-12-25

**Context.** Agent sessions cannot run `rm`, so their temporary files stayed in the shared `/tmp` of the agent host. The project owner asked on 2026-12-24 that session temp folders always be cleaned up. Two loosenings are needed, and earlier sessions built neither for lack of a person's acceptance.

**Accepted.** The app's record of the approval of the s-1576 plan, 2026-12-25 19:09 UTC, begins "I accept (1) and (2), as the plan names them and nothing wider". The plan asked for a note saying exactly "I accept (1) and (2)"; the recorded note starts with those words and then restates and limits both:

1. a shared root-owned pass-through folder `/run/rft` in the agent host, with each agent conversation's `TMPDIR` set to its own private folder inside it;
2. the app deleting that private folder by itself after the conversation's session ends, only inside `/run/rft` and only that conversation's folder.

**Decision.**

- The agent host makes `/run/rft` (mode 0711, its own user) and per conversation a folder with a random name (mode 0700, the project's user). It sets `TMPDIR` after building the environment. When anything is wrong the conversation starts without one (`lib/agent-host/temp-folders.ts`, `host.ts`).
- The app alone knows whether a session ended, so it asks (`remove_temp`, ids only; `lib/agent-host/temp-cleanup.ts`): the session is completed or failed, or reads have found no row for 10 minutes, and the host reports the conversation exited. No conversation is stopped for this.
- The delete of a folder's contents runs as the project's own user, the one the conversation ran as, and is refused for uid or gid 0. The host itself, as root, only removes the emptied folder (a non-recursive `rmdir`): no project user can change the entries of `/run/rft`. The host refuses a running or paused conversation, does not start a second removal of a folder while one runs, and waits 10 minutes after a failed one.

**Consequences.** It takes effect when the operator updates the agent host. A reopened session starts with an empty folder. Folders whose record is lost stay until the agent host container is recreated, and conversations of one project can reach each other's folders (threat model Known gaps). Not built: any cleanup of fixed `/tmp` paths, stopping a conversation whose session is missing, and any change to builder instructions. No database schema change: the only new stored value is an optional `tempFolders` field in the host's `state.json`, which older code ignores; a deleted project's sessions fall under the missing-session rule, so project deletion needs no new step.
