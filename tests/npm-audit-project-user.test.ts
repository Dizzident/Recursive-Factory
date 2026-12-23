import { spawnSync } from "node:child_process";
import type * as ChildProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { chownSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { resolveProjectClaudeOAuthTokenPath } from "@/lib/claude/oauth-token-store";
import { MAINTENANCE_ENV_KEYS } from "@/lib/maintenance-command";
import { makePassableTempDir, makeTempDir } from "./temp";

const PROJECT_ID = "p-npm-audit";
const REPORT = JSON.stringify({ metadata: { vulnerabilities: { high: 1, total: 1 } }, vulnerabilities: { lodash: { severity: "high", isDirect: true, via: [{ title: "Prototype pollution" }], fixAvailable: true } } });
const PACKAGE_JSON = '{"name":"committed","version":"1.0.0"}';
const LOCK_JSON = '{"name":"committed","lockfileVersion":3,"packages":{}}';

// Made-up values under the names that must not reach git or npm.
const PLANTED: Record<string, string> = {
  SOME_VENDOR_KEY: "planted-vendor",
  NPM_TOKEN: "planted-npm-token",
  DEPLOY_HOOK_TOKEN: "planted-hook",
  npm_config_fund: "planted-fund",
  RF_PLANTED_SETTING: "planted-rf",
  SESSION_SECRET: "planted-session",
  APP_ENCRYPTION_KEY: "planted-encryption",
  GITHUB_TOKEN: "planted-github",
  CLAUDE_CODE_OAUTH_TOKEN: "planted-oauth",
  ANTHROPIC_API_KEY: "planted-api-key"
};
const STORED_LOGIN = "sk-ant-oat01-PLANTEDSTOREDLOGIN000000000000";
const APP_HOME = "/planted-app-home";

interface Call {
  command: string;
  args: string[];
  options: { cwd?: string; env: Record<string, string>; uid?: number; gid?: number; stdio: unknown[] };
  /** What the temp folder looked like when npm ran. */
  seen?: { files: Record<string, string>; modes: Record<string, number>; userConfig: string; temp: string[] };
}

interface Reply {
  stdout?: string;
  stderr?: string;
  status?: number | null;
  spawnError?: string;
  hang?: boolean;
  /** Written to piped stdout as a separate chunk after `stdout`. */
  later?: string;
}

let calls: Call[] = [];
let replies: { npm: Reply; config: Reply; tree: Reply; blob: Record<string, Reply> };
let realGit = false;

let killed: string[] = [];

function fakeChild(reply: Reply, command: string) {
  const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; pid?: number; kill: () => void };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => {
    killed.push(command);
    setImmediate(() => child.emit("close", null));
  };
  setImmediate(() => {
    if (reply.spawnError) {
      child.emit("error", new Error(reply.spawnError));
      return;
    }
    child.stdout.write(reply.stdout ?? "");
    if (reply.later && !child.stdout.destroyed) child.stdout.write(reply.later);
    if (!child.stderr.destroyed) child.stderr.write(reply.stderr ?? "");
    if (!reply.hang) setImmediate(() => child.emit("close", reply.status === undefined ? 0 : reply.status));
  });
  return child;
}

function observe(args: string[]): Call["seen"] {
  const copy = args[args.indexOf("--prefix") + 1];
  const temp = dirname(copy);
  const userConfig = args[args.indexOf("--userconfig") + 1];
  const files = Object.fromEntries(readdirSync(copy).map((name) => [name, readFileSync(join(copy, name), "utf8")]));
  const modes = Object.fromEntries(
    [temp, copy, userConfig, ...readdirSync(temp).map((name) => join(temp, name)), ...Object.keys(files).map((name) => join(copy, name))].map((path) => [
      path === temp ? "." : path.slice(temp.length + 1),
      statSync(path).mode & 0o777
    ])
  );
  return { files, modes, userConfig: readFileSync(userConfig, "utf8"), temp: readdirSync(temp).sort() };
}

