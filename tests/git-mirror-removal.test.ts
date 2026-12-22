import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fetchBranchFromGitHub, removeGitMirrors, setGitRemoteUrlForTests } from "@/lib/git-network";

import { mirrorExists, mirrorPath, seedMirror, stubMirrorRoot } from "./git-mirror-helpers";
import { makeTempDir } from "./temp";

const PROJECT = "p-mirrors";
const REPOSITORY = { owner: "Octo", name: "Module" };
/** Each folder removal passes through, outermost first. */
const FOLDERS = ["mirror root", "mirrors/", "project folder", "repository folder"] as const;

let root: string;
let mirror: string;

const folders = () => [root, join(root, "mirrors"), join(root, "mirrors", PROJECT), mirror];
const removeProject = () => removeGitMirrors({ projectId: PROJECT, otherProjectIds: [] });
const removeRepository = () => removeGitMirrors({ projectId: PROJECT, repository: REPOSITORY, otherProjectIds: [] });

beforeEach(() => {
  root = stubMirrorRoot();
  mirror = seedMirror(root, PROJECT, REPOSITORY.owner, REPOSITORY.name);
});

afterEach(() => {
  vi.doUnmock("node:fs");
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("removeGitMirrors", () => {
  it("removes one repository's mirror and leaves the others", () => {
    const sibling = seedMirror(root, PROJECT, "Octo", "other");
    const elsewhere = seedMirror(root, "p-elsewhere", REPOSITORY.owner, REPOSITORY.name);

    expect(removeRepository()).toBe("removed");

    expect(existsSync(mirror)).toBe(false);
    expect(mirrorExists(sibling)).toBe(true);
    expect(mirrorExists(elsewhere)).toBe(true);
  });

  it("removes a project's mirrors and no other project's", () => {
    const elsewhere = seedMirror(root, "p-elsewhere", "Octo", "module");

    expect(removeGitMirrors({ projectId: PROJECT, otherProjectIds: ["p-elsewhere", PROJECT] })).toBe("removed");

    expect(existsSync(dirname(mirror))).toBe(false);
    expect(mirrorExists(elsewhere)).toBe(true);
  });

  it("does nothing when the folder is absent, the mirror root included", () => {
    expect(removeGitMirrors({ projectId: "p-never-cloned", otherProjectIds: [] })).toBe("absent");
    expect(removeGitMirrors({ projectId: PROJECT, repository: { owner: "Octo", name: "missing" }, otherProjectIds: [] })).toBe("absent");
    vi.stubEnv("RF_GIT_MIRROR_ROOT", join(root, "nowhere"));
    expect(removeProject()).toBe("absent");
    expect(existsSync(join(root, "nowhere"))).toBe(false);
    expect(mirrorExists(mirror)).toBe(true);
  });

  it.each(["", ".", "..", "../p-mirrors", "p-mirrors/..", "p mirrors", "p.mirrors"])("refuses the project id %j", (projectId) => {
    expect(removeGitMirrors({ projectId, otherProjectIds: [] })).toBe("refused");
    expect(mirrorExists(mirror)).toBe(true);
  });

  it.each([
    ["", "Module"],
    ["Octo", ""],
    ["..", "Module"],
    ["Octo", ".."],
    ["Octo", "."],
    ["Octo/..", "Module"],
    ["Octo", "../../p-mirrors"],
    ["Oc_to", "Module"]
  ])("refuses the repository %j/%j", (owner, name) => {
    expect(removeGitMirrors({ projectId: PROJECT, repository: { owner, name }, otherProjectIds: [] })).toBe("refused");
    expect(mirrorExists(mirror)).toBe(true);
  });

  it("refuses a folder another stored project id also maps to", () => {
    const shared = seedMirror(root, "a-b", "Octo", "module");

    expect(removeGitMirrors({ projectId: "a-b", otherProjectIds: ["A.b"] })).toBe("refused");
    expect(removeGitMirrors({ projectId: "a-b", repository: REPOSITORY, otherProjectIds: ["A-B"] })).toBe("refused");
    expect(mirrorExists(shared)).toBe(true);
  });

  describe.each(FOLDERS.map((label, index) => [label, index] as const))("with a symlink in place of the %s", (_label, index) => {
    /** Moves the folder outside the mirror root and links to it, so following the link would delete the mirror. */
    function swap() {
      const link = folders()[index];
      const target = join(makeTempDir("rf-victim-"), "target");
      renameSync(link, target);
      symlinkSync(target, link);
      return { link, survivor: join(target, ...mirror.slice(link.length + 1).split("/"), "HEAD") };
    }

    it("refuses the repository removal and keeps the target", () => {
      const { link, survivor } = swap();

      expect(removeRepository()).toBe("refused");

      expect(existsSync(survivor)).toBe(true);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
    });

    it.runIf(index < 3)("refuses the project removal and keeps the target", () => {
      const { link, survivor } = swap();

      expect(removeProject()).toBe("refused");

      expect(existsSync(survivor)).toBe(true);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
    });
  });

  it("refuses when the mirror root is swapped for a symlink after the first checks", async () => {
    const victim = makeTempDir("rf-victim-");
    const survivor = mirrorPath(victim, PROJECT, REPOSITORY.owner, REPOSITORY.name);
    seedMirror(victim, PROJECT, REPOSITORY.owner, REPOSITORY.name);
    const moved = join(makeTempDir("rf-moved-"), "root");
    let swapped = false;
    vi.resetModules();
    vi.doMock("node:fs", async () => {
      const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
      const swappingLstat = ((path: string, options: never) => {
        const stat = actual.lstatSync(path, options);
        // The project folder is the last one the first checks look at.
        if (!swapped && path === join(root, "mirrors", PROJECT)) {
          swapped = true;
          actual.renameSync(root, moved);
          actual.symlinkSync(victim, root);
        }
        return stat;
      }) as typeof actual.lstatSync;
      return { ...actual, lstatSync: swappingLstat, default: { ...actual, lstatSync: swappingLstat } };
    });
    const fresh = await import("@/lib/git-network");

    expect(fresh.removeGitMirrors({ projectId: PROJECT, otherProjectIds: [] })).toBe("refused");

    expect(swapped).toBe(true);
    expect(mirrorExists(survivor)).toBe(true);
    expect(mirrorExists(mirrorPath(moved, PROJECT, REPOSITORY.owner, REPOSITORY.name))).toBe(true);
  });

  it.each([
    [0, 0o770],
    [0, 0o707],
    [1, 0o731],
    [1, 0o713],
    [2, 0o720],
    [2, 0o702]
  ])("refuses folder %i when it has mode %i", (index, mode) => {
    chmodSync(folders()[index], mode);

    expect(removeProject()).toBe("refused");
    expect(removeRepository()).toBe("refused");

    expect(mirrorExists(mirror)).toBe(true);
  });

  it("refuses folders the app's user does not own", () => {
    const uid = process.getuid!();
    vi.spyOn(process, "getuid").mockReturnValue(uid + 1);

    expect(removeProject()).toBe("refused");
    expect(mirrorExists(mirror)).toBe(true);
  });

  it("removes a link inside a mirror without touching its target", () => {
    const victim = makeTempDir("rf-victim-");
    writeFileSync(join(victim, "keep"), "kept");
    symlinkSync(victim, join(mirror, "objects"));
    symlinkSync(join(victim, "keep"), join(mirror, "config"));

    expect(removeRepository()).toBe("removed");

    expect(existsSync(mirror)).toBe(false);
    expect(readFileSync(join(victim, "keep"), "utf8")).toBe("kept");
  });

  it("removes a project whose repository folder is a symlink without following it", () => {
    const target = join(makeTempDir("rf-victim-"), "target");
    renameSync(mirror, target);
    symlinkSync(target, mirror);

    expect(removeProject()).toBe("removed");

    expect(existsSync(dirname(mirror))).toBe(false);
    expect(mirrorExists(target)).toBe(true);
  });

  it("reports a removal that fails instead of throwing", async () => {
    vi.resetModules();
    vi.doMock("node:fs", async () => {
      const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
      const rmSync = () => {
        throw new Error("EBUSY");
      };
      return { ...actual, rmSync, default: { ...actual, rmSync } };
    });
    const fresh = await import("@/lib/git-network");

    expect(fresh.removeGitMirrors({ projectId: PROJECT, otherProjectIds: [] })).toBe("failed");
    expect(mirrorExists(mirror)).toBe(true);
  });
});

describe("the mirror layout the removal trusts", () => {
  afterEach(() => {
    setGitRemoteUrlForTests(undefined);
  });

  it("leaves the root, mirrors/ and the project folder owned by the app and not writable by others", () => {
    vi.stubEnv("RF_STRICT_PROJECT_USERS", "0");
    // The fetch fails: only the folders the operation makes are of interest.
    setGitRemoteUrlForTests(() => join(root, "no-such-remote"));
    const created = join(root, "created");
    mkdirSync(created);
    chmodSync(created, 0o777);
    vi.stubEnv("RF_GIT_MIRROR_ROOT", created);

    const result = fetchBranchFromGitHub(
      {
        projectId: PROJECT,
        accessToken: "token",
        hardeningArgs: [],
        checkout: () => ({ status: 0, stdout: "", stderr: "" }),
        makeDirectory: () => ({ status: 0, stdout: "", stderr: "" }),
        unsafeConfig: () => undefined
      },
      { repository: REPOSITORY, checkoutPath: root, branch: "main" }
    );

    expect(result.ok).toBe(false);
    for (const path of [created, join(created, "mirrors"), join(created, "mirrors", PROJECT)]) {
      const stat = lstatSync(path);
      expect(stat.isDirectory(), path).toBe(true);
      expect(stat.uid, path).toBe(process.getuid!());
      expect(stat.mode & 0o022, path).toBe(0);
    }
    expect(mirrorExists(mirrorPath(created, PROJECT, REPOSITORY.owner, REPOSITORY.name))).toBe(true);
    expect(removeProject()).toBe("removed");
  });
});
