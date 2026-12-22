import { spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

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
    expect(host).toMatch(/image: recursive-factory:local/);
    expect(host).toMatch(/restart: unless-stopped/);
    expect(host).toMatch(/scripts\/agent-host\.mjs/);
    expect(host).toMatch(/RF_ROLE: agent-host/);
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

  it("leaves the app's port mapping alone (RF_HOST_PORT)", () => {
    expect(service("app")).toContain('"${RF_HOST_PORT:-3000}:3000"');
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
  for (const name of ["deploy-web.sh", "deploy-agent-host.sh", "container-entrypoint.sh"]) {
    it(`${name} is executable and valid bash`, () => {
      accessSync(resolve(root, "scripts", name), constants.X_OK);
      expect(spawnSync("bash", ["-n", resolve(root, "scripts", name)]).status).toBe(0);
    });
  }

  it("the web deploy recreates only the app container", () => {
    const script = read("scripts/deploy-web.sh");
    expect(script).toMatch(/up -d --no-deps --force-recreate app/);
    expect(script).not.toMatch(/force-recreate agent-host/);
    expect(script).not.toMatch(/\bdown\b/);
    expect(script).not.toMatch(/restart agent-host/);
  });

  it("the host deploy drains and pauses first, then recreates the host, then resumes, and stops on failure", () => {
    const script = read("scripts/deploy-agent-host.sh");
    const drain = script.indexOf('ctl drain');
    const recreate = script.indexOf("force-recreate agent-host");
    const ready = script.indexOf("ctl wait-ready");
    const resume = script.indexOf("ctl resume-all");
    expect(drain).toBeGreaterThan(-1);
    expect(recreate).toBeGreaterThan(drain);
    expect(ready).toBeGreaterThan(recreate);
    expect(resume).toBeGreaterThan(ready);
    expect(script).toContain("set -euo pipefail");
    expect(script).toMatch(/fail "the drain did not pause every conversation/);
    expect(script).not.toMatch(/force-recreate app/);
  });

  it("agents never get to run them: both say they are the operator's", () => {
    for (const name of ["deploy-web.sh", "deploy-agent-host.sh"]) {
      expect(read(`scripts/${name}`)).toMatch(/never by an agent/);
    }
  });
});

describe("the control tool", () => {
  it("rejects unknown commands without touching the host", () => {
    const result = spawnSync(
      process.execPath,
      ["--experimental-transform-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", "./scripts/ts-register.mjs", "scripts/agent-host-ctl.mjs", "explode"],
      { cwd: root, encoding: "utf8", env: { ...process.env, NODE_ENV: "test", VITEST: "1" } }
    );
    expect(result.status).toBe(64);
    expect(result.stderr).toMatch(/Unknown command/);
  });

  it("reports an unreachable host with a non-zero status", () => {
    const result = spawnSync(
      process.execPath,
      ["--experimental-transform-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "--import", "./scripts/ts-register.mjs", "scripts/agent-host-ctl.mjs", "status"],
      { cwd: root, encoding: "utf8", env: { ...process.env, NODE_ENV: "test", VITEST: "1", RF_AGENT_HOST_SOCKET: "/tmp/definitely-not-here/agent-host.sock" } }
    );
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({ state: "unreachable", reachable: false });
  });
});
