import { execFileSync, spawn, spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildAgentHostBundle } from "./agent-host-build";
import { killAndWait, waitUntil } from "./agent-host-harness";
import { makeTempDir } from "./temp";

const root = resolve(__dirname, "..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

/** The text of one top-level service of docker-compose.yml. */
function service(name: string): string {
  const compose = read("docker-compose.yml");
  const match = compose.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z-]+:\\n|^volumes:)`, "m"));
  expect(match, `service ${name} in docker-compose.yml`).toBeTruthy();
  return match![1]!;
}

describe("compose: the agent host service", () => {
  it("is built from the same image and restarts unless stopped", () => {
    const host = service("agent-host");
    // The usual tag, or the one the host updater names while it replaces the host (docs/HOST_UPDATER.md).
    expect(host).toMatch(/^ {4}image: \$\{RF_AGENT_HOST_IMAGE:-recursive-factory:local\}$/m);
    expect(service("app")).toMatch(/^ {4}image: \$\{RF_APP_IMAGE:-recursive-factory:local\}$/m);
    expect(host).toMatch(/restart: unless-stopped/);
    expect(host).toContain('command: ["node", "dist/agent-host.js"]');
    expect(host).toMatch(/RF_ROLE: agent-host/);
  });

  it("runs both the host and the app under an init process that reaps orphaned children", () => {
    // Node as PID 1 does not reap: on 2026-12-23 orphaned git processes filled the host's pids limit and no agent could fork.
    expect(service("agent-host")).toMatch(/^ {4}init: true$/m);
    expect(service("app")).toMatch(/^ {4}init: true$/m);
  });

  it("shares the data, code, homes and run volumes with the app", () => {
    for (const name of ["app", "agent-host"]) {
      const block = service(name);
      for (const volume of ["rf_code:", "rf_data:", "rf_homes:", "rf_run:/srv/recursive-factory/run"]) {
        expect(block, `${name} mounts ${volume}`).toContain(volume);
      }
    }
  });

  it("holds no app secrets, no GitHub credentials and no database path", () => {
    const host = service("agent-host");
    for (const forbidden of ["SESSION_SECRET", "APP_ENCRYPTION_KEY", "GITHUB", "CLAUDE_CODE_OAUTH_TOKEN", "RF_DB_PATH"]) {
      expect(host, `agent-host must not carry ${forbidden}`).not.toContain(forbidden);
    }
  });

  it("publishes no port: the host is reachable only through its socket", () => {
    expect(service("agent-host")).not.toMatch(/ports:/);
  });

  it("publishes the app's port on loopback by default, and on loopback too when RF_HOST_BIND names another address", () => {
    const ports = /^ {4}ports:\n((?: {6}.*\n)+)/m.exec(service("app"))?.[1];
    // Compose keeps one of two entries with the same address, port and protocol, so an unset or loopback RF_HOST_BIND
    // still publishes one address. No other address is opened.
    expect(ports).toBe('      - "${RF_HOST_BIND:-127.0.0.1}:${RF_HOST_PORT:-3000}:3000"\n      - "127.0.0.1:${RF_HOST_PORT:-3000}:3000"\n');
    expect(service("app").match(/^ *ports:/gm)).toHaveLength(1);
  });

  it("declares the run volume", () => {
    expect(read("docker-compose.yml")).toMatch(/^volumes:[\s\S]*^ {2}rf_run:/m);
  });
});

describe("entrypoint", () => {
  it("skips migrations for the host role and keeps the socket folder root-only in both", () => {
    const script = read("scripts/container-entrypoint.sh");
    expect(script).toMatch(/RF_ROLE:-app.*agent-host/);
    const hostBranch = script.slice(script.indexOf('"agent-host" ]]'), script.indexOf("else"));
    expect(hostBranch).not.toContain("run-data-upgrades");
    expect(hostBranch).toMatch(/chmod 700/);
    const appBranch = script.slice(script.indexOf("else"));
    expect(appBranch).toContain("run-data-upgrades.mjs");
    expect(appBranch).toContain("bootstrap-project-users.mjs");
    expect(appBranch).toMatch(/chmod 700/);
  });
});

describe("deploy scripts", () => {
  for (const name of ["deploy-web.sh", "deploy-agent-host.sh", "container-entrypoint.sh", "check-agent-host-network.sh"]) {
    it(`${name} is executable and valid bash`, () => {
      accessSync(resolve(root, "scripts", name), constants.X_OK);
      expect(spawnSync("bash", ["-n", resolve(root, "scripts", name)]).status).toBe(0);
    });
  }

  it("the web deploy recreates only the app container", () => {
    const script = read("scripts/deploy-web.sh");
    expect(script).toMatch(/^UP=\(up -d --no-deps --force-recreate app\)$/m);
    expect(script).toMatch(/^\$COMPOSE "\$\{UP\[@\]\}"$/m);
    expect(script).not.toMatch(/force-recreate agent-host/);
    expect(script).not.toMatch(/\bdown\b/);
    expect(script).not.toMatch(/restart agent-host/);
  });

  it("the host deploy drains and pauses first, then recreates the host, then resumes, and stops on failure", () => {
    const script = read("scripts/deploy-agent-host.sh");
    const drain = script.indexOf('ctl drain');
    expect(script).toMatch(/^UP=\(up -d --no-deps --force-recreate agent-host\)$/m);
    const recreate = script.indexOf('$COMPOSE "${UP[@]}"');
    const ready = script.indexOf("ctl wait-ready");
    const resume = script.indexOf("ctl resume-all");
    expect(drain).toBeGreaterThan(-1);
    expect(recreate).toBeGreaterThan(drain);
    expect(ready).toBeGreaterThan(recreate);
    expect(resume).toBeGreaterThan(ready);
    expect(script).toContain("set -euo pipefail");
    expect(script).toMatch(/fail "the drain did not pause every running conversation/);
    expect(script).not.toMatch(/force-recreate app/);
  });

  it("agents never get to run them: both say they are the operator's", () => {
    for (const name of ["deploy-web.sh", "deploy-agent-host.sh"]) {
      expect(read(`scripts/${name}`)).toMatch(/never by an agent/);
    }
  });
});

describe("the web deploy checks token isolation", () => {
  const CHECK = "exec -T app node scripts/check-git-token-isolation.mjs";
  const STATUS = "exec -T app node dist/agent-host-ctl.js status";

  const NETWORK = ["ps -q app", "ps -q agent-host"];

  /**
   * Runs deploy-web.sh with a `docker compose`, a `docker` and a `curl` that only record and fail as told. `network`
   * makes the agent host's probes connect to the app (tests/agent-host-network.test.ts covers the check itself).
   */
  function deploy(fails: { status?: boolean; isolation?: boolean; network?: boolean; published?: string; publishedConnects?: boolean; locked?: boolean }) {
    const published = fails.published ?? "127.0.0.1:3000";
    const bin = makeTempDir("rf-deploy-");
    const log = join(bin, "compose.log");
    const fake = (name: string, body: string) => {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    fake(
      "compose",
      [
        `echo "$@" >> "${log}"`,
        'case "$*" in',
        `  "${STATUS}") exit ${fails.status ? 2 : 0};;`,
        `  "${CHECK}") exit ${fails.isolation ? 1 : 0};;`,
        '  "ps -q app") echo appid;;',
        '  "ps -q agent-host") echo hostid;;',
        `  "port app 3000") echo ${published};;`,
        '  "ps -q") echo appid;;',
        `  "config --format json") echo '{"services":{"app":{"networks":{"default":null}}},"networks":{"default":{"name":"rf_default"}}}';;`,
        "esac"
      ].join("\n")
    );
    fake(
      "docker",
      [
        'case "$*" in',
        '  *"{{.Image}}"*) echo sha256:abc;;',
        `  "port appid 3000/tcp") echo ${published};;`,
        '  *IPAddress*) echo "rf_default 172.18.0.2";;',
        "  *Gateway*) echo 172.19.0.1;;",
        `  "inspect appid") echo '[{"Config":{"Labels":{"com.docker.compose.service":"app"}},"NetworkSettings":{"Networks":{"rf_default":{}}}}]';;`,
        '  run*|*"registry.npmjs.org 443") echo CONNECTED;;',
        ...(fails.publishedConnects ? [`  exec*"${published.replace(":", " ")}") echo CONNECTED;;`] : []),
        `  exec*) echo ${fails.network ? "CONNECTED" : '"BLOCKED ECONNREFUSED"'};;`,
        "esac"
      ].join("\n")
    );
    fake("curl", "exit 0");
    // In a copy: the script keeps the approved exposure beside the checkout.
    cpSync(resolve(root, "scripts"), join(bin, "checkout", "scripts"), { recursive: true });
    // A clean checkout of main as a stand-in GitHub has it, as scripts/check-deploy-commit.sh wants (tests/deploy-commit-check.test.ts).
    const checkout = join(bin, "checkout");
    const repo = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.invalid", "-c", "init.defaultBranch=main", ...args], { cwd: checkout, stdio: "ignore" });
    writeFileSync(join(checkout, ".gitignore"), "compose.log\n");
    repo("init", "-q");
    repo("add", "-A");
    repo("commit", "-q", "-m", "main");
    repo("init", "-q", "--bare", join(bin, "github.git"));
    repo("remote", "add", "origin", join(bin, "github.git"));
    repo("push", "-q", "origin", "HEAD:refs/heads/main");
    const script = join(bin, "checkout", "scripts", "deploy-web.sh");
    // `flock <lock> bash ...` holds the lock on its own open of the file, as the host updater would.
    const command = fails.locked ? ["flock", [join(bin, "deploy.lock"), "bash", script]] as const : ["bash", [script]] as const;
    const result = spawnSync(command[0], [...command[1]], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        COMPOSE: join(bin, "compose"),
        DOCKER: join(bin, "docker"),
        RF_DEPLOY_LOCK: join(bin, "deploy.lock")
      } as unknown as NodeJS.ProcessEnv,
      encoding: "utf8",
      timeout: 20_000
    });
    return { status: result.status, out: result.stdout, err: result.stderr, calls: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [] };
  }

  it("passes, and says Done, only when the host status and both checks pass", () => {
    const result = deploy({});
    expect(result.status).toBe(0);
    expect(result.calls.slice(-4)).toEqual([STATUS, CHECK, ...NETWORK]);
    expect(result.out).toContain("Done:");
    expect(result.out).toContain("reduced, not closed");
  });

  it("changes nothing while the host updater or another deploy holds the deploy lock", () => {
    const result = deploy({ locked: true });
    expect(result.status).toBe(1);
    expect(result.err).toContain("another deploy or the host updater is running");
    expect(result.calls).toEqual([]);
  });

  it("passes when the agent host connects only to the address and port the project owner accepted", () => {
    const result = deploy({ published: "10.67.67.251:3100", publishedConnects: true });
    expect(result.out).toContain("(10.67.67.251 port 3100): CONNECTED");
    expect(result.status).toBe(0);
    expect(result.out).toContain("Done:");
  });

  it.each(["10.67.67.251:3000", "10.67.67.250:3100"])("fails when the agent host connects to %s", (published) => {
    const result = deploy({ published, publishedConnects: true });
    expect(result.status).toBe(1);
    expect(result.out).toMatch(/^FAIL: agent host cannot reach the published address .*: CONNECTED$/m);
    expect(result.out).not.toContain("Done:");
  });

  it("fails after a failed network check, saying the new app is already live and what to run", () => {
    const result = deploy({ network: true });
    expect(result.status).toBe(1);
    expect(result.err).toMatch(/network check did not pass\. The new app is ALREADY LIVE and was not rolled back/);
    expect(result.err).toContain("scripts/deploy-agent-host.sh");
    expect(result.err).toContain("bash scripts/check-agent-host-network.sh");
    expect(result.out).not.toContain("Done:");
  });

  it("fails after a failed check, saying the new app is already live", () => {
    const result = deploy({ isolation: true });
    expect(result.status).toBe(1);
    expect(result.err).toMatch(/ALREADY LIVE and was not rolled back/);
    expect(result.err).toContain(CHECK);
    expect(result.calls.slice(-3)).toEqual([CHECK, ...NETWORK]);
    expect(result.out).not.toContain("Done:");
  });

  it("still runs the check when the host status fails, and fails", () => {
    const result = deploy({ status: true });
    expect(result.status).toBe(1);
    expect(result.calls.slice(-3)).toEqual([CHECK, ...NETWORK]);
    expect(result.err).toMatch(/cannot reach the agent host/);
    expect(result.out).not.toContain("Done:");
  });

  it("runs in CI on a fresh temporary root, with a failure not ignored and read-only permissions", () => {
    const workflow = read(".github/workflows/ci.yml");
    const start = workflow.indexOf("- name: Check git token isolation (fresh temporary root");
    expect(start).toBeGreaterThan(workflow.indexOf("docker build "));
    const step = workflow.slice(start, workflow.indexOf("- name: Run unit tests in container"));
    expect(step).toContain("set -euo pipefail");
    expect(step).toContain("timeout-minutes:");
    expect(step).toContain("docker run --rm recursive-factory:ci node scripts/check-git-token-isolation.mjs --fresh-root");
    expect(step).not.toMatch(/\|\||continue-on-error|--entrypoint|--user/);
    expect(workflow).toMatch(/^permissions:\n {2}contents: read\n\n/m);
  });
});

describe("the bundled agent host", () => {
  let bundle: ReturnType<typeof buildAgentHostBundle>;
  beforeAll(() => {
    bundle = buildAgentHostBundle();
  }, 120_000);
  afterAll(() => bundle?.remove());

  it("has both entry points, with every @/ import inlined", () => {
    for (const file of [bundle.host, bundle.ctl]) {
      expect(existsSync(file), file).toBe(true);
      expect(readFileSync(file, "utf8"), file).not.toMatch(/(from\s*|import\s*\(?\s*)["']@\//);
    }
  });

  it("is built by the image and used by compose and both deploy scripts, with no type stripping or loader", () => {
    expect(read("Dockerfile")).toMatch(/^RUN npm run build\nRUN npm run build:agent-host$/m);
    expect(JSON.parse(read("package.json")).scripts["build:agent-host"]).toBe("node scripts/build-agent-host.mjs");
    for (const name of ["deploy-web.sh", "deploy-agent-host.sh"]) {
      expect(read(`scripts/${name}`), name).toContain("AGENT_CTL=(node dist/agent-host-ctl.js)");
    }
    for (const path of ["Dockerfile", "docker-compose.yml", "scripts/deploy-web.sh", "scripts/deploy-agent-host.sh"]) {
      expect(read(path), path).not.toMatch(/experimental|ts-register|ts-loader|agent-host(-ctl)?\.mjs/);
    }
  });

  it("the host deploy checks that the app has the control tool before it drains", () => {
    const script = read("scripts/deploy-agent-host.sh");
    const check = script.indexOf("exec -T app test -f dist/agent-host-ctl.js");
    expect(check).toBeGreaterThan(-1);
    expect(script.indexOf("ctl drain")).toBeGreaterThan(check);
    expect(script.slice(check, script.indexOf("ctl status"))).toMatch(/deploy-web\.sh first[\s\S]*exit 1/);
  });

  it("drains, resumes and waits for a running bundled host, as the host deploy does", async () => {
    // Not inside the bundle's folder, and a short prefix: an agent session's TMPDIR is long and a socket path is limited.
    const dir = makeTempDir("l-");
    const socketPath = join(dir, "run", "agent-host.sock");
    const env = {
      ...process.env,
      NODE_ENV: "test",
      VITEST: "1",
      RF_AGENT_HOST_ALLOW_NON_ROOT: "1",
      RF_AGENT_HOST_SOCKET: socketPath,
      RF_AGENT_HOST_STATE: join(dir, "state.json"),
      RF_RUNTIME_DATA_ROOT: join(dir, "data"),
      RF_TEST_DB_PATH: join(dir, "app.sqlite"),
      RF_LOG_DIR: join(dir, "logs"),
      RF_LOG_ENABLE_CONSOLE: "0"
    } as unknown as NodeJS.ProcessEnv;
    const host = spawn(process.execPath, [bundle.host], { cwd: bundle.dir, env, stdio: "ignore" });
    try {
      await waitUntil(() => existsSync(socketPath), 15_000, "the bundled host socket");
      for (const command of [["status"], ["drain", "5"], ["resume-all"], ["wait-ready", "5"]]) {
        const result = spawnSync(process.execPath, [bundle.ctl, ...command], { cwd: root, encoding: "utf8", env, timeout: 20_000 });
        expect(result.status, `${command.join(" ")}: ${result.stderr}${result.stdout}`).toBe(0);
      }
    } finally {
      await killAndWait(host);
    }
  }, 120_000);

  it("rejects unknown commands without touching the host", () => {
    const result = spawnSync(
      process.execPath,
      [bundle.ctl, "explode"],
      { cwd: root, encoding: "utf8", env: { ...process.env, NODE_ENV: "test", VITEST: "1" } }
    );
    expect(result.status).toBe(64);
    expect(result.stderr).toMatch(/Unknown command/);
  });

  it("reports an unreachable host with a non-zero status", () => {
    const result = spawnSync(
      process.execPath,
      [bundle.ctl, "status"],
      { cwd: root, encoding: "utf8", env: { ...process.env, NODE_ENV: "test", VITEST: "1", RF_AGENT_HOST_SOCKET: "/tmp/definitely-not-here/agent-host.sock" } }
    );
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({ state: "unreachable", reachable: false });
  });
});

describe("compose: CPU shares", () => {
  it("gives the app, which runs the integration checks, a higher share than the agent host", () => {
    const share = (name: string) => Number(/^ {4}cpu_shares: (\d+)$/m.exec(service(name))?.[1] ?? 1024);
    expect(share("app")).toBeGreaterThan(share("agent-host"));
  });
});
