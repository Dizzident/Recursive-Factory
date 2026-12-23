import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { removeInProjectLater, statProjectFiles } from "@/lib/project-files";
import { makePassableTempDir } from "./temp";

// Without root there is no second user and the helper runs as the tests' own; as root it runs as this uid.
const owner = { uid: process.getuid?.() === 0 ? 65534 : (process.getuid?.() ?? 0), gid: process.getgid?.() === 0 ? 65534 : (process.getgid?.() ?? 0) };

function tree() {
  const base = makePassableTempDir("rf-remove-");
  const root = join(base, "root");
  const outside = join(base, "outside");
  mkdirSync(join(root, "doomed"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, "keep.txt"), "keep");
  // As root the helper runs as `owner`, which must own what it removes.
  if (process.getuid?.() === 0) execFileSync("chown", ["-R", `${owner.uid}:${owner.gid}`, base]);
  return { base, root, outside };
}

describe("removeInProjectLater", () => {
  it("removes a folder and a link inside it, not what the link points to", async () => {
    const { root, outside } = tree();
    symlinkSync(outside, join(root, "doomed", "out"));
    await removeInProjectLater(owner, root, "doomed");
    expect(existsSync(join(root, "doomed"))).toBe(false);
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
    await removeInProjectLater(owner, root, "doomed");
  });

  it("removes a target that is a link as a link", async () => {
    const { root, outside } = tree();
    symlinkSync(outside, join(root, "linked"));
    await removeInProjectLater(owner, root, "linked");
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
    expect(statProjectFiles(owner, [join(root, "linked")])).toEqual([null]);
  });

  it("refuses a root that is a link, and a target outside it", async () => {
    const { base, root, outside } = tree();
    symlinkSync(outside, join(base, "root-link"));
    await expect(removeInProjectLater(owner, join(base, "root-link"), "keep.txt")).rejects.toMatchObject({ code: "outside" });
    await expect(removeInProjectLater(owner, root, join(outside, "keep.txt"))).rejects.toMatchObject({ code: "outside" });
    symlinkSync(outside, join(root, "way-out"));
    await expect(removeInProjectLater(owner, root, "way-out/keep.txt")).rejects.toMatchObject({ code: "outside" });
    expect(existsSync(join(outside, "keep.txt"))).toBe(true);
  });

  it("reports the kind of each path without following links", () => {
    const { root, outside } = tree();
    symlinkSync(outside, join(root, "link"));
    writeFileSync(join(root, "file"), "");
    const found = statProjectFiles(owner, [join(root, "doomed"), join(root, "file"), join(root, "link"), join(root, "none")]);
    expect(found.map((entry) => entry?.kind)).toEqual(["directory", "file", "link", undefined]);
  });
});
