#!/usr/bin/env bash
# Run by scripts/deploy-web.sh and scripts/deploy-agent-host.sh before anything else (decision 0062). A deploy builds
# what is checked out, so it goes on only when that is main as GitHub has it now, with nothing changed or added beside
# it: main moves only through the door (lib/must-ask/main-door.ts), and so a deploy waits for what the owner is asked.
#
# A rollback names its commit: RF_DEPLOY_ROLLBACK=<full commit id>. That commit must be the one checked out and be on
# main's history on GitHub. GitHub that cannot be read means stop, never "go on".
#
# What waits before main, for any commit: docs/AGENT_HOST.md, "What waits before main". Run by the operator, never by an
# agent. Exit code 0 = go on; anything else = stop (the output says why).
set -euo pipefail

BRANCH="${RF_MAIN_BRANCH:-main}"
REMOTE="${RF_DEPLOY_REMOTE:-origin}"
# History as the commits say it, not as a local graft or replacement would.
GIT=(git -c core.useReplaceRefs=false -c core.commitGraph=false)

stop() {
  echo "STOPPED: $1 Nothing was built or deployed." >&2
  exit 1
}

[[ "$BRANCH" =~ ^[A-Za-z0-9._/-]+$ ]] || stop "the branch name \"$BRANCH\" is not one this check reads."
[[ "$REMOTE" =~ ^[A-Za-z0-9._-]+$ ]] || stop "the remote name \"$REMOTE\" is not one this check reads."

if [[ -n "$("${GIT[@]}" status --porcelain --untracked-files=all)" ]]; then
  "${GIT[@]}" status --short >&2
  stop "the checkout has changed or new files (listed above); a deploy builds only a commit of $BRANCH as GitHub has it."
fi
if [[ -e "$("${GIT[@]}" rev-parse --git-path info/grafts)" || -e "$("${GIT[@]}" rev-parse --git-path shallow)" ]]; then
  stop "the checkout has grafts or is shallow, so its history cannot be trusted."
fi

head="$("${GIT[@]}" rev-parse --verify 'HEAD^{commit}')"
listed="$(timeout 60 "${GIT[@]}" ls-remote --exit-code "$REMOTE" "refs/heads/$BRANCH")" || stop "GitHub's $BRANCH could not be read from \"$REMOTE\". Try again when GitHub answers."
main="${listed%%$'\t'*}"
[[ "$main" =~ ^[0-9a-f]{40}$ && "$listed" == "$main"$'\t'"refs/heads/$BRANCH" ]] || stop "GitHub's answer for $BRANCH could not be read."

if [[ "$head" == "$main" ]]; then
  echo "==> Deploying $head: $BRANCH as GitHub has it now"
  exit 0
fi

if [[ -n "${RF_DEPLOY_ROLLBACK:-}" ]]; then
  [[ "$RF_DEPLOY_ROLLBACK" == "$head" ]] || stop "RF_DEPLOY_ROLLBACK names $RF_DEPLOY_ROLLBACK, but $head is checked out. Give the full id of the commit checked out."
  if ! "${GIT[@]}" cat-file -e "$main^{commit}" 2>/dev/null; then
    timeout 120 "${GIT[@]}" fetch --no-tags --quiet "$REMOTE" "refs/heads/$BRANCH" || stop "GitHub's $BRANCH ($main) could not be fetched to check the rollback."
  fi
  "${GIT[@]}" merge-base --is-ancestor "$head" "$main" || stop "$head is not on the history of $BRANCH on GitHub ($main), so it is no rollback."
  echo "==> Rolling back to $head, an earlier commit of $BRANCH on GitHub (which is at $main)"
  exit 0
fi

stop "the checked-out commit $head is not $BRANCH on GitHub ($main). Check out $main, or for a rollback to an earlier commit of $BRANCH set RF_DEPLOY_ROLLBACK to its full id."
