/** scripts/smoke-in-container.sh and what it starts in the container, with stand-ins for docker and root's commands. */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { costLine, runSmoke } from "@/lib/claude/isolation-smoke";
import { makeTempDir } from "./temp";

const ROOT = process.cwd();
const WRAPPER = join(ROOT, "scripts", "smoke-in-container.sh");
const ENTRY = join(ROOT, "scripts", "smoke-container-entry.sh");
const TOKEN = `sk-ant-oat01-${"w".repeat(40)}`;

/** Each writes its arguments, one line, and what it was started with to a file of its own. */
function command(bin: string, name: string, script: string) {
  writeFileSync(join(bin, name), `#!/bin/bash\n${script}\n`);
  chmodSync(join(bin, name), 0o755);
}
/** `run`: the check's own container; `holds`: the look into the image before it, which the wrapper starts without a network. */
function setup(run = "cat > stdin.txt; exit 0", inspect = "exit 0", holds = "exit 0") {
  const dir = makeTempDir("rf-smoke-box-");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  command(bin, "docker", `cd "${dir}"; echo "$*" >> args.txt; env >> env.txt\ncase "$1" in image) ${inspect};; rm) exit 0;; run) case "$*" in *"--network none"*) ${holds};; *) ${run};; esac;; esac`);
  const read = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
  return { dir, bin, read, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir } as unknown as NodeJS.ProcessEnv };
}
const withLogin = (env: NodeJS.ProcessEnv, login = TOKEN) => ({ ...env, CLAUDE_CODE_OAUTH_TOKEN: login });

