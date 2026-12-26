/**
 * The check both deploy scripts run first (scripts/check-deploy-commit.sh, decision 0062): a deploy builds only main as
 * GitHub has it now, from a clean checkout, or an earlier commit of main named as a rollback. GitHub that cannot be read
 * means stop. A bare repository stands in for GitHub.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { makeTempDir, removeTempDirs } from "./temp";

const SCRIPT = resolve(__dirname, "..", "scripts/check-deploy-commit.sh");
const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.invalid", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
};

/** GitHub with main at a second commit, and a checkout of it. */
function setUp() {
  const root = makeTempDir("rf-deploy-check-");
  const github = join(root, "github.git");
  const checkout = join(root, "checkout");
  git(root, "init", "-q", "--bare", github);
  git(root, "init", "-q", checkout);
  git(checkout, "remote", "add", "origin", github);
  const step = (name: string) => {
    writeFileSync(join(checkout, "a.txt"), `${name}\n`);
    git(checkout, "add", "a.txt");
    git(checkout, "commit", "-q", "-m", name);
    return git(checkout, "rev-parse", "HEAD");
  };
  const first = step("first");
  const second = step("second");
  git(checkout, "push", "-q", "origin", "HEAD:refs/heads/main");
  return { root, github, checkout, first, second, step };
}

const run = (cwd: string, env: Record<string, string> = {}) => {
  const result = spawnSync("bash", [SCRIPT], { cwd, encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: cwd, GIT_CONFIG_NOSYSTEM: "1", ...env } as unknown as NodeJS.ProcessEnv });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
};

afterEach(() => removeTempDirs());

describe("the commit a deploy builds", () => {
  it("goes on for main as GitHub has it, from a clean checkout", () => {
    const { checkout, second } = setUp();
    expect(run(checkout)).toEqual({ status: 0, out: expect.stringContaining(`Deploying ${second}`) });
  });

  it("stops for a changed or a new file beside it", () => {
    const { checkout } = setUp();
    writeFileSync(join(checkout, "a.txt"), "changed\n");
    expect(run(checkout)).toMatchObject({ status: 1, out: expect.stringContaining("changed or new files") });
    git(checkout, "checkout", "--", "a.txt");
    writeFileSync(join(checkout, "new.txt"), "new\n");
    expect(run(checkout)).toMatchObject({ status: 1, out: expect.stringContaining("changed or new files") });
  });

  it("stops for a commit that is not on GitHub's main, ahead of it or beside it", () => {
    const { checkout, step } = setUp();
    step("local only");
    expect(run(checkout)).toMatchObject({ status: 1, out: expect.stringContaining("is not main on GitHub") });
  });

  it("stops for an earlier commit of main unless the rollback names it", () => {
    const { checkout, first, second } = setUp();
    git(checkout, "checkout", "-q", "--detach", first);
    expect(run(checkout)).toMatchObject({ status: 1, out: expect.stringContaining("is not main on GitHub") });
    expect(run(checkout, { RF_DEPLOY_ROLLBACK: second })).toMatchObject({ status: 1, out: expect.stringContaining("RF_DEPLOY_ROLLBACK names") });
    expect(run(checkout, { RF_DEPLOY_ROLLBACK: first.slice(0, 12) })).toMatchObject({ status: 1 });
    expect(run(checkout, { RF_DEPLOY_ROLLBACK: first })).toEqual({ status: 0, out: expect.stringContaining(`Rolling back to ${first}`) });
  });

  it("stops for a rollback to a commit that is not on main's history on GitHub", () => {
    const { checkout, first, step } = setUp();
    git(checkout, "checkout", "-q", "--detach", first);
    const beside = step("beside");
    expect(run(checkout, { RF_DEPLOY_ROLLBACK: beside })).toMatchObject({ status: 1, out: expect.stringContaining("is no rollback") });
  });

  it("fetches GitHub's main to check a rollback when the checkout does not have it", () => {
    const { root, github, checkout, first } = setUp();
    // Another clone moves GitHub's main on; this checkout has not seen that commit.
    const other = join(root, "other");
    git(root, "clone", "-q", github, other);
    writeFileSync(join(other, "a.txt"), "third\n");
    git(other, "commit", "-q", "-am", "third");
    git(other, "push", "-q", "origin", "HEAD:refs/heads/main");
    git(checkout, "checkout", "-q", "--detach", first);
    expect(run(checkout, { RF_DEPLOY_ROLLBACK: first })).toMatchObject({ status: 0 });
  });

  it("stops when GitHub cannot be read, or has no such branch", () => {
    const { root, checkout } = setUp();
    git(checkout, "remote", "set-url", "origin", join(root, "gone.git"));
    expect(run(checkout)).toMatchObject({ status: 1, out: expect.stringContaining("could not be read") });
    const { checkout: again } = setUp();
    expect(run(again, { RF_MAIN_BRANCH: "release" })).toMatchObject({ status: 1, out: expect.stringContaining("could not be read") });
  });

  it("stops for a checkout whose history is grafted, which could make any commit look like one of main's", () => {
    const { checkout, first, second, step } = setUp();
    // A commit that is not on GitHub, grafted in as a parent of main.
    git(checkout, "checkout", "-q", "--detach", first);
    const other = step("not on GitHub");
    writeFileSync(join(checkout, ".git/info/grafts"), `${second} ${other}\n`);
    expect(run(checkout, { RF_DEPLOY_ROLLBACK: other })).toMatchObject({ status: 1, out: expect.stringContaining("STOPPED: the checkout has grafts") });
  });
});

describe("the deploy scripts", () => {
  it.each(["scripts/deploy-web.sh", "scripts/deploy-agent-host.sh"])("%s runs the check before it builds or starts anything", (path) => {
    const lines = readFileSync(resolve(__dirname, "..", path), "utf8").split("\n");
    const check = lines.findIndex((line) => line === "bash scripts/check-deploy-commit.sh");
    const first = lines.findIndex((line) => /\$COMPOSE|exposure-guard|docker/.test(line) && !/^\s*(?:#|COMPOSE=|echo|ctl\(\)|UP=|AGENT_CTL=)/.test(line));
    expect(check).toBeGreaterThan(0);
    expect(lines.slice(0, check).some((line) => line === "set -euo pipefail")).toBe(true);
    expect(check).toBeLessThan(first);
  });
});
