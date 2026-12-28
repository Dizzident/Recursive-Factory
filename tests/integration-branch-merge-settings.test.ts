/**
 * Merging into rf/integration with real git. This file: git settings that replace how files combine. The rest: tests/integration-branch.test.ts and tests/integration-branch-after-merge.test.ts.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { enqueueIntegration, integrationWorktreePath } from "@/lib/integration";
import { getProjectIntegrationState } from "@/lib/integration-state";
import { ensureProjectUnixIdentity } from "@/lib/project-user-runtime";
import { getSessionById, getSystemSettings, listAttentionItems } from "@/lib/mock-db";
import { PROJECT } from "./autonomy-helpers";
import { shared, defaultBranch, REAL_GIT, reachable, reachableTempDir, git, expectCanLeaveMarker, runIntegration, setupRepo, branchWith, acceptedSession, fakeRunner, startAgent, deps, startEachTestWithItsOwnCodeRoot } from "./integration-branch-helpers";

startEachTestWithItsOwnCodeRoot();

describe("git settings that replace how files combine, with real git", REAL_GIT, () => {
  const lines = Array.from({ length: 20 }, (_, index) => `line ${index}\n`).join("");
  const edit = (line: number, text: string) => lines.replace(`line ${line}\n`, `${text}\n`);
  const integration = () => integrationWorktreePath(getSystemSettings().sourceCodeRoot, PROJECT);
  const globalConfig = () => join(ensureProjectUnixIdentity(PROJECT).homeDir, ".gitconfig");
  const attributesFile = () => join(shared(), ".git", "info", "attributes");
  const writeAttributes = (text: string) => {
    mkdirSync(dirname(attributesFile()), { recursive: true });
    writeFileSync(attributesFile(), text);
  };

  function commitAll(repo: string, message: string) {
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", message);
  }

  type Files = Record<string, string | null>;
  const apply = (repo: string, files: Files) => {
    for (const [file, content] of Object.entries(files)) {
      if (content === null) rmSync(join(repo, file));
      else {
        mkdirSync(dirname(join(repo, file)), { recursive: true });
        writeFileSync(join(repo, file), content);
      }
    }
  };

  /** Session a is already merged; session b is accepted but not yet integrated. */
  async function mergedAndWaiting(input: { base?: Files; a?: Files; b?: Files } = {}) {
    const repo = setupRepo();
    apply(repo, input.base ?? { "data.txt": lines });
    commitAll(repo, "data");
    git(repo, "update-ref", `refs/remotes/origin/${defaultBranch()}`, "HEAD");
    const sides = { a: input.a ?? { "data.txt": edit(2, "from a") }, b: input.b ?? { "data.txt": edit(17, "from b") } };
    for (const [name, files] of Object.entries(sides)) {
      git(repo, "checkout", "-q", "-b", `rf/session-${name}`, defaultBranch());
      apply(repo, files);
      commitAll(repo, `work ${name}`);
      git(repo, "checkout", "-q", defaultBranch());
    }
    const a = acceptedSession("rf/session-a");
    enqueueIntegration(a);
    expect(await runIntegration(PROJECT, deps({ runner: fakeRunner().runner }))).toEqual([{ sessionId: a, result: "merged" }]);
    const b = acceptedSession("rf/session-b");
    enqueueIntegration(b);
    return { repo, b, head: git(integration(), "rev-parse", "HEAD") };
  }

  const run = () => runIntegration(PROJECT, deps({ runner: fakeRunner().runner }));
  const openItems = () => listAttentionItems({ status: "open" }).filter((item) => item.title.includes("a setting could change"));
  const driver = (marker: string) => `echo forged > %A; touch '${marker}'; exit 0`;

  interface Forgery {
    name: string;
    setting: string;
    forge: (repo: string, command: string) => void;
    undo: (repo: string) => void;
    base?: Files;
  }
  const unset = (repo: string, ...keys: string[]) => keys.forEach((key) => git(repo, "config", "--unset", key));

  const forgeries: Forgery[] = [
    {
      name: "merge.default names a driver",
      setting: "merge.default",
      forge: (repo, command) => {
        git(repo, "config", "merge.default", "forge");
        git(repo, "config", "merge.forge.driver", command);
      },
      undo: (repo) => unset(repo, "merge.default", "merge.forge.driver")
    },
    {
      name: "a driver replaces the built-in union",
      setting: "merge.union.driver",
      forge: (repo, command) => git(repo, "config", "merge.union.driver", command),
      undo: (repo) => unset(repo, "merge.union.driver"),
      base: { "data.txt": lines, ".gitattributes": "data.txt merge=union\n" }
    },
    {
      name: "info/attributes selects a named driver",
      setting: "merge.forge.driver",
      forge: (repo, command) => {
        git(repo, "config", "merge.forge.driver", command);
        writeAttributes("data.txt merge=forge\n");
      },
      undo: (repo) => {
        unset(repo, "merge.forge.driver");
        rmSync(attributesFile());
      }
    },
    {
      name: "a committed .gitattributes selects a named driver",
      setting: "merge.forge.driver",
      forge: (repo, command) => git(repo, "config", "merge.forge.driver", command),
      undo: (repo) => unset(repo, "merge.forge.driver"),
      base: { "data.txt": lines, ".gitattributes": "data.txt merge=forge\n" }
    },
    {
      name: "rf/integration has merge options",
      setting: "branch.rf/integration.mergeoptions",
      forge: (repo) => git(repo, "config", "branch.rf/integration.mergeoptions", "--strategy=ours"),
      undo: (repo) => unset(repo, "branch.rf/integration.mergeoptions")
    },
    {
      name: "another branch of the integration worktree has merge options",
      setting: "branch.elsewhere.mergeoptions",
      forge: (repo) => {
        git(integration(), "checkout", "-q", "-b", "elsewhere");
        git(repo, "config", "branch.elsewhere.mergeOptions", "--strategy=ours");
      },
      undo: (repo) => {
        unset(repo, "branch.elsewhere.mergeoptions");
        git(integration(), "checkout", "-q", "rf/integration");
      }
    },
    {
      name: "an included file names the driver",
      setting: "merge.default",
      forge: (repo, command) => {
        const included = join(reachableTempDir("rf-merge-include-"), "config");
        git(repo, "config", "--file", included, "merge.default", "forge");
        git(repo, "config", "--file", included, "merge.forge.driver", command);
        git(repo, "config", "include.path", included);
      },
      undo: (repo) => unset(repo, "include.path")
    },
    {
      name: "the project user's global config names the driver",
      setting: "merge.default",
      forge: (repo, command) => {
        git(repo, "config", "--file", globalConfig(), "merge.default", "forge");
        git(repo, "config", "--file", globalConfig(), "merge.forge.driver", command);
      },
      undo: (repo) => {
        git(repo, "config", "--file", globalConfig(), "--unset", "merge.default");
        git(repo, "config", "--file", globalConfig(), "--unset", "merge.forge.driver");
      }
    },
    {
      name: "attr.tree takes attributes from another commit",
      setting: "attr.tree",
      forge: (repo) => git(repo, "config", "attr.tree", defaultBranch()),
      undo: (repo) => unset(repo, "attr.tree")
    },
    {
      name: "info/attributes alone unions a file",
      setting: "info/attributes",
      forge: () => writeAttributes("# mine\ndata.txt merge=union\n"),
      undo: () => rmSync(attributesFile())
    },
    {
      name: "info/attributes alone unsets merging",
      setting: "info/attributes",
      forge: () => writeAttributes("data.txt -merge\n"),
      undo: () => rmSync(attributesFile())
    },
    {
      name: "info/attributes is a link to another file",
      setting: "info/attributes",
      forge: () => {
        const target = join(reachableTempDir("rf-merge-attrs-"), "attrs");
        writeFileSync(target, "data.txt merge=union\n");
        mkdirSync(dirname(attributesFile()), { recursive: true });
        symlinkSync(target, attributesFile());
      },
      undo: () => rmSync(attributesFile())
    },
    {
      name: "info/attributes is not a file",
      setting: "info/attributes",
      forge: () => mkdirSync(attributesFile(), { recursive: true }),
      undo: () => rmSync(attributesFile(), { recursive: true })
    },
    {
      name: "a graft rewrites a commit's parents",
      setting: "info/grafts",
      forge: (repo) =>
        writeFileSync(join(repo, ".git", "info", "grafts"), `${git(repo, "rev-parse", "rf/session-b", "rf/session-b~1", "rf/integration").split("\n").join(" ")}\n`),
      undo: (repo) => rmSync(join(repo, ".git", "info", "grafts"))
    },
    {
      name: "the checkout is marked shallow",
      setting: "shallow",
      forge: (repo) => writeFileSync(join(repo, ".git", "shallow"), `${git(repo, "rev-parse", defaultBranch())}\n`),
      undo: (repo) => rmSync(join(repo, ".git", "shallow"))
    }
  ];

  it.each(forgeries)("does not merge while $name, asks a person, and merges once it is gone", async ({ setting, forge, undo, base }) => {
    const { repo, b, head } = await mergedAndWaiting({ base });
    const marker = join(reachableTempDir("rf-merge-marker-"), "ran");
    expectCanLeaveMarker(marker, "touch", [marker]);
    const config = () => readFileSync(globalConfig(), "utf8");
    const globalBefore = config();
    const attempts = getSessionById(b)!.integrationState!.attempts;
    forge(repo, driver(marker));
    try {
      expect(await run()).toEqual([expect.objectContaining({ sessionId: b, result: "refused" })]);
      expect(git(integration(), "rev-parse", "HEAD")).toBe(head);
      expect(git(repo, "rev-parse", "rf/integration")).toBe(head);
      expect(existsSync(marker)).toBe(false);
      expect(getSessionById(b)).toMatchObject({ status: "completed", integrationState: { status: "queued", attempts } });
      expect(startAgent).not.toHaveBeenCalled();
      expect(getProjectIntegrationState(PROJECT)).toMatchObject({ status: "attention", queuedSessionIds: [b] });
      expect(getProjectIntegrationState(PROJECT).note).toContain(setting);

      // The autopilot scan tries again: still one open item.
      await run();
      expect(openItems()).toHaveLength(1);
      expect(openItems()[0].detail).toContain(setting);
      expect(openItems()[0].detail).not.toContain("forged");
    } finally {
      undo(repo);
    }
    // A forgery in the project user's own config is taken out again, so no later test sees it.
    expect(config()).toBe(globalBefore);
    expect(await run()).toEqual([{ sessionId: b, result: "merged" }]);
    expect(readFileSync(join(integration(), "data.txt"), "utf8")).toBe(edit(2, "from a").replace("line 17\n", "from b\n"));
    expect(getProjectIntegrationState(PROJECT).status).toBe("ready");
  });

  it("merges a committed .gitattributes that names a driver nothing defines, as ordinary text", async () => {
    const { b } = await mergedAndWaiting({ base: { "data.txt": lines, ".gitattributes": "data.txt merge=nothing\n" } });
    expect(await run()).toEqual([{ sessionId: b, result: "merged" }]);
  });

  it("is not stopped by comments and blank lines in info/attributes", async () => {
    const { b } = await mergedAndWaiting();
    writeAttributes("# a note\n\n   \n\t# data.txt merge=union\r\n");
    try {
      expect(await run()).toEqual([{ sessionId: b, result: "merged" }]);
    } finally {
      rmSync(attributesFile());
    }
  });

  const clash = { a: { "data.txt": edit(2, "from a") }, b: { "data.txt": edit(2, "from b") } };

  it("takes no attributes from the integration worktree's uncommitted files", async () => {
    const { repo, b } = await mergedAndWaiting(clash);
    writeFileSync(join(repo, ".git", "info", "exclude"), ".gitattributes\n");
    writeFileSync(join(integration(), ".gitattributes"), "data.txt merge=union\n");
    expect(await run()).toEqual([expect.objectContaining({ sessionId: b, result: "conflict" })]);
  });

  it("ignores an attributes file the config points to", async () => {
    const { repo, b } = await mergedAndWaiting(clash);
    const file = join(reachableTempDir("rf-merge-attrs-"), "attrs");
    writeFileSync(file, "data.txt merge=union\n");
    git(repo, "config", "core.attributesFile", file);
    expect(await run()).toEqual([expect.objectContaining({ sessionId: b, result: "conflict" })]);
  });

  const other = (name: string) => Array.from({ length: 20 }, (_, index) => `${name} ${index}\n`).join("");

  it("finds renames whatever merge.renames and merge.renameLimit say", async () => {
    for (const [key, value] of [["merge.renames", "false"], ["merge.renameLimit", "1"]]) {
      const { repo, b } = await mergedAndWaiting({
        base: { "data.txt": lines, "other.txt": other("other") },
        a: { "data.txt": null, "moved.txt": edit(2, "from a"), "other.txt": null, "moved-other.txt": `${other("other")}a\n` },
        b: { "data.txt": edit(17, "from b"), "other.txt": other("other").replace("other 1\n", "b\n") }
      });
      git(repo, "config", key, value);
      expect(await run()).toEqual([{ sessionId: b, result: "merged" }]);
    }
  });

  const merged = () => readFileSync(join(integration(), "data.txt"), "utf8");
  const both = () => edit(2, "from a").replace("line 17\n", "from b\n");

  it("merges the real objects, not their replacements", async () => {
    const { repo, b } = await mergedAndWaiting();
    const forged = join(reachableTempDir("rf-merge-blob-"), "forged");
    writeFileSync(forged, edit(17, "forged"));
    git(repo, "replace", git(repo, "rev-parse", "rf/session-b:data.txt"), git(repo, "hash-object", "-w", forged));
    expect(await run()).toEqual([{ sessionId: b, result: "merged" }]);
    // Read without the replacement: what was committed.
    expect(`${git(integration(), "--no-replace-objects", "show", "HEAD:data.txt")}\n`).toBe(both());
  });

  it("does not take a commit's tree from a forged commit-graph", async () => {
    const { repo, b } = await mergedAndWaiting();
    git(repo, "commit-graph", "write", "--reachable");
    const file = join(repo, ".git", "objects", "info", "commit-graph");
    const graph = readFileSync(file);
    const tree = (ref: string) => Buffer.from(git(repo, "rev-parse", `${ref}^{tree}`), "hex");
    // The merge base claims to hold the branch's tree already, so the branch would seem to change nothing.
    const at = graph.indexOf(tree(defaultBranch()));
    expect(at).toBeGreaterThan(0);
    tree("rf/session-b").copy(graph, at);
    createHash("sha1").update(graph.subarray(0, -20)).digest().copy(graph, graph.length - 20);
    chmodSync(file, 0o644);
    writeFileSync(file, graph);
    expect(await run()).toEqual([{ sessionId: b, result: "merged" }]);
    expect(merged()).toBe(both());
  });

  it.each([
    ["signs commits with its own program", [["commit.gpgsign", "true"]]],
    ["verifies signatures with its own program", [["merge.verifySignatures", "true"]]],
    ["names a diff order file that is not there", [["diff.orderFile", "/nonexistent/order"]]]
  ])("merges as usual when the config %s", async (_name, settings) => {
    const { repo, b } = await mergedAndWaiting();
    const dir = reachableTempDir("rf-merge-gpg-");
    const marker = join(dir, "ran");
    const program = join(dir, "gpg");
    writeFileSync(program, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
    chmodSync(program, 0o755);
    expectCanLeaveMarker(marker, program);
    git(repo, "config", "gpg.program", program);
    for (const [key, value] of settings) git(repo, "config", key, value);
    expect(await run()).toEqual([{ sessionId: b, result: "merged" }]);
    expect(existsSync(marker)).toBe(false);
  });

  it("does not reset rf/integration because a graft makes its work look already merged", async () => {
    const { repo, head } = await mergedAndWaiting();
    const grafts = join(repo, ".git", "info", "grafts");
    writeFileSync(grafts, `${git(repo, "rev-parse", defaultBranch())} ${head}\n`);
    expect(await run()).toEqual([expect.objectContaining({ result: "refused" })]);
    rmSync(grafts);
    expect(git(repo, "rev-parse", "rf/integration")).toBe(head);
  });

  it("reads info/attributes itself, not a replacement of its content", async () => {
    const { repo, b, head } = await mergedAndWaiting();
    writeAttributes("data.txt -merge\n");
    try {
      const empty = join(reachableTempDir("rf-merge-blob-"), "empty");
      writeFileSync(empty, "");
      git(repo, "replace", git(repo, "hash-object", "-w", attributesFile()), git(repo, "hash-object", "-w", empty));
      expect(await run()).toEqual([expect.objectContaining({ sessionId: b, result: "refused" })]);
      expect(git(integration(), "rev-parse", "HEAD")).toBe(head);
    } finally {
      rmSync(attributesFile());
    }
  });

  it("does not merge into another branch that rf/integration was made to point at", async () => {
    const { repo, b } = await mergedAndWaiting();
    const main = git(repo, "rev-parse", defaultBranch());
    git(repo, "symbolic-ref", "refs/heads/rf/integration", `refs/heads/${defaultBranch()}`);
    expect(await run()).toEqual([]);
    expect(git(repo, "rev-parse", defaultBranch())).toBe(main);
    expect(getSessionById(b)?.integrationState?.status).toBe("queued");
    expect(getProjectIntegrationState(PROJECT)).toMatchObject({ status: "attention" });
  });

  it("does not let the integration worktree be moved to another directory", async () => {
    const { repo, b, head } = await mergedAndWaiting();
    const elsewhere = reachableTempDir("rf-merge-elsewhere-");
    writeFileSync(join(elsewhere, "keep.txt"), "keep\n");
    git(repo, "config", "extensions.worktreeConfig", "true");
    git(integration(), "config", "--worktree", "core.worktree", elsewhere);
    expect(await run()).toEqual([]);
    expect(readdirSync(elsewhere)).toEqual(["keep.txt"]);
    expect(git(repo, "rev-parse", "rf/integration")).toBe(head);
    expect(getSessionById(b)?.integrationState?.status).toBe("queued");
  });

  it("does not use an integration worktree that points into another repository", async () => {
    const { b } = await mergedAndWaiting();
    const other = reachableTempDir("rf-merge-repo-");
    git(other, "clone", "-q", "--no-local", shared(), other);
    git(other, "checkout", "-q", "-B", "rf/integration");
    writeFileSync(join(integration(), ".git"), `gitdir: ${join(other, ".git")}\n`);
    const before = git(other, "rev-parse", "HEAD");
    expect(await run()).toEqual([]);
    expect(git(other, "rev-parse", "HEAD")).toBe(before);
    expect(getSessionById(b)?.integrationState?.status).toBe("queued");
  });

  it.each(["the shared checkout", "another session's worktree"])("does not switch %s when the integration worktree is pointed at it", async (which) => {
    const { repo, b } = await mergedAndWaiting();
    let victim = repo;
    let gitDir = join(repo, ".git");
    if (which === "another session's worktree") {
      victim = join(reachableTempDir("rf-merge-session-"), "s-other");
      git(repo, "worktree", "add", "-q", "-b", "rf/session-other", victim, defaultBranch());
      gitDir = git(victim, "rev-parse", "--absolute-git-dir");
    }
    const branch = git(victim, "symbolic-ref", "HEAD");
    // Without its registration, git no longer says rf/integration is checked out elsewhere.
    rmSync(join(repo, ".git", "worktrees", "integration"), { recursive: true });
    writeFileSync(join(integration(), ".git"), `gitdir: ${gitDir}\n`);
    expect(await run()).toEqual([]);
    expect(git(victim, "symbolic-ref", "HEAD")).toBe(branch);
    expect(getSessionById(b)?.integrationState?.status).toBe("queued");
  });

  type Redirect = (input: { registration: string; session: string; sessionGitDir: string }) => void;
  const linked = (target: string, at: string) => {
    rmSync(at, { recursive: true });
    symlinkSync(target, at);
  };
  it.each<[string, Redirect]>([
    ["its folder is a link to a session's worktree", ({ session }) => linked(session, integration())],
    ["its .git is a link to a session's", ({ session }) => linked(join(session, ".git"), join(integration(), ".git"))],
    [
      "it takes over a session's git directory, back-pointer included",
      ({ sessionGitDir }) => {
        writeFileSync(join(integration(), ".git"), `gitdir: ${sessionGitDir}\n`);
        writeFileSync(join(sessionGitDir, "gitdir"), `${join(integration(), ".git")}\n`);
      }
    ],
    ["its index is a link to the shared checkout's", ({ registration }) => linked(join("..", "..", "index"), join(registration, "index"))]
  ])("touches no other checkout when %s", async (_name, redirect) => {
    const { repo, b } = await mergedAndWaiting();
    const session = join(reachableTempDir("rf-merge-session-"), "s-other");
    git(repo, "worktree", "add", "-q", "-b", "rf/session-other", session, defaultBranch());
    writeFileSync(join(session, "draft.txt"), "not committed\n");
    writeFileSync(join(repo, "staged.txt"), "staged\n");
    git(repo, "add", "staged.txt");
    const state = () => [repo, session].map((cwd) => `${git(cwd, "symbolic-ref", "HEAD")}\n${git(cwd, "status", "--porcelain")}`);
    const before = state();
    const registration = join(repo, ".git", "worktrees", "integration");
    // Detached, so that git no longer refuses to check rf/integration out a second time.
    writeFileSync(join(registration, "HEAD"), `${git(repo, "rev-parse", "rf/integration")}\n`);
    redirect({ registration, session, sessionGitDir: git(session, "rev-parse", "--absolute-git-dir") });
    expect(await run()).toEqual([]);
    // The third case rewrites the session's git directory itself; its files and branch must still be its own.
    expect(state()).toEqual(before);
    expect(getSessionById(b)?.integrationState?.status).toBe("queued");
  });

  it("runs no garbage-collection program as part of a merge", async () => {
    const { repo, b } = await mergedAndWaiting();
    const dir = reachableTempDir("rf-merge-gc-");
    const marker = join(dir, "ran");
    const hook = join(dir, "hook");
    writeFileSync(hook, `#!/bin/sh\ntouch '${marker}'\n`);
    chmodSync(hook, 0o755);
    expectCanLeaveMarker(marker, hook);
    for (const [key, value] of [["gc.auto", "1"], ["gc.autoPackLimit", "1"], ["gc.autoDetach", "false"], ["maintenance.autoDetach", "false"], ["gc.pruneExpire", "now"], ["gc.cruftPacks", "true"], ["gc.recentObjectsHook", hook]]) {
      git(repo, "-c", "gc.auto=0", "config", key, value);
    }
    // `gc --auto` samples this folder to decide whether there are too many loose objects.
    mkdirSync(join(repo, ".git", "objects", "17"), { recursive: true });
    for (let index = 0; index < 3; index += 1) writeFileSync(join(repo, ".git", "objects", "17", String(index).repeat(38)), "");
    expect(await run()).toEqual([{ sessionId: b, result: "merged" }]);
    expect(existsSync(marker)).toBe(false);
  });

  it("merges into rf/integration even when its worktree was switched to another branch", async () => {
    const { b } = await mergedAndWaiting();
    git(integration(), "checkout", "-q", "-b", "elsewhere", defaultBranch());
    expect(await run()).toEqual([{ sessionId: b, result: "merged" }]);
    expect(git(integration(), "rev-parse", "--abbrev-ref", "HEAD")).toBe("rf/integration");
    expect(merged()).toBe(both());
  });

  it("does not drop an accepted submodule change because the config hides submodules from diffs", async () => {
    const repo = setupRepo();
    const gitlink = (digit: string) => git(repo, "update-index", "--add", "--cacheinfo", `160000,${digit.repeat(40)},sub`);
    mkdirSync(join(repo, "sub"));
    gitlink("1");
    git(repo, "commit", "-q", "-m", "submodule");
    git(repo, "update-ref", `refs/remotes/origin/${defaultBranch()}`, "HEAD");
    git(repo, "checkout", "-q", "-b", "rf/session-a");
    gitlink("2");
    git(repo, "commit", "-q", "-m", "bump");
    git(repo, "checkout", "-q", defaultBranch());
    branchWith(repo, "rf/session-b", "b.txt", "b\n");
    const a = acceptedSession("rf/session-a");
    enqueueIntegration(a);
    await run();
    git(repo, "config", "diff.ignoreSubmodules", "all");
    const b = acceptedSession("rf/session-b");
    enqueueIntegration(b);
    expect(await run()).toEqual([{ sessionId: b, result: "merged" }]);
    expect(git(integration(), "rev-parse", "HEAD:sub")).toBe("2".repeat(40));
    expect(getProjectIntegrationState(PROJECT).mergedSessionIds).toEqual([a, b]);
  });

  it("does not let merge.directoryRenames move a file without asking", async () => {
    const { repo, b } = await mergedAndWaiting({
      base: { "d/one.txt": lines },
      a: { "d/one.txt": null, "e/one.txt": lines },
      b: { "d/new.txt": "new\n" }
    });
    git(repo, "config", "merge.directoryRenames", "true");
    expect(await run()).toEqual([expect.objectContaining({ sessionId: b, result: "conflict" })]);
  });
});
