# 0010 Git that carries a GitHub key runs as its own user

- **Status:** accepted
- **Date:** 2026-12-22

**Context.** The GitHub token was passed in the arguments of a git process running as the project user, where that project's agents could read it. Moving it to the environment does not help (a same-user process can read that too), and running another user's git inside a checkout would trust config that agents write.

**Decision.** A dedicated user `rf-git` (uid 19000, `RF_GIT_UID`, outside the project range) runs every git command that is given a GitHub key, in a private bare mirror per project and repository, with the key only in that process's environment (`runAsGitNetworkUser`, `lib/git-network.ts`). It never gets a path into a checkout. Code moves between mirror and checkout as git bundles through files the app opens. A bundle from a checkout is untrusted: it is verified and received with `transfer.fsckObjects=1`, and staged under `refs/rf-push/` so it is never served back as GitHub's code. A mirror gives a checkout code only after a fetch with the current user's key succeeded in the same operation. Submodule addresses come from the committed `.gitmodules` and must be github.com `owner/repository`.

**Consequences.** This is an exception to "git runs as the project user" (0002), accepted by a person. Without root (development) there is no second user: the key leaves the arguments but stays readable by the developer's own processes; with `RF_STRICT_PROJECT_USERS=1` the app fails instead. Mirrors cost about one more copy of each repository's history, are not a volume (rebuilt after a redeploy) and are not removed when a project or repository is deleted. Submodules on other hosts are refused. Git LFS and shallow clones are not supported. The default-branch push of parent bookkeeping uses the same user through a separate function.
