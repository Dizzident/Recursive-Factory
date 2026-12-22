// The session's agent can change its worktree while the app walks it. `node:fs` is wrapped here to make that change at
// the worst moment: after the walk has seen a directory and before it opens it.
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { ownedPatternMayExist } from "@/lib/playbooks/owner-guidance";
import { makeTempDir } from "./temp";

const hooks = vi.hoisted(() => ({ opened: [] as string[], onEntry: undefined as ((name: string) => void) | undefined }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const opendirSync = ((path: string) => {
    hooks.opened.push(path);
    const directory = actual.opendirSync(path);
    return {
      readSync: () => {
        const entry = directory.readSync();
        if (entry) hooks.onEntry?.(entry.name);
        return entry;
      },
      closeSync: () => directory.closeSync()
    };
  }) as unknown as typeof actual.opendirSync;
  return { ...actual, default: { ...actual, opendirSync }, opendirSync };
});

describe("owned document search while the worktree changes", () => {
  it.each([
    ["the directory itself", "docs/sub", "sub"],
    ["a directory above it", "docs", "sub"]
  ])("does not open %s once it has become a symlink", (_label, swapped, trigger) => {
    const outside = makeTempDir("rf-owner-outside-");
    mkdirSync(join(outside, "sub"));
    writeFileSync(join(outside, "secret.md"), "x");
    writeFileSync(join(outside, "sub/secret.md"), "x");
    const root = makeTempDir("rf-owner-race-");
    mkdirSync(join(root, "docs/sub"), { recursive: true });

    hooks.opened.length = 0;
    hooks.onEntry = (name) => {
      if (name !== trigger) return;
      hooks.onEntry = undefined;
      renameSync(join(root, swapped), join(root, "moved"));
      symlinkSync(outside, join(root, swapped));
    };

    expect(ownedPatternMayExist(root, "docs/**")).toBe(false);
    expect(hooks.opened).toEqual([join(root, "docs")]);
  });
});