async function load() {
  vi.resetModules();
  const real = await vi.importActual<typeof ChildProcess>("node:child_process");
  vi.doMock("node:child_process", () => ({
    ...real,
    spawn: (command: string, args: string[], options: Call["options"]) => {
      const call: Call = { command, args, options };
      calls.push(call);
      if (command === "npm") {
        call.seen = observe(args);
        return fakeChild(replies.npm, command);
      }
      if (realGit) return real.spawn(command, args, options as never);
      const name = args.at(-1) ?? "";
      const reply = args.includes("config") ? replies.config : args.includes("ls-tree") ? replies.tree : (replies.blob[name.replace("HEAD:", "")] ?? { status: 128 });
      return fakeChild(reply, command);
    }
  }));
  const security = await import("@/lib/playbooks/collectors/security");
  const runtime = await import("@/lib/project-user-runtime");
  return { ...security, ...runtime };
}

function checkout() {
  const root = makePassableTempDir("rf-audit-repo-");
  writeFileSync(join(root, "package.json"), PACKAGE_JSON);
  writeFileSync(join(root, "package-lock.json"), LOCK_JSON);
  return root;
}

function context(root: string) {
  return { project: { id: PROJECT_ID } as never, playbook: { id: "x", windowHours: 1 }, now: new Date(), repoRoot: root };
}

function auditTempDirs() {
  return readdirSync(tmpdir()).filter((name) => name.startsWith("rf-npm-audit-"));
}

