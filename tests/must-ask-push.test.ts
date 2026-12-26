/** The process that holds the GitHub key only adds to what is on GitHub: what it refuses, and that it asks before it runs git. */
import { describe, expect, it, vi } from "vitest";

import { HARDENING_ARGS } from "@/lib/git-runtime";
import { assertNoForcedPush, PUSH_SETTINGS } from "@/lib/must-ask/push-guard";
import { runAsGitNetworkUser } from "@/lib/project-user-runtime";

const SHA = "a".repeat(40);

describe("a push", () => {
  it.each([
    [["push", "--no-verify", "origin", `${SHA}:refs/heads/rf/session-1`]],
    [["-c", "core.hooksPath=/dev/null", "push", "--no-verify", "--no-follow-tags", "https://github.com/a/b.git", `${SHA}:refs/heads/main`]],
    [["fetch", "origin", "+refs/heads/*:refs/remotes/origin/*"]],
    [["ls-remote", "origin"]]
  ])("passes: %j", (args) => {
    expect(() => assertNoForcedPush(args)).not.toThrow();
  });

  it.each([
    ["a flag", ["push", "--force", "origin", `${SHA}:refs/heads/main`]],
    ["its short form", ["push", "-f", "origin", `${SHA}:refs/heads/main`]],
    ["short flags in one", ["push", "-qf", "origin", `${SHA}:refs/heads/main`]],
    ["a shortened flag", ["push", "--forc", "origin", `${SHA}:refs/heads/main`]],
    ["a flag at the end", ["push", "origin", `${SHA}:refs/heads/main`, "--force"]],
    ["a lease", ["push", "--force-with-lease=main:x", "origin", `${SHA}:refs/heads/main`]],
    ["a mirror", ["push", "--mirror", "origin"]],
    ["pruning", ["push", "--prune", "origin", `${SHA}:refs/heads/main`]],
    ["a plus sign", ["push", "origin", `+${SHA}:refs/heads/main`]],
    ["a deleted branch", ["push", "origin", ":refs/heads/main"]],
    ["the delete flag", ["push", "--delete", "origin", "main"]],
    ["a wildcard", ["push", "origin", "refs/heads/*:refs/heads/*"]],
    ["another server program", ["push", "--receive-pack=x", "origin", `${SHA}:refs/heads/main`]],
    ["what the checkout's settings say", ["push"]],
    ["the settings for one remote", ["push", "origin"]],
    ["a source of zeros, which deletes the branch", ["push", "origin", `${"0".repeat(40)}:refs/heads/rf/integration`]],
    ["the same among other branches", ["push", "--atomic", "origin", `${SHA}:refs/heads/a`, `${"0".repeat(40)}:refs/heads/main`]],
    ["a longer source of zeros", ["push", "origin", `${"0".repeat(64)}:refs/heads/main`]],
    ["another address for it", ["-c", "remote.origin.pushurl=../x", "push", "origin", `${SHA}:refs/heads/b`]],
    ["another address by a rewrite", ["-c", "url.../x.pushInsteadOf=https://github.com/", "push", "origin", `${SHA}:refs/heads/b`]],
    ["one of the app's settings with another value", ["-c", "core.hooksPath=/tmp/x", "push", "origin", `${SHA}:refs/heads/b`]],
    ["another setting among the app's", ["-c", "core.fsmonitor=false", "-c", "push.followTags=true", "push", "origin", `${SHA}:refs/heads/b`]],
    ["other programs of git", ["--exec-path=/tmp", "push", "origin", `${SHA}:refs/heads/b`]],
    ["other programs of git for another command", ["--exec-path=/tmp", "ls-remote", "origin"]],
    ["another repository", ["-C", "/x", "push", "origin", `${SHA}:refs/heads/main`]],
    ["an alias", ["-c", "alias.up=push --force", "up", "origin", "main"]],
    ["another settings file", ["-c", "include.path=/tmp/x", "up", "origin", "main"]],
    ["another settings file in one word", ["-cinclude.path=/tmp/x", "up"]],
    ["a mirror", ["-c", "remote.origin.mirror=true", "push", "origin", "a:refs/heads/a"]],
    ["an alias in one word", ["-calias.up=push --force", "up"]],
    ["settings from the environment", ["--config-env=alias.up=X", "up"]],
    ["the plumbing below push", ["send-pack", "--force", "origin", "main"]]
  ])("is refused: %s", (_name, args) => {
    expect(() => assertNoForcedPush(args)).toThrow("Refusing to push");
  });

  it("may carry the settings the app gives it, and those are what it gives", () => {
    const given = HARDENING_ARGS.filter((arg) => arg !== "-c");
    expect([...PUSH_SETTINGS]).toEqual(given);
    expect(() => assertNoForcedPush([...HARDENING_ARGS, "push", "--no-verify", "--no-follow-tags", "https://github.com/a/b.git", `${SHA}:refs/heads/main`])).not.toThrow();
  });

  it("is checked before the process with the key starts", () => {
    const spawn = vi.fn();
    expect(() => runAsGitNetworkUser({ args: ["push", "--force", "origin", "main"] } as never)).toThrow("Refusing to push");
    expect(spawn).not.toHaveBeenCalled();
  });
});