describe("scripts/smoke-in-container.sh", () => {
  it("starts one throwaway container that is given the login on its standard input and nothing else", () => {
    const { env, read } = setup();
    // As `bash -x`, which prints every line it runs.
    const run = spawnSync("bash", ["-x", WRAPPER], { env: { ...withLogin(env), SESSION_SECRET: "made-up", RF_DB_PATH: "/made/up" }, encoding: "utf8", input: "" });
    expect(run.status).toBe(0);
    const [inspect, looked, started, removed, ...more] = read("args.txt").trim().split("\n");
    const name = /--name (rf-smoke-\d+-\d+) /.exec(started)?.[1];
    expect([inspect, removed, more]).toEqual(["image inspect recursive-factory:local", `rm --force ${name}`, []]);
    expect(looked).toBe(
      "run --rm --pull never --network none --log-driver none --entrypoint /bin/sh recursive-factory:local -c test -f /app/dist/isolation-smoke.js && test -f /app/scripts/smoke-container-entry.sh"
    );
    // The whole command: no volume, variable, .env file, port or name of the app's network.
    expect(started).toBe(
      `run --rm --interactive --init --name ${name} --pull never --network bridge --security-opt no-new-privileges --log-driver none --entrypoint /bin/sh recursive-factory:local /app/scripts/smoke-container-entry.sh`
    );
    expect(read("stdin.txt")).toBe(`${TOKEN}\n`);
    expect([run.stdout, run.stderr, read("args.txt"), read("env.txt")].join()).not.toContain(TOKEN);
  });

  it("prints the most it can cost first, with the numbers of the check itself", async () => {
    const lines: string[] = [];
    await runSmoke({ isolationOnly: false, sourceEnv: {}, report: (line: string) => lines.push(line) } as never);
    const [, calls, cap, most] = /^Cost: (\d+) real calls on haiku, each capped at \$([\d.]+), so about \$([\d.]+) at most/.exec(lines[0])!;
    expect(lines[0]).toBe(costLine(Number(calls)));
    const { env } = setup("exit 0", "echo inspected >&2; exit 1");
    const run = spawnSync("bash", [WRAPPER], { env: withLogin(env), encoding: "utf8" });
    expect(run.stdout.split("\n")[0]).toBe(`Cost: ${calls} real calls on haiku, each capped at $${cap}, so about $${most} at most (a call can go slightly over its cap), on the Claude login you give.`);
  });

  it("asks for the login when the shell has none, without showing it", () => {
    const { env, read } = setup();
    const run = spawnSync("bash", [WRAPPER], { env, encoding: "utf8", input: `${TOKEN}\n` });
    expect([run.status, read("stdin.txt")]).toEqual([0, `${TOKEN}\n`]);
    expect(run.stdout + run.stderr).not.toContain(TOKEN);
  });

  it.each([
    ["an argument", ["--record"], TOKEN, "exit 0", "exit 0", 2, "usage:"],
    ["no image", [], TOKEN, "exit 1", "exit 0", 1, "is not on this server. Build the version to check under its own tag, never recursive-factory:local"],
    ["an image without the isolation code", [], TOKEN, "exit 0", "exit 1", 1, "recursive-factory:local does not hold the isolation code and its check, or could not be started. Build the version to check under its own tag"],
    ["something that is not a token", [], "sk-ant-api03-made-up-key-of-another-kind", "exit 0", "exit 0", 1, "That is not a token"]
  ])("starts no check with %s", (_what, args, login, inspect, holds, status, message) => {
    const { env, read } = setup("exit 0", inspect, holds);
    const run = spawnSync("bash", [WRAPPER, ...args], { env: withLogin(env, login), encoding: "utf8" });
    expect([run.status, run.stderr]).toEqual([status, expect.stringContaining(message)]);
    expect(run.stdout + run.stderr).not.toContain(login);
    expect(read("args.txt")).not.toContain("--interactive");
  });

  it("looks for files the image really gets", () => {
    const named = [...readFileSync(WRAPPER, "utf8").matchAll(/test -f \/app\/(\S+?)'?(?= |$)/gm)].map((match) => match[1]);
    expect(named).toEqual(["dist/isolation-smoke.js", "scripts/smoke-container-entry.sh"]);
    expect(readFileSync(join(ROOT, "scripts", "build-agent-host.mjs"), "utf8")).toContain('"isolation-smoke.js": "lib/claude/isolation-smoke.ts"');
    expect(existsSync(ENTRY)).toBe(true);
  });

  it("checks another image when it is named, and says so the same way everywhere", () => {
    const { env, read } = setup();
    expect(spawnSync("bash", [WRAPPER], { env: { ...withLogin(env), RF_SMOKE_IMAGE: "recursive-factory:check" }, encoding: "utf8" }).status).toBe(0);
    expect(read("args.txt")).not.toContain("recursive-factory:local");
    for (const file of [WRAPPER, join(ROOT, "docs", "PLAYBOOKS.md")]) {
      const text = readFileSync(file, "utf8");
      expect(text, file).toContain("docker build -t recursive-factory:check .");
      expect(text, file).toContain("RF_SMOKE_IMAGE=recursive-factory:check bash scripts/smoke-in-container.sh");
      expect(text, file).not.toMatch(/docker compose build/);
    }
  });

  it("ends as the check in the container ended", () => {
    const { env, read } = setup("cat > /dev/null; exit 1");
    expect(spawnSync("bash", [WRAPPER], { env: withLogin(env), encoding: "utf8" }).status).toBe(1);
    expect(read("args.txt")).toContain("rm --force rf-smoke-");
  });

  it("removes the container at once when it is interrupted", async () => {
    const { env, read, dir } = setup('cat > /dev/null; echo $$ > running; exec sleep 60');
    const run = spawn("bash", [WRAPPER], { env: withLogin(env), stdio: "ignore" });
    const ended = new Promise((resolve) => run.on("exit", resolve));
    await vi.waitFor(() => expect(read("running")).toMatch(/\d/), { timeout: 10_000 });
    try {
      run.kill("SIGTERM");
      expect(await ended).toBe(130);
      expect(read("args.txt")).toContain("rm --force rf-smoke-");
      expect(existsSync(dir)).toBe(true);
    } finally {
      process.kill(Number(read("running")));
    }
  });
});

// The stand-ins are for commands only root can use; as root the real ones would make a real account.
describe.skipIf(process.getuid?.() === 0)("scripts/smoke-container-entry.sh", () => {
  it("runs the check as a new account with an empty home, with the login in the environment only", () => {
    const { bin, dir, env, read } = setup();
    for (const name of ["groupadd", "useradd", "mkdir", "chown"]) command(bin, name, `echo "${name} $*" >> "${dir}/made.txt"`);
    command(bin, "id", "echo 0");
    command(bin, "setpriv", `echo "$*" > "${dir}/check.txt"; echo "$CLAUDE_CODE_OAUTH_TOKEN $HOME" > "${dir}/given.txt"; cat > "${dir}/left.txt"; exit 7`);
    const run = spawnSync("/bin/sh", [ENTRY], { env, encoding: "utf8", input: `${TOKEN}\nmore\n` });
    expect([run.status, run.stderr]).toEqual([7, ""]);
    expect(read("made.txt").trim().split("\n")).toEqual([
      "groupadd --gid 19001 rf-smoke",
      "useradd --uid 19001 --gid 19001 --no-create-home --home-dir /home/rf-smoke --shell /usr/sbin/nologin rf-smoke",
      "mkdir -p -m 0700 /home/rf-smoke",
      "chown 19001:19001 /home/rf-smoke"
    ]);
    expect(read("check.txt").trim()).toBe(`--reuid=19001 --regid=19001 --clear-groups --no-new-privs node ${join(ROOT, "scripts")}/smoke-reviewer-schemas.mjs --throwaway-home`);
    expect([read("given.txt"), read("left.txt")]).toEqual([`${TOKEN} /home/rf-smoke\n`, ""]);
  });

  it("does nothing as another user than root", () => {
    const { env } = setup();
    const run = spawnSync("/bin/sh", [ENTRY], { env, encoding: "utf8", input: "" });
    expect([run.status, run.stderr]).toEqual([1, expect.stringContaining("runs only in the container")]);
  });

  it("does nothing as root where the account's home is there already, as on a real server", () => {
    const { bin, dir, env, read } = setup();
    for (const name of ["groupadd", "useradd", "mkdir", "chown", "setpriv"]) command(bin, name, `echo "${name} $*" >> "${dir}/made.txt"`);
    command(bin, "id", "echo 0");
    const home = join(dir, "home");
    mkdirSync(home);
    const copy = join(dir, "entry.sh");
    writeFileSync(copy, readFileSync(ENTRY, "utf8").replace("ACCOUNT_HOME=/home/rf-smoke", `ACCOUNT_HOME=${home}`));
    const run = spawnSync("/bin/sh", [copy], { env, encoding: "utf8", input: `${TOKEN}\n` });
    expect([run.status, run.stderr, read("made.txt")]).toEqual([1, expect.stringContaining("runs only in the container"), ""]);
  });
});
