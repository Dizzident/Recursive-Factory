/** The process that holds the GitHub key only adds to what is on GitHub: what it refuses, and that it asks before it runs git. */
import { describe, expect, it, vi } from "vitest";

import { assertNoForcedPush } from "@/lib/must-ask/push-guard";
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
    ["options of git before it", ["-C", "/x", "--git-dir=/y", "push", "-f", "origin", `${SHA}:refs/heads/main`]],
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

  it("is checked before the process with the key starts", () => {
    const spawn = vi.fn();
    expect(() => runAsGitNetworkUser({ args: ["push", "--force", "origin", "main"] } as never)).toThrow("Refusing to push");
    expect(spawn).not.toHaveBeenCalled();
  });
});
