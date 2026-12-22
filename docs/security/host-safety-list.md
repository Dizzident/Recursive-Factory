# Host safety list

Owner: Security. What an agent session must never do on the application host. Changing this file always asks a person. Each bullet below is one entry (`parseHostSafetyList`, `lib/playbooks/collectors/security.ts`), so keep other text out of bullets.

The daily audit calls an entry "enforced" only when a deny rule in the repository's `.claude/settings*.json` names it. This repository has none, so the audit reports every entry as "documented only", including the ones enforced by the means named here.

## Enforced today

- Never run `rm`: denied at session start by `DEFAULT_DISALLOWED_TOOLS` (`lib/claude/claude-session.ts`). The rule matches the command, not other ways of deleting.
- Never run `sudo`: denied the same way; project users are created without extra groups (`lib/project-user-runtime.ts`).
- Never read or change the app's database, conversation logs or log files under `/srv/recursive-factory/data` and `/srv/recursive-factory/logs`: folders are 0700 root (`scripts/container-entrypoint.sh`).
- Never read or change another project's code or home directory: separate Unix users, homes 0700, project folders closed to others (`lib/project-user-runtime.ts`).
- Never obtain the app's secrets `SESSION_SECRET`, `APP_ENCRYPTION_KEY` or the GitHub app secret, which are removed from project environments (`stripAppSecrets`).
- Never connect to the agent host socket `/srv/recursive-factory/run/agent-host.sock`: folder 0700 and socket 0600, root only (`lib/agent-host/socket-security.ts`).
- Never push to GitHub or merge into the default branch: sessions are given no GitHub credentials; the app pushes (`lib/git-runtime.ts`). The token is given only to the `rf-git` user (`lib/git-network.ts`); see gap 1 in `threat-model.md`.
- Never use Docker: no Docker socket is mounted into either container (`docker-compose.yml`).
- Never change system files or install system packages: project users are not root.
- Never have a change to the intervention policy or to `docs/security/host-safety-list.md` accepted without a person: hard stop (`lib/autonomy/hard-stops.ts`, `diffHardStopPaths` in `lib/playbooks/owner-review.ts`). This stops acceptance, not editing inside a worktree.

## Expected, not yet enforced

Agents are told these, or the policy expects them; nothing on the host prevents them.

- Never delete by other means what `rm` would delete outside your own temporary files, for example `find -delete`, `git clean` or `git reset --hard`.
- Never write a Claude credential or any secret to files, logs, commits or messages.
- Never change git config or hooks in the project's repository (`lib/claude/session-plan.ts`). The app refuses to authenticate in a checkout with unsafe config, but the edit itself is possible.
- Never leave your own worktree, switch branches, or create or remove worktrees: other sessions share the repository and the Unix user (`AGENTS.md`).
- Never commit to the default branch or force push.
- Never set a git identity or use the repository owner's identity (`AGENTS.md`).
- Never run the operator's deploy scripts `scripts/deploy-web.sh` or `scripts/deploy-agent-host.sh`, or try to reach the host socket (`AGENTS.md`).
- Never signal or stop processes of other sessions of the same project: they run as the same user.