beforeEach(() => {
  calls = [];
  killed = [];
  realGit = false;
  replies = {
    npm: { stdout: REPORT, status: 1 },
    config: { stdout: "core.bare=false\n" },
    tree: { stdout: "" },
    blob: { "package.json": { stdout: PACKAGE_JSON }, "package-lock.json": { stdout: LOCK_JSON } }
  };
  vi.stubEnv("RF_USER_HOME_ROOT", makePassableTempDir("rf-audit-homes-"));
  vi.stubEnv("RF_SOURCE_CODE_ROOT", makePassableTempDir("rf-audit-code-"));
  // The app's own npm config is read by the audit: none of the host's (`npm test` sets npm_config_*) may count.
  for (const name of Object.keys(process.env)) if (/^npm_config_|proxy$/i.test(name)) vi.stubEnv(name, undefined);
  vi.stubEnv("HOME", makeTempDir("rf-audit-app-home-"));
  vi.stubEnv("PREFIX", makeTempDir("rf-audit-prefix-"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.doUnmock("node:child_process");
  vi.resetModules();
});

describe("npm audit runs as the project's user", () => {
  it("runs every git and npm process as that user with only the approved environment", async () => {
    const { collectNpmAudit, resolveProjectUnixIdentity } = await load();
    const identity = resolveProjectUnixIdentity(PROJECT_ID);
    for (const [name, value] of Object.entries(PLANTED)) vi.stubEnv(name, value);
    vi.stubEnv("HOME", APP_HOME);
    const tokenPath = resolveProjectClaudeOAuthTokenPath(identity.homeDir);
    mkdirSync(dirname(tokenPath), { recursive: true });
    writeFileSync(tokenPath, `${STORED_LOGIN}\n`);

    const text = await collectNpmAudit(context(checkout()));

    expect(text).toContain("lodash [high]");
    expect(calls.map((call) => call.command)).toEqual(["git", "git", "git", "git", "npm"]);
    const allowed = new Set([...MAINTENANCE_ENV_KEYS, "USER", "LOGNAME"]);
    for (const { options } of calls) {
      expect(options.uid).toBe(identity.uid);
      expect(options.gid).toBe(identity.gid);
      expect(options.env.HOME).toBe(identity.homeDir);
      expect(options.env.USER).toBe(identity.username);
      expect(options.env.LOGNAME).toBe(identity.username);
      expect(Object.keys(options.env).filter((name) => /proxy$/i.test(name))).toEqual([]);
      expect(Object.keys(options.env).filter((name) => !allowed.has(name))).toEqual([]);
      const values = Object.values(options.env).join("\n");
      for (const value of [...Object.values(PLANTED), STORED_LOGIN, APP_HOME]) expect(values).not.toContain(value);
    }
    const npm = calls.at(-1)!;
    expect(npm.args[npm.args.indexOf("--cache") + 1]).toBe(join(identity.homeDir, ".npm"));
    expect(npm.args).toEqual(expect.arrayContaining(["audit", "--json", "--package-lock-only"]));
  });

  it("audits a copy that holds only the two package files and removes it afterwards", async () => {
    const { collectNpmAudit } = await load();
    const root = checkout();
    writeFileSync(join(root, ".npmrc"), "cache=/planted\n");
    await collectNpmAudit(context(root));

    const npm = calls.at(-1)!;
    const copy = npm.args[npm.args.indexOf("--prefix") + 1];
    expect(copy).not.toContain(root);
    expect(npm.options.cwd).toBe(copy);
    expect(npm.seen!.files).toEqual({ "package.json": PACKAGE_JSON, "package-lock.json": LOCK_JSON });
    expect(npm.seen!.userConfig).toBe("");
    // No file receives a child's output: the folder holds what the app wrote, and every stdout is a pipe.
    expect(npm.seen!.temp).toEqual(["copy", "npmrc"]);
    expect(npm.seen!.modes).toMatchObject({ ".": 0o750, copy: 0o750, npmrc: 0o640, "copy/package.json": 0o640, "copy/package-lock.json": 0o640 });
    for (const call of calls) expect(call.options.stdio).toEqual(["ignore", "pipe", "pipe"]);
    expect(basename(dirname(copy))).toMatch(/^rf-npm-audit-/);
    expect(existsSync(dirname(copy))).toBe(false);
  });

  const unknown: Array<[string, () => void]> = [
    ["a committed shrinkwrap", () => (replies.tree = { stdout: "npm-shrinkwrap.json\n" })],
    ["an unreadable tree", () => (replies.tree = { status: 128 })],
    ["empty output", () => (replies.npm = { stdout: "", status: 1, stderr: "ENOTFOUND registry.npmjs.org" })],
    ["a spawn error", () => (replies.npm = { spawnError: "spawn npm ENOENT" })],
    ["a signal", () => (replies.npm = { stdout: REPORT, status: null })],
    ["an unsafe git config", () => (replies.config = { stdout: "url.https://planted@example.invalid/.insteadof=https://\n" })],
    ["an unreadable git config", () => (replies.config = { status: 128 })],
    ["a file missing at HEAD", () => delete replies.blob["package-lock.json"]],
    ["oversize package.json", () => (replies.blob["package.json"] = { stdout: " ".repeat(1024 * 1024 + 1) })],
    ["an oversize report", () => (replies.npm = { stdout: REPORT + " ".repeat(10 * 1024 * 1024), status: 1 })],
    ["a cut config list", () => (replies.config = { stdout: "a.b=c\n".repeat(40_000) })],
    ["npm's error JSON", () => (replies.npm = { stdout: JSON.stringify({ error: { code: "ENOAUDIT" } }), status: 1 })],
    ["JSON that is not an object", () => (replies.npm = { stdout: "null", status: 0 })]
  ];
  for (const [name, arrange] of unknown) {
    it(`reads ${name} as unknown and removes the temp folder`, async () => {
      const { collectNpmAudit } = await load();
      arrange();
      const before = auditTempDirs();
      const text = await collectNpmAudit(context(checkout()));
      expect(text).toContain("Treat as unknown, not as clean");
      expect(text).not.toContain("planted@");
      expect(text).not.toContain("total");
      expect(auditTempDirs()).toEqual(before);
    });
  }

  it("reads a timeout as unknown", async () => {
    const { collectNpmAudit } = await load();
    replies.npm = { stdout: REPORT, hang: true };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = collectNpmAudit(context(checkout()));
      await vi.waitFor(() => expect(calls.at(-1)?.command).toBe("npm"));
      await vi.advanceTimersByTimeAsync(90_000);
      expect(await pending).toContain("Treat as unknown, not as clean");
    } finally {
      vi.useRealTimers();
    }
  });

  const proxyNames = [
    ...["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY"].flatMap((name) => [name, name.toLowerCase()]),
    ...["proxy", "http_proxy", "https_proxy", "https-proxy", "noproxy", "no_proxy"].flatMap((name) => [`npm_config_${name}`, `NPM_CONFIG_${name.toUpperCase()}`])
  ];
  for (const name of proxyNames) {
    for (const value of ["http://planted-proxy.invalid:3128", "http://planted-user:planted-pass@proxy.invalid", "planted.invalid"]) {
      it(`starts nothing, prints no value and reads as unknown when ${name} is ${value}`, async () => {
        const { collectNpmAudit } = await load();
        vi.stubEnv(name, value);
        const printed: string[] = [];
        const keep = (chunk: unknown) => (printed.push(String(chunk)), true);
        const spies = [vi.spyOn(process.stdout, "write").mockImplementation(keep), vi.spyOn(process.stderr, "write").mockImplementation(keep)];
        for (const method of ["log", "info", "warn", "error", "debug"] as const) spies.push(vi.spyOn(console, method).mockImplementation(keep) as never);
        let text: string;
        try {
          text = await collectNpmAudit(context(checkout()));
        } finally {
          for (const spy of spies) spy.mockRestore();
        }
        expect(text).toContain("Treat as unknown, not as clean");
        expect(text).not.toContain("planted");
        expect(printed.join("")).not.toContain("planted");
        expect(calls).toEqual([]);
      });
    }
  }

  it("still audits when a proxy variable is set but empty", async () => {
    const { collectNpmAudit } = await load();
    vi.stubEnv("HTTPS_PROXY", "");
    vi.stubEnv("npm_config_noproxy", "");
    expect(await collectNpmAudit(context(checkout()))).toContain("lodash [high]");
  });

  const refused = [
    "registry=https://planted.invalid/",
    "cafile=/planted/ca.pem",
    "  @acme:registry = https://planted.invalid/",
    "ca[]=planted",
    "ca=planted",
    "//planted.invalid/:cafile=/planted/ca.pem",
    "proxy=http://planted.invalid",
    "https-proxy=http://planted.invalid",
    "noproxy=planted.invalid",
    "\uFEFFregistry=https://planted.invalid/",
    "save-exact=true\rregistry=https://planted.invalid/",
    "registry;note=https://planted.invalid/",
    '"registry"=https://planted.invalid/',
    "'cafile'=/planted/ca.pem",
    "${UNSET_PREFIX?}registry=https://planted.invalid/"
  ];
  for (const file of [".npmrc", "etc/npmrc"]) {
    for (const line of refused) {
      it(`reads ${file} holding ${JSON.stringify(line)} as unknown and does not start npm`, async () => {
        const { collectNpmAudit } = await load();
        const root = checkout();
        mkdirSync(join(root, "etc"));
        writeFileSync(join(root, file), `# settings\n${line}\n`);
        const text = await collectNpmAudit(context(root));
        expect(text).toContain("Treat as unknown, not as clean");
        expect(text).not.toContain("planted");
        expect(calls.filter((call) => call.command === "npm")).toEqual([]);
      });
    }
  }

  it("reads a linked .npmrc as unknown and does not start npm", async () => {
    const { collectNpmAudit } = await load();
    const root = checkout();
    writeFileSync(join(root, "elsewhere"), "save-exact=true\n");
    symlinkSync(join(root, "elsewhere"), join(root, ".npmrc"));
    expect(await collectNpmAudit(context(root))).toContain("Treat as unknown, not as clean");
    expect(calls.filter((call) => call.command === "npm")).toEqual([]);
  });

  it("still audits with an .npmrc that sets no registry, CA or proxy", async () => {
    const { collectNpmAudit } = await load();
    const root = checkout();
    writeFileSync(join(root, ".npmrc"), "# registry=https://old.invalid/\n; cafile=/old\nsave-exact=true\nengine-strict=true\n//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n");
    expect(await collectNpmAudit(context(root))).toContain("lodash [high]");
  });

  it("audits what is committed, not an uncommitted edit (real git, fake npm)", async () => {
    const { collectNpmAudit, resolveProjectUnixIdentity, ensureProjectUnixIdentity } = await load();
    const root = checkout();
    const git = (...args: string[]) => {
      const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-C", root, ...args], { encoding: "utf8" });
      expect(result.stderr, args.join(" ")).not.toContain("fatal");
    };
    git("init", "-q");
    git("add", "package.json", "package-lock.json");
    git("commit", "-q", "-m", "seed");
    writeFileSync(join(root, "package.json"), '{"name":"uncommitted"}');
    if (process.getuid?.() === 0) {
      const { uid, gid } = ensureProjectUnixIdentity(PROJECT_ID);
      spawnSync("chown", ["-R", `${uid}:${gid}`, root]);
      chownSync(root, uid, gid);
    }
    resolveProjectUnixIdentity(PROJECT_ID);
    realGit = true;

    expect(await collectNpmAudit(context(root))).toContain("lodash [high]");
    expect(calls.at(-1)!.seen!.files["package.json"]).toBe(PACKAGE_JSON);
  });
});

describe("the app's own npm config", () => {
  const home = () => process.env.HOME!;
  const write = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const elsewhere = (text: string) => {
    const path = join(makeTempDir("rf-audit-appconf-"), "npmrc");
    write(path, text);
    return path;
  };

  const sources: Array<[string, () => void]> = [];
  for (const line of ["registry=https://planted.invalid/", "cafile=/planted/ca.pem", "ca[]=planted", "https-proxy=http://planted.invalid"]) {
    sources.push(
      [`~/.npmrc with ${line}`, () => write(join(home(), ".npmrc"), `${line}\n`)],
      [`the global npmrc with ${line}`, () => write(join(process.env.PREFIX!, "etc/npmrc"), `${line}\n`)],
      [`npm_config_userconfig with ${line}`, () => vi.stubEnv("npm_config_userconfig", elsewhere(`${line}\n`))],
      [`npm_config_globalconfig with ${line}`, () => vi.stubEnv("npm_config_globalconfig", elsewhere(`${line}\n`))],
      [`npm_config_prefix with ${line}`, () => vi.stubEnv("npm_config_prefix", dirname(dirname(prefixWith(line))))]
    );
  }
  function prefixWith(line: string) {
    const path = join(makeTempDir("rf-audit-appprefix-"), "etc/npmrc");
    write(path, `${line}\n`);
    return path;
  }
  for (const name of [
    "npm_config_registry",
    "NPM_CONFIG_REGISTRY",
    "npm_config_@acme:registry",
    "npm_config_cafile",
    "npm_config_ca",
    "npm_config_proxy",
    "npm_config_https_proxy",
    "npm_config_https-proxy",
    "npm_config_noproxy"
  ]) {
    sources.push([`the variable ${name}`, () => vi.stubEnv(name, "planted.invalid")]);
  }
  sources.push(["a ~/.npmrc that cannot be read", () => mkdirSync(join(home(), ".npmrc"))]);

  for (const [name, arrange] of sources) {
    it(`reads as unknown, starts nothing and prints no value: ${name}`, async () => {
      const { collectNpmAudit } = await load();
      arrange();
      const printed: string[] = [];
      const keep = (chunk: unknown) => (printed.push(String(chunk)), true);
      const spies = [vi.spyOn(process.stdout, "write").mockImplementation(keep), vi.spyOn(process.stderr, "write").mockImplementation(keep)];
      for (const method of ["log", "info", "warn", "error", "debug"] as const) spies.push(vi.spyOn(console, method).mockImplementation(keep) as never);
      let text: string;
      try {
        text = await collectNpmAudit(context(checkout()));
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
      expect(text).toContain("Treat as unknown, not as clean");
      expect(text).not.toContain("planted");
      expect(printed.join("")).not.toContain("planted");
      expect(calls).toEqual([]);
    });
  }

  it("still audits when the app's npm config sets no registry, CA or proxy", async () => {
    const { collectNpmAudit } = await load();
    write(join(home(), ".npmrc"), "# registry=https://old.invalid/\nfund=false\n");
    write(join(process.env.PREFIX!, "etc/npmrc"), "audit-level=low\n");
    vi.stubEnv("npm_config_noproxy", "");
    vi.stubEnv("npm_config_userconfig", join(home(), ".npmrc"));
    vi.stubEnv("npm_config_cache", "/planted-cache");
    expect(await collectNpmAudit(context(checkout()))).toContain("lodash [high]");
  });

  it("looks for the global file beside Node when no prefix is set", async () => {
    const { appNpmConfigFiles } = await import("@/lib/playbooks/collectors/npm-audit");
    expect(appNpmConfigFiles({ HOME: "/root" }, "/usr/local/bin/node")).toEqual(["/root/.npmrc", "/usr/local/etc/npmrc"]);
  });
});

describe("runAsProjectUserAsync options", () => {
  const base = { projectId: PROJECT_ID, command: "git", args: ["config"], timeoutMs: 5000 };

  it("keeps stdout up to the byte limit, past the default cap", async () => {
    const { runAsProjectUserAsync, MAX_ASYNC_OUTPUT } = await load();
    const max = MAX_ASYNC_OUTPUT + 7;
    replies.config = { stdout: "x".repeat(MAX_ASYNC_OUTPUT), later: "y".repeat(7) };
    const result = await runAsProjectUserAsync({ ...base, cwd: tmpdir(), maxStdoutBytes: max });
    expect(result).toMatchObject({ status: 0, overflowed: false });
    expect(result.stdout).toHaveLength(max);
    expect(killed).toEqual([]);
  });

  it("kills the process and closes the pipe at the first byte over the limit", async () => {
    const { runAsProjectUserAsync } = await load();
    replies.config = { stdout: "12345", later: "67", hang: true };
    const result = await runAsProjectUserAsync({ ...base, cwd: tmpdir(), maxStdoutBytes: 6 });
    expect(result).toMatchObject({ overflowed: true, timedOut: false, stdout: "12345" });
    expect(killed).toEqual(["git"]);
  });

  for (const [what, alias] of [
    ["the process", "!yes"],
    ["a process that left the group", "!setsid yes &"]
  ]) {
    it(`stops ${what} from printing past the limit (real git)`, async () => {
      const { runAsProjectUserAsync } = await load();
      realGit = true;
      const started = Date.now();
      const result = await runAsProjectUserAsync({ ...base, args: ["-c", `alias.flood=${alias}`, "flood"], cwd: tmpdir(), maintenanceEnv: true, maxStdoutBytes: 10_000 });
      expect(Date.now() - started).toBeLessThan(4_000);
      expect(result.overflowed).toBe(true);
      expect(result.stdout.length).toBeLessThanOrEqual(10_000);
    });
  }

  it("leaves the certificate and temp folder variables as withProjectEnv already passes them", async () => {
    const { withProjectEnv } = await load();
    for (const name of ["SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "TMPDIR"]) {
      vi.stubEnv(name, `/trust/${name}`);
      expect(withProjectEnv(PROJECT_ID)[name]).toBe(`/trust/${name}`);
    }
  });

  it("with the maintenance environment, returns even when a process outside the group keeps a pipe open", async () => {
    const { runAsProjectUserAsync } = await load();
    realGit = true;
    const started = Date.now();
    // Real git: the alias leaves a short-lived process in a new session that holds stderr after git has exited.
    const result = await runAsProjectUserAsync({ ...base, args: ["-c", "alias.linger=!setsid sleep 15 >/dev/null &", "linger"], cwd: tmpdir(), maintenanceEnv: true });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result.timedOut).toBe(true);
  });

  it("with the maintenance environment, passes no proxy value", async () => {
    const { runAsProjectUserAsync } = await load();
    for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"]) vi.stubEnv(name, `planted-${name}.invalid`);
    await runAsProjectUserAsync({ ...base, cwd: tmpdir(), maintenanceEnv: true, env: { HTTPS_PROXY: "planted-caller.invalid" } as never });
    const { env } = calls[0].options;
    expect(Object.keys(env).filter((name) => /proxy$/i.test(name))).toEqual([]);
    expect(Object.values(env).join("\n")).not.toContain("planted");
  });

  it("without the options, pipes and caps output and builds the environment as before", async () => {
    const { runAsProjectUserAsync, withProjectEnv, withoutClaudeLogin, MAX_ASYNC_OUTPUT } = await load();
    vi.stubEnv("SOME_VENDOR_KEY", "kept-as-before");
    replies.config = { stdout: "x".repeat(MAX_ASYNC_OUTPUT), later: "dropped" };
    const result = await runAsProjectUserAsync({ ...base, cwd: tmpdir() });
    expect(calls[0].options.stdio).toEqual(["ignore", "pipe", "pipe"]);
    expect(calls[0].options.env).toEqual(withoutClaudeLogin(withProjectEnv(PROJECT_ID)));
    expect(calls[0].options.env.SOME_VENDOR_KEY).toBe("kept-as-before");
    expect(result.stdout).toHaveLength(MAX_ASYNC_OUTPUT);
  });

  it("is given the maintenance environment only by the npm audit", () => {
    const users: string[] = [];
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else if (/\.(ts|tsx|mjs|js)$/.test(entry.name) && readFileSync(path, "utf8").includes("maintenanceEnv")) users.push(path);
      }
    };
    for (const dir of ["app", "components", "lib", "scripts"]) walk(dir);
    expect(users.sort()).toEqual(["lib/playbooks/collectors/npm-audit.ts", "lib/project-user-runtime.ts"]);
  });
});
