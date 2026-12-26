// Which user deletes a temp folder when the host is root: the permission change and the recursive delete must both run
// as the folder's project user. The first test is real and needs root; the second runs everywhere and fakes root.
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createTempFolder, newTempName, prepareTempRoot, removeTempFolder } from "@/lib/agent-host/temp-folders";
import { makePassableTempDir } from "./temp";

const uid = process.getuid?.() ?? 0;
const gid = process.getgid?.() ?? 0;
const isRoot = uid === 0;
const USER = isRoot ? { uid: 65534, gid: 65534 } : { uid, gid };

function folder() {
  const root = join(makePassableTempDir("rf-temp-root-"), "rft");
  prepareTempRoot(root, uid);
  const record = { name: newTempName(), runtimeSessionId: "r", appSessionId: "s", projectId: "p", ...USER };
  return { root, record, path: createTempFolder(root, record) };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock("node:child_process");
  vi.resetModules();
});

describe("removing a temp folder with a root host", () => {
  it.skipIf(!isRoot)("changes permissions and deletes only as the project's user, never as root (root only)", async () => {
    const { root, record, path } = folder();
    // Root's, inside the user's folder: only a process with root's uid or gid can change or delete what is in them.
    // The one open to root's group is listed first, so the delete reaches it before it fails on the other.
    const plant = (name: string, mode: number) => {
      const dir = join(path, name);
      mkdirSync(dir);
      writeFileSync(join(dir, "file"), "x");
      chownSync(dir, 0, 0);
      chmodSync(dir, mode);
      return dir;
    };
    const rootGroup = plant("a-root-group", 0o770);
    const rootOwned = plant("b-root-owned", 0o500);

    await expect(removeTempFolder(root, 0, record)).rejects.toThrow();
    expect(existsSync(join(rootGroup, "file"))).toBe(true);
    expect(existsSync(join(rootOwned, "file"))).toBe(true);
    expect(lstatSync(rootOwned).mode & 0o7777).toBe(0o500);
  });

  it("starts both processes with the record's uid and gid (root faked)", async () => {
    const { root, record, path } = folder();
    const started: Array<{ command: string; uid?: number; gid?: number }> = [];
    vi.resetModules();
    vi.doMock("node:child_process", async (original) => {
      const actual = await original<typeof import("node:child_process")>();
      const spawn = (command: string, args: string[], options: Parameters<typeof actual.spawn>[2]) => {
        started.push({ command: basename(command), uid: options.uid, gid: options.gid });
        // The switch itself is dropped: a test that is not root cannot make it.
        const rest = { ...options };
        delete rest.uid;
        delete rest.gid;
        return actual.spawn(command, args, rest);
      };
      return { ...actual, default: { ...actual, spawn }, spawn };
    });
    const fresh = await import("@/lib/agent-host/temp-folders");
    vi.spyOn(process, "getuid").mockReturnValue(0);

    await fresh.removeTempFolder(root, uid, record);
    expect(started).toEqual([
      { command: "chmod", ...USER },
      { command: basename(process.execPath), ...USER }
    ]);
    expect(existsSync(path)).toBe(false);
  });
});
