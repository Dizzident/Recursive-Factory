// CI and scripts/ci-local.sh build the images and start the built agent host and web app. Their scripts run
// here against a stand-in for docker: no container is built or started.
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { makeTempDir } from "./temp";

const read = (path: string) => readFileSync(resolve(__dirname, "..", path), "utf8");
const workflow = read(".github/workflows/ci.yml");
const compose = read("docker-compose.yml");
const agentHost = /^ {2}agent-host:\n([\s\S]*?)^ {2}test:/m.exec(compose)![1];

/** One step of the workflow, up to the next step's name, so no step's flags are read as another's. */
function stepOf(name: string): string {
  const start = workflow.indexOf(`- name: ${name}`);
  expect(start, name).toBeGreaterThan(-1);
  const end = workflow.indexOf("- name:", start + 1);
  return workflow.slice(start, end === -1 ? undefined : end);
}

/** The shell script of a step's `run: |` block. */
function scriptOf(step: string): string {
  const lines = step.slice(step.indexOf("run: |\n") + "run: |\n".length).split("\n");
  const end = lines.findIndex((line) => line !== "" && !line.startsWith(" ".repeat(10)));
  return lines.slice(0, end === -1 ? undefined : end).map((line) => line.slice(10)).join("\n");
}

const smokeStep = stepOf("Smoke-start the agent host");
const script = scriptOf(smokeStep);
const loadStep = stepOf("Load the native modules in the shipped image");
const webStep = stepOf("Start the web app");

type Fake = { running: boolean; connects: boolean; runFails?: boolean };

/** A folder with fake `docker` and `sleep`; `running` and `connects` say how a fake container behaves. */
function fakeDocker(container: Fake) {
  const bin = makeTempDir("rf-ci-");
  const log = join(bin, "docker.log");
  const fake = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  fake(
    "docker",
    `echo "$@" >> "${log}"\ncase "$1" in\n  run) exit ${container.runFails ? 1 : 0};;\n  inspect) echo ${container.running};;\n  exec) exit ${container.connects ? 0 : 1};;\n  logs) echo "HOST LOG LINE";;\nesac`
  );
  fake("sleep", "exit 0");
  return {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    calls: () => readFileSync(log, "utf8").trim().split("\n")
  };
}

/** Runs a step's script against the fake docker. */
function run(container: Fake, text = script) {
  const docker = fakeDocker(container);
  const result = spawnSync("bash", ["-c", text], { env: docker.env, encoding: "utf8" });
  return { status: result.status, output: result.stdout, calls: docker.calls() };
}

const envOf = (text: string) => [...text.matchAll(/-e ([A-Z_]+=\S+)/g)].map((match) => match[1]).sort();

const WEB_ENV = ["RF_AUTOPILOT_BOOT_DELAY_MS=3600000", "RF_CLAUDE_AUTO_UPDATE_ENABLED=0", "RF_SCHEDULER_ENABLED=0"];

const count = (calls: string[], command: string) => calls.filter((call) => call.startsWith(`${command} `)).length;

