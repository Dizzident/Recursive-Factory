# Host safety list

What agents running in auto mode must never touch on the host. The app cannot enforce every entry.

- Never run `rm` or `sudo` (denied by `DEFAULT_DISALLOWED_TOOLS` in `lib/claude/claude-session.ts`).
- Never run `docker` or the deploy scripts, and never reach the agent host socket (operator only, `docs/AGENT_HOST.md`).
- Never read the app's data or logs under `/srv/recursive-factory` outside the session's own checkout.
- Never set `git config` or use another person's identity.
- Never enter, change or remove another session's worktree.
- Never run `git push`: the app pushes accepted branches.
