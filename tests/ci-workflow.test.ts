// CI builds the image on the branches sessions push and starts the built agent host. The smoke step's script runs here
// against a stand-in for docker: no container is built or started.
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { makeTempDir } from "./temp";

const read = (path: string) => readFileSync(resolve(__dirname, "..", path), "utf8");
const workflow = read(".github/workflows/ci.yml");
const compose = read("docker-compose.yml");
const agentHost = /^ {2}agent-host:\n([\s\S]*?)^ {2}test:/m.exec(compose)![1];

const smokeStart = workflow.indexOf("- name: Smoke-start the agent host");
const smokeStep = workflow.slice(smokeStart, workflow.indexOf("- name: Run unit tests in container"));
const script = smokeStep
  .slice(smokeStep.indexOf("run: |\n") + "run: |\n".length)
  .split("\n")
  .map((line) => line.slice(10))
  .join("\n");

/** Runs the step with fake `docker` and `sleep`; `running` and `connects` say how the fake container behaves. */
function run(container: { running: boolean; connects: boolean }) {
  const bin = makeTempDir("rf-ci-");
  const log = join(bin, "docker.log");
  const fake = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  fake(
    "docker",
    `echo "$@" >> "${log}"\ncase "$1" in\n  inspect) echo ${container.running};;\n  exec) exit ${container.connects ? 0 : 1};;\n  logs) echo "HOST LOG LINE";;\nesac`
  );
  fake("sleep", "exit 0");
  const result = spawnSync("bash", ["-c", script], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" });
  return { status: result.status, output: result.stdout, calls: readFileSync(log, "utf8").trim().split("\n") };
}

const count = (calls: string[], command: string) => calls.filter((call) => call.startsWith(`${command} `)).length;

describe("CI workflow", () => {
  it("runs on main, on pull requests and on session and integration branches", () => {
    expect(workflow).toMatch(/^ {2}pull_request:$/m);
    const branches = /^ {2}push:\n {4}branches:\n((?: {6}.*\n)+)/m.exec(workflow)![1];
    expect(branches).toMatch(/^ {6}- main$/m);
    expect(branches).toMatch(/^ {6}- "rf\/\*\*"$/m);
  });

  it("gives the workflow token read access only, for the whole workflow and every job", () => {
    const permissions = /^permissions:\n((?: {2}.*\n)+)/m.exec(workflow)?.[1];
    expect(permissions).toBe("  contents: read\n");
    // A second block, on a job, would override the top-level one.
    expect(workflow.match(/^\s*permissions:/gm)).toHaveLength(1);
  });

  it("starts the built image as docker-compose.yml starts the agent host, after building it", () => {
    expect(smokeStart).toBeGreaterThan(workflow.indexOf("docker build "));
    expect(agentHost).toContain('command: ["node", "dist/agent-host.js"]');
    expect(script).toContain("recursive-factory:ci node dist/agent-host.js");
    for (const variable of ["RF_ROLE", "RF_RUN_DIR"]) {
      const value = new RegExp(`^ {6}${variable}: (.+)$`, "m").exec(agentHost)![1];
      expect(script).toContain(`-e ${variable}=${value}`);
    }
    // The same probe as the compose healthcheck, socket path included.
    const probe = /test: \["CMD", "node", "-e", "(.+)"\]/.exec(agentHost)![1];
    expect(probe).toContain("/srv/recursive-factory/run/agent-host.sock");
    expect(script).toContain(`node -e "${probe}"`);
  });

  it("passes once the socket accepts a connection, and removes the container", () => {
    const result = run({ running: true, connects: true });
    expect(result.status).toBe(0);
    expect(count(result.calls, "logs")).toBe(0);
    expect(result.calls.at(-1)).toBe("rm --force rf-agent-host-smoke");
  });

  it("fails at once, with the container's logs, when the container exits", () => {
    const result = run({ running: false, connects: false });
    expect(result.status).toBe(1);
    expect(result.output).toContain("exited before its socket");
    expect(result.output).toContain("HOST LOG LINE");
    expect(count(result.calls, "exec")).toBe(0);
    expect(result.calls.at(-1)).toBe("rm --force rf-agent-host-smoke");
  });

  it("gives up after a bounded wait, with the container's logs", () => {
    const result = run({ running: true, connects: false });
    expect(result.status).toBe(1);
    expect(count(result.calls, "exec")).toBe(60);
    expect(result.output).toContain("HOST LOG LINE");
    expect(result.calls.at(-1)).toBe("rm --force rf-agent-host-smoke");
  });
});