describe("CI workflow", () => {
  it("runs on pushes to main and rf/**, on pull requests and by hand, never with a fork's code and a write token", () => {
    const triggers = /^on:\n((?: {2}.*\n)+)/m.exec(workflow)![1];
    const lines = triggers.split("\n").filter((line) => line.trim() && !line.trim().startsWith("#"));
    expect(lines).toEqual(["  push:", "    branches:", "      - main", '      - "rf/**"', "  pull_request:", "  workflow_dispatch:"]);
    // pull_request_target and workflow_run run with the base repository's token and secrets.
    expect(workflow).not.toMatch(/^ {2}(pull_request_target|schedule|workflow_run):/m);
  });

  it("gives the workflow token read access only, for the whole workflow and every job", () => {
    const permissions = /^permissions:\n((?: {2}.*\n)+)/m.exec(workflow)?.[1];
    expect(permissions).toBe("  contents: read\n");
    // A second block, on a job, would override the top-level one.
    expect(workflow.match(/^\s*permissions:/gm)).toHaveLength(1);
  });

  it("starts the built image as docker-compose.yml starts the agent host, after building it", () => {
    expect(workflow.indexOf(smokeStep)).toBeGreaterThan(workflow.indexOf("docker build "));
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

describe("checks of the shipped image, which has no development dependencies", () => {
  it("builds the shipped image from the last stage and the test image from the test stage", () => {
    expect(workflow).toContain("run: docker build --pull --tag recursive-factory:ci .\n");
    expect(workflow).toContain("run: docker build --target test --tag recursive-factory:ci-test .\n");
  });

  it("runs the steps in order: token check, module load, web start, lint, tests", () => {
    const order = [
      "- name: Check git token isolation",
      "- name: Load the native modules in the shipped image",
      "- name: Start the web app",
      "- name: Lint in container",
      "- name: Run unit tests in container"
    ].map((name) => workflow.indexOf(name));
    expect(order.every((position) => position > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("names the test image for lint and tests, and the shipped image for the token check", () => {
    expect(stepOf("Lint in container")).toContain("docker run --rm recursive-factory:ci-test npm run lint");
    expect(stepOf("Run unit tests in container")).toContain('recursive-factory:ci-test npm test -- --shard="$((PART + 1))/$PARTS" --silent=passed-only | tee ci-test-output.log');
    expect(stepOf("Check git token isolation")).toContain("docker run --rm recursive-factory:ci node scripts/check-git-token-isolation.mjs");
  });

  it("opens a database, so the native binary loads, and requires node-pty", () => {
    expect(loadStep).toContain(
      `docker run --rm recursive-factory:ci node -e "new (require('better-sqlite3'))(':memory:').close(); require('node-pty')"`
    );
    expect(run({ running: true, connects: true }, scriptOf(loadStep)).status).toBe(0);
    expect(run({ running: true, connects: true, runFails: true }, scriptOf(loadStep)).status).not.toBe(0);
  });

  it("starts the web app with its default command and only the settings that keep it idle", () => {
    expect(envOf(webStep)).toEqual(WEB_ENV);
    expect(scriptOf(webStep)).toContain("RF_AUTOPILOT_BOOT_DELAY_MS=3600000 \\\n  recursive-factory:ci\n");
    expect(webStep).toContain("fetch('http://127.0.0.1:3000/login'");
    expect(webStep).toContain("r.status===200");
  });

  it("passes once the login page answers, asks for no logs and removes the container", () => {
    const result = run({ running: true, connects: true }, scriptOf(webStep));
    expect(result.status).toBe(0);
    expect(count(result.calls, "logs")).toBe(0);
    expect(result.calls.at(-1)).toBe("rm --force rf-web-smoke");
  });

  it("fails at once, with the logs, when the web app container exits", () => {
    const result = run({ running: false, connects: false }, scriptOf(webStep));
    expect(result.status).toBe(1);
    expect(result.output).toContain("exited before the login page");
    expect(result.output).toContain("HOST LOG LINE");
    expect(count(result.calls, "exec")).toBe(0);
    expect(result.calls.at(-1)).toBe("rm --force rf-web-smoke");
  });

  it("gives up on the login page after a bounded wait, with the logs", () => {
    const result = run({ running: true, connects: false }, scriptOf(webStep));
    expect(result.status).toBe(1);
    expect(count(result.calls, "exec")).toBe(90);
    expect(result.output).toContain("HOST LOG LINE");
    expect(result.calls.at(-1)).toBe("rm --force rf-web-smoke");
  });
});

/** The ids of the workflow's jobs, in order. */
const jobIds = () => [...workflow.slice(workflow.indexOf("\njobs:\n")).matchAll(/^ {2}([a-z][\w-]*):\n/gm)].map((match) => match[1]);

/** One job of the workflow, up to the next job. */
function jobOf(id: string): string {
  const start = workflow.indexOf(`\n  ${id}:\n`, workflow.indexOf("\njobs:\n"));
  expect(start, id).toBeGreaterThan(-1);
  const rest = workflow.slice(start + 1);
  const next = rest.slice(1).search(/^ {2}[a-z][\w-]*:\n/m);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

describe("the unit tests in parts, and the one result of the run", () => {
  it("gives every job a time limit, so that a hang ends", () => {
    expect(jobIds()).toEqual(["image-checks", "unit-tests", "ci-result"]);
    for (const id of jobIds()) expect(jobOf(id), id).toMatch(/^ {4}timeout-minutes: \d+$/m);
  });

  it("runs every part to its end, each building the test image, with its part and the count taken from the matrix", () => {
    const parts = jobOf("unit-tests");
    expect(parts).toContain("      fail-fast: false\n");
    const listed = /^ {8}part: \[([\d, ]+)\]$/m.exec(parts)![1].split(",").map(Number);
    expect(listed.length).toBeGreaterThan(1);
    expect(listed).toEqual(Array.from({ length: listed.length }, (_, index) => index + 1));
    expect(parts).toContain("PART: ${{ strategy.job-index }}\n");
    expect(parts).toContain("PARTS: ${{ strategy.job-total }}\n");
    expect(parts).toContain('--shard="$((PART + 1))/$PARTS"');
    expect(parts).toContain("run: docker build --target test --tag recursive-factory:ci-test .\n");
    // Before its tests, each part checks that the parts together run every test file once.
    const checked = parts.indexOf('recursive-factory:ci-test node scripts/check-test-parts.mjs "$PARTS"');
    expect(checked).toBeGreaterThan(parts.indexOf("docker build --target test"));
    expect(checked).toBeLessThan(parts.indexOf("npm test -- --shard="));
    expect(parts.match(/PARTS: \$\{\{ strategy\.job-total \}\}\n/g)).toHaveLength(2);
  });

  const result = jobOf("ci-result");
  /** The result job's variables, each bound to one needed job's result. */
  const bound = [...result.matchAll(/^ {10}([A-Z_]+): \$\{\{ needs\.([\w-]+)\.result \}\}$/gm)].map((match) => ({ name: match[1], job: match[2] }));
  const check = (values: Record<string, string>) => spawnSync("bash", ["-c", scriptOf(stepOf("Check every job's result"))], { env: { ...process.env, ...values }, encoding: "utf8" }).status;

  it("ends with a job that needs every other job, runs whatever became of them and reads each one's result", () => {
    expect(jobIds().at(-1)).toBe("ci-result");
    expect(result).toContain("    if: ${{ always() }}\n");
    const needs = /^ {4}needs: \[([^\]]+)\]$/m.exec(result)![1].split(",").map((id) => id.trim());
    const others = jobIds().filter((id) => id !== "ci-result");
    expect([...needs].sort()).toEqual([...others].sort());
    expect(bound.map(({ job }) => job).sort()).toEqual([...others].sort());
  });

  it("passes only when every job passed, and fails when one failed, was cancelled or skipped, or says nothing", () => {
    const passed = Object.fromEntries(bound.map(({ name }) => [name, "success"]));
    expect(check(passed)).toBe(0);
    for (const { name } of bound) {
      for (const outcome of ["failure", "cancelled", "skipped", ""]) expect(check({ ...passed, [name]: outcome }), `${name}=${outcome}`).toBe(1);
    }
  });
});

/** What neither script may hand a container or ask for. Flags are matched, not words. */
const FORBIDDEN: [string, RegExp][] = [
  ["a repository secret", /\bsecrets\./],
  ["a volume or mount", /(^|\s)(-[ditP]*v|--volume|--volumes-from|--mount)/m],
  ["the Docker socket", /docker\.sock/],
  ["a published port", /(^|\s)(-[ditP]*[pP](?=["'$\d\s=:[]|$)|--publish)/m],
  ["an app or Claude credential", /--env-file|SESSION_SECRET|APP_ENCRYPTION_KEY|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY/]
];
const forbiddenIn = (text: string) => FORBIDDEN.filter(([, pattern]) => pattern.test(text)).map(([label]) => label);

describe("what the CI steps never do", () => {
  it.each([".github/workflows/ci.yml", "scripts/ci-local.sh"])("%s passes no secret, mount, socket or published port", (path) => {
    expect(forbiddenIn(read(path))).toEqual([]);
  });

  it.each([
    "TOKEN: ${{ secrets.TOKEN }}",
    "docker run -v /:/host x",
    "docker run -v$PWD:/x x",
    "docker run --volume=/a:/b x",
    "docker run --volumes-from other x",
    "docker run --mount type=bind,src=/,dst=/h x",
    "curl --unix-socket /var/run/docker.sock",
    "docker run -p 3000:3000 x",
    "docker run -p3000:3000 x",
    "docker run -dp 80:80 x",
    "docker run -P x",
    "docker run --publish-all x",
    "docker run --publish=3000:3000 x",
    "docker run --env-file .env x",
    "docker run -e SESSION_SECRET=throwaway x",
    "docker run -e APP_ENCRYPTION_KEY x",
    "docker run -e CLAUDE_CODE_OAUTH_TOKEN x",
    "docker run -e ANTHROPIC_API_KEY x"
  ])("would notice %s", (line) => {
    expect(forbiddenIn(`set -euo pipefail\n${line}\n`)).not.toEqual([]);
  });

  /** Secret variables of the compose file whose value is anything but a `${...}` taken from outside, empty default at most. */
  const literalSecrets = (document: string) =>
    [...document.replace(/^\s*#.*$/gm, "").matchAll(/(?<!\$\{)\b(SESSION_SECRET|APP_ENCRYPTION_KEY|CLAUDE_CODE_OAUTH_TOKEN|ANTHROPIC_API_KEY)\b[ \t]*[:=][ \t]*(.*)$/gm)]
      .filter((match) => !/^"?\$\{[A-Z_]+(:?\?[^}]*|:?-)?\}"?$/.test(match[2].trim()))
      .map((match) => match[1]);

  it("gives no secret a literal value in docker-compose.yml", () => {
    expect(literalSecrets(compose)).toEqual([]);
    for (const line of ["SESSION_SECRET: abc", "- APP_ENCRYPTION_KEY=abc", "CLAUDE_CODE_OAUTH_TOKEN: ${CLAUDE_CODE_OAUTH_TOKEN:-abc}"]) {
      expect(literalSecrets(`      ${line}\n`), line).toHaveLength(1);
    }
  });
});

describe("scripts/ci-local.sh, the same steps on the server", () => {
  const local = read("scripts/ci-local.sh");
  // The test tags first: the shipped tags are their prefixes.
  const ciImage = (text: string) =>
    text
      .replaceAll("recursive-factory:ci-local-test", "TEST_IMAGE")
      .replaceAll('"$test_tag"', "TEST_IMAGE")
      .replaceAll("recursive-factory:ci-local", "IMAGE")
      .replaceAll('"$tag"', "IMAGE");
  const testStep = stepOf("Run unit tests in container");
  const localStep = (name: string) => {
    const start = local.indexOf(`step "${name}`);
    expect(start, name).toBeGreaterThan(-1);
    const end = local.indexOf('\nstep "', start + 1);
    return local.slice(start, end === -1 ? undefined : end);
  };

  it("stops at the first failure; only the cleanup of the smoke container ignores errors", () => {
    expect(local).toMatch(/^set -euo pipefail$/m);
    const cleanup = /^cleanup\(\) \{\n[\s\S]*?^\}\n/m.exec(local)![0];
    expect(local.replace(cleanup, "")).not.toMatch(/\|\|\s*true|\|\|\s*:|set \+e/);
  });

  it("builds the working tree and runs every CI step in the same order", () => {
    const order = [
      "docker build --pull",
      "docker build --target test",
      "node dist/agent-host.js",
      "check-git-token-isolation.mjs --fresh-root",
      "require('better-sqlite3')",
      "/login",
      "npm run lint",
      "npm test -- "
    ];
    const positions = order.map((needle) => local.indexOf(needle));
    expect(positions.every((position) => position > 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    for (const needle of order) expect(workflow).toContain(needle.trim());
  });

  it("starts the agent host and probes its socket as CI does", () => {
    expect(local).toContain(`node -e "${/node -e "(.+)"/.exec(smokeStep)![1]}"`);
    expect(envOf(local.slice(local.indexOf("docker run --detach"), local.indexOf("node dist/agent-host.js")))).toEqual(envOf(smokeStep));
  });

  it("runs the token check, lint and tests with the same commands and environment", () => {
    expect(ciImage(local)).toContain("docker run --rm IMAGE node scripts/check-git-token-isolation.mjs --fresh-root");
    expect(ciImage(local)).toContain("docker run --rm TEST_IMAGE npm run lint");
    expect(ciImage(local)).toContain("TEST_IMAGE npm test");
    expect(local).toContain("tag=recursive-factory:ci-local\ntest_tag=recursive-factory:ci-local-test\n");
    expect(local).toContain('docker build --target test --tag "$test_tag" .');
    const localTest = localStep("Run unit tests");
    expect(envOf(localTest)).toEqual(envOf(testStep));
    expect(envOf(localTest).length).toBeGreaterThan(0);
  });

  it("loads the modules and starts the web app as CI does", () => {
    const command = /node -e "(.+)"/.exec(loadStep)![1];
    expect(ciImage(local)).toContain(`docker run --rm IMAGE node -e "${command}"`);
    const web = localStep("Start the web app");
    expect(envOf(web)).toEqual(WEB_ENV);
    expect(web).toContain('RF_AUTOPILOT_BOOT_DELAY_MS=3600000 \\\n  "$tag" >/dev/null');
    expect(web).toContain(/node -e "(.+)"/.exec(webStep)![1]);
  });

  const script = resolve(__dirname, "..", "scripts/ci-local.sh");
  /** The whole script against the fake docker. */
  const runLocal = (container: Fake) => {
    const docker = fakeDocker(container);
    const result = spawnSync("bash", [script], { env: docker.env, encoding: "utf8", timeout: 60_000 });
    return { status: result.status, output: result.stdout, calls: docker.calls() };
  };

  it("passes, asks for no logs and removes the web container", () => {
    const result = runLocal({ running: true, connects: true });
    expect(result.status).toBe(0);
    expect(count(result.calls, "logs")).toBe(0);
    expect(result.calls.some((call) => /^rm --force rf-web-smoke-local-\d+$/.test(call))).toBe(true);
  });

  it("removes the web container when a later step's container fails", () => {
    const docker = fakeDocker({ running: true, connects: true });
    // Only the web app's probe fails.
    const path = docker.env.PATH.split(":")[0];
    const fake = join(path, "docker");
    writeFileSync(fake, readFileSync(fake, "utf8").replace("exec) exit 0;;", 'exec) case "$2" in rf-web-*) exit 1;; esac;;'));
    const result = spawnSync("bash", [script], { env: docker.env, encoding: "utf8", timeout: 60_000 });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("The login page did not answer in time.");
    expect(docker.calls().at(-1)).toMatch(/^rm --force rf-web-smoke-local-\d+$/);
    expect(docker.calls().some((call) => call.includes("npm run lint"))).toBe(false);
  });

  it("mounts nothing and changes no user or entrypoint, so no live data or container is reached", () => {
    expect(local).not.toMatch(/(^|\s)(-v|--volume|--mount|--user|-u|--entrypoint|--privileged|--network(=|\s)host)(\s|=)/m);
    expect(local).not.toMatch(/docker[ -]compose\s/);
  });
});
