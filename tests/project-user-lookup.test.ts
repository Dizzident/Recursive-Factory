import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeTempDir } from "./temp";

// The host's account files are stood in for by `host.etc`; no test reads or changes the real ones.
const host = vi.hoisted(() => ({ etc: "", runs: [] as string[] }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const readFileSync = (path: unknown, ...rest: unknown[]) => {
    const target = host.etc && typeof path === "string" && /^\/etc\/(passwd|group|nsswitch\.conf)$/.test(path) ? path.replace("/etc", host.etc) : path;
    return (actual.readFileSync as (...args: unknown[]) => unknown)(target, ...rest);
  };
  // Changing owners needs root.
  return { ...actual, readFileSync, chownSync: () => undefined };
});

// Every program the runtime starts is recorded and none is run: getent knows nobody, and creating works.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const spawnSync = (command: string, args: string[]) => {
    host.runs.push([command, ...args].join(" "));
    return { status: command === "getent" ? 2 : 0, stdout: "", stderr: "" };
  };
  return { ...actual, spawnSync };
});

const PROJECT_ID = "p-account-lookup";
type Runtime = typeof import("@/lib/project-user-runtime");

let runtime: Runtime;
let root: string;

function writeEtc(files: { passwd?: string; group?: string; nsswitch?: string }): void {
  if (files.passwd !== undefined) writeFileSync(join(host.etc, "passwd"), files.passwd);
  if (files.group !== undefined) writeFileSync(join(host.etc, "group"), files.group);
  if (files.nsswitch !== undefined) writeFileSync(join(host.etc, "nsswitch.conf"), files.nsswitch);
}

const FILES_FIRST = "# local first\npasswd:         files systemd\ngroup:          files\n";

beforeEach(async () => {
  root = makeTempDir("rf-account-lookup-");
  host.etc = join(root, "etc");
  host.runs.length = 0;
  mkdirSync(host.etc);
  writeEtc({ passwd: "root:x:0:0:root:/root:/bin/bash\n", group: "root:x:0:\n", nsswitch: FILES_FIRST });
  // tests/setup.ts has already loaded the runtime with the real node:fs; load it again with the mock.
  vi.resetModules();
  runtime = await import("@/lib/project-user-runtime");
  vi.stubEnv("RF_SOURCE_CODE_ROOT", join(root, "code"));
  vi.stubEnv("RF_USER_HOME_ROOT", join(root, "homes"));
  vi.stubEnv("RF_SHARED_GID", "");
  vi.spyOn(process, "getuid").mockReturnValue(0);
});

afterEach(() => {
  host.etc = "";
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("looking a project user up as root", () => {
  /** Writes the account files as `useradd` would leave them, and returns the identity. */
  function createAccount(uidOffset = 0) {
    const identity = runtime.resolveProjectUnixIdentity(PROJECT_ID);
    const uid = identity.uid + uidOffset;
    writeEtc({
      passwd: `root:x:0:0:root:/root:/bin/bash\n${identity.username}:x:${uid}:${uid}::${identity.homeDir}:/bin/bash\n`,
      group: `root:x:0:\n${identity.username}:x:${uid}:\n`
    });
    // Written when the user was first made; without it the identity is written here, by a process of its own.
    mkdirSync(identity.homeDir, { recursive: true });
    writeFileSync(join(identity.homeDir, ".gitconfig"), "");
    host.runs.length = 0;
    return identity;
  }

  it("starts no program for a user and group that are in the local files", () => {
    const identity = createAccount();

    expect(runtime.ensureProjectUnixIdentity(PROJECT_ID)).toEqual(identity);
    expect(host.runs).toEqual([]);
  });

  it("asks getent, and creates the user again, once the user has been removed", () => {
    const identity = createAccount();
    runtime.ensureProjectUnixIdentity(PROJECT_ID);
    writeEtc({ passwd: "root:x:0:0:root:/root:/bin/bash\n", group: "root:x:0:\n" });

    runtime.ensureProjectUnixIdentity(PROJECT_ID);

    expect(host.runs).toContain(`getent passwd ${identity.username}`);
    expect(host.runs).toContain(`groupadd -g ${identity.gid} ${identity.username}`);
    expect(host.runs.filter((run) => run.startsWith("useradd "))).toHaveLength(1);
  });

  it("still refuses a user that was recreated with other ids after an earlier lookup", () => {
    createAccount();
    runtime.ensureProjectUnixIdentity(PROJECT_ID);
    createAccount(1);

    expect(() => runtime.ensureProjectUnixIdentity(PROJECT_ID)).toThrow("mismatched uid/gid");
  });

  it("asks getent when another source comes before the local files", () => {
    const identity = createAccount();
    writeEtc({ nsswitch: "passwd: sss files\ngroup: sss files\n" });

    runtime.ensureProjectUnixIdentity(PROJECT_ID);

    expect(host.runs).toContain(`getent passwd ${identity.username}`);
    expect(host.runs).toContain(`getent group ${identity.gid}`);
  });
});

describe("readLocalAccount", () => {
  const PASSWD = "a:x:10:11::/home/a:/bin/sh\nb:x:12:13::/home/b:/bin/sh\n";
  const read = (database: "passwd" | "group", key: string) => runtime.readLocalAccount(database, key, host.etc);

  beforeEach(() => writeEtc({ passwd: PASSWD, group: "g:x:20:\n" }));

  it("finds an entry by name or by id", () => {
    expect(read("passwd", "b")).toEqual(["b", "x", "12", "13", "", "/home/b", "/bin/sh"]);
    expect(read("passwd", "10")?.[0]).toBe("a");
    expect(read("group", "g")?.[2]).toBe("20");
    expect(read("group", "20")?.[0]).toBe("g");
  });

  it("leaves a missing entry to getent", () => {
    expect(read("passwd", "c")).toBeUndefined();
    // An id is matched against the user id, never the group id.
    expect(read("passwd", "11")).toBeUndefined();
  });

  it.each([
    ["has another source first", "passwd: ldap files\n"],
    ["uses compat", "passwd: compat\n"],
    ["has an action on files", "passwd: files [SUCCESS=continue] ldap\n"],
    ["only comments files out", "passwd: ldap # files\n"],
    ["has no line for the database", "group: files\n"],
    ["has two lines for the database", "passwd: files\npasswd: ldap\n"]
  ])("leaves it to getent when nsswitch.conf %s", (_name, nsswitch) => {
    writeEtc({ nsswitch });
    expect(read("passwd", "a")).toBeUndefined();
  });

  it.each([
    ["too few fields", "a:x:10:11\n"],
    ["an id that is not a number", "a:x:ten:11::/home/a:/bin/sh\n"],
    ["an empty group id", "a:x:10:::/home/a:/bin/sh\n"]
  ])("leaves an entry with %s to getent", (_name, passwd) => {
    writeEtc({ passwd });
    expect(read("passwd", "a")).toBeUndefined();
  });

  it("leaves it to getent when a file cannot be read", () => {
    expect(runtime.readLocalAccount("passwd", "a", join(host.etc, "missing"))).toBeUndefined();
  });
});
