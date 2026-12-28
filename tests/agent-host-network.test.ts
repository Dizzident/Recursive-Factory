import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo, type Server } from "node:net";
import { join, resolve } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { collectContainerConfig } from "@/lib/playbooks/collectors/security";

import { makeTempDir } from "./temp";

// scripts/check-agent-host-network.sh against a fake `compose` and `docker` that model the topology. The script's own
// probe snippet really runs, against a listener of this process (reachable) or a closed port (blocked). No Docker
// runs here: that two bridge networks block a connection is shown only by the check on the real server.

const root = resolve(__dirname, "..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");

let server: Server;
let openPort = 0;
/**
 * Never listened on. A port that was free a moment ago is not enough: a test file running beside this one can be given it,
 * and the blocked probe then connects.
 */
const CLOSED_PORT = 1;

const listen = () =>
  new Promise<Server>((done) => {
    const made = createServer((socket) => socket.destroy());
    made.listen(0, "127.0.0.1", () => done(made));
  });

beforeAll(async () => {
  server = await listen();
  openPort = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise((done) => server.close(done));
});

type Topology = {
  appNetworks: string[];
  hostNetworks: string[];
  published: string;
  gatewayReachable?: boolean;
  publishedReachable?: boolean;
  controlBlocked?: boolean;
  outboundBlocked?: boolean;
  missing?: "app" | "agent-host";
  noGateway?: boolean;
  noAddress?: boolean;
  noPort?: boolean;
  /** What `docker exec` does instead of running the probe. */
  exec?: { output: string; status: number };
  /** Like `exec`, but only for the probe of the published address. */
  publishedExec?: { output: string; status: number };
  /** The name the outbound probe resolves instead, to get a DNS error. */
  outboundName?: string;
};

const SEPARATE: Topology = { appNetworks: ["rf_default"], hostNetworks: ["rf_agents"], published: "127.0.0.1:3000" };
const APP_IP = "172.18.0.2";
const GATEWAY = "172.19.0.1";

/** The fake `compose` and `docker`, as one node script that reads the topology. */
const FAKE = `#!${process.execPath}
const fs = require("fs");
const { spawnSync } = require("child_process");
const [tool, ...args] = process.argv.slice(2);
const dir = __dirname;
const t = JSON.parse(fs.readFileSync(dir + "/topology.json", "utf8"));
fs.appendFileSync(dir + "/calls.log", tool + " " + args.filter((a) => !a.includes("\\n") || a.startsWith("{{")).join(" ").replace(/\\n/g, " ") + "\\n");
const say = (text) => { process.stdout.write(text + "\\n"); process.exit(0); };
if (tool === "compose") {
  if (args[0] === "ps") say(args[2] && t.missing === args[2] ? "" : args[2] === "app" ? "appid" : "hostid");
  if (args[0] === "config") say(JSON.stringify({ services: { app: { networks: { default: null } }, "agent-host": { networks: { agents: null } } }, networks: { agents: { name: t.hostNetworks[0] } } }));
  if (args[0] === "port") { if (t.noPort) process.exit(1); say(t.published); }
  process.exit(0);
}
if (args[0] === "port") { if (t.noPort || args[1] !== "appid" || args[2] !== "3000/tcp") process.exit(1); say(t.published); }
if (args[0] === "inspect") {
  if (args[1] !== "--format" && args[1] !== "-f") say(JSON.stringify([{ Config: { Labels: { "com.docker.compose.service": "agent-host" } }, NetworkSettings: { Networks: Object.fromEntries(t.hostNetworks.map((n) => [n, {}])) } }]));
  const format = args[2];
  if (format === "{{.Image}}") say("sha256:abc");
  if (format.includes("IPAddress")) say(t.appNetworks.map((n) => n + " " + (t.noAddress ? "" : "${APP_IP}") + " invalid IP").join("\\n"));
  if (format.includes("Gateway")) say(t.noGateway ? "invalid IP invalid IP " : "${GATEWAY} invalid IP ");
  process.exit(1);
}
const at = args.indexOf("-e");
const [snippet, address, port] = args.slice(at + 1);
const run = args[0] === "run";
if (!run && t.exec) { process.stdout.write(t.exec.output); process.exit(t.exec.status); }
if (!run && t.publishedExec && t.published.split("\\n").includes(address + ":" + port)) { process.stdout.write(t.publishedExec.output); process.exit(t.publishedExec.status); }
const sources = run ? [args[args.indexOf("--network") + 1]] : t.hostNetworks;
let reachable = false;
let name = "127.0.0.1";
if (address === "${APP_IP}") reachable = port === "3000" && sources.some((n) => t.appNetworks.includes(n)) && !(run && t.controlBlocked);
else if (address === "${GATEWAY}") reachable = Boolean(t.gatewayReachable);
else if (address === "registry.npmjs.org") { reachable = !t.outboundBlocked; if (t.outboundName) name = t.outboundName; }
else reachable = Boolean(t.publishedReachable);
const ports = JSON.parse(fs.readFileSync(dir + "/ports.json", "utf8"));
const probe = spawnSync(process.execPath, ["-e", snippet, name, String(reachable ? ports.open : ports.closed)], { stdio: "inherit", timeout: 15000 });
process.exit(probe.status ?? 1);
`;

function fakes(topology: Topology) {
  const dir = makeTempDir("rf-network-");
  writeFileSync(join(dir, "fake.js"), FAKE);
  writeFileSync(join(dir, "topology.json"), JSON.stringify(topology));
  writeFileSync(join(dir, "ports.json"), JSON.stringify({ open: openPort, closed: CLOSED_PORT }));
  writeFileSync(join(dir, "calls.log"), "");
  for (const tool of ["compose", "docker"]) {
    writeFileSync(join(dir, tool), `#!/bin/sh\nexec "${process.execPath}" "${join(dir, "fake.js")}" ${tool} "$@"\n`);
    chmodSync(join(dir, tool), 0o755);
  }
  return {
    env: { PATH: process.env.PATH, COMPOSE: join(dir, "compose"), DOCKER: join(dir, "docker"), RF_DEPLOY_LOCK: join(dir, "deploy.lock") } as unknown as NodeJS.ProcessEnv,
    calls: () => readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n")
  };
}

/**
 * A copy of the scripts as a clean checkout of main as a stand-in GitHub has it, as scripts/check-deploy-commit.sh wants
 * before any deploy (tests/deploy-commit-check.test.ts). The deploy scripts keep the approved exposure beside it in `.data`.
 */
function mainCheckout(): string {
  const checkout = makeTempDir("rf-deploy-");
  cpSync(resolve(root, "scripts"), join(checkout, "scripts"), { recursive: true });
  writeFileSync(join(checkout, ".gitignore"), ".data/\n");
  const repo = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.invalid", "-c", "init.defaultBranch=main", ...args], { cwd: checkout, stdio: "ignore" });
  repo("init", "-q");
  repo("add", "-A");
  repo("commit", "-q", "-m", "main");
  const github = join(makeTempDir("rf-github-"), "github.git");
  repo("init", "-q", "--bare", github);
  repo("remote", "add", "origin", github);
  repo("push", "-q", "origin", "HEAD:refs/heads/main");
  return checkout;
}

function runScript(script: string, topology: Topology) {
  const { env, calls } = fakes(topology);
  const checkout = mainCheckout();
  const result = spawnSync("bash", [join(checkout, "scripts", script)], { env, encoding: "utf8", timeout: 60_000 });
  return { status: result.status, out: result.stdout, err: result.stderr, calls: calls() };
}

const check = (changes: Partial<Topology> = {}) => runScript("check-agent-host-network.sh", { ...SEPARATE, ...changes });

describe("the agent host network check", { timeout: 120_000 }, () => {
  it("passes on separate networks, after a control from the app's network", () => {
    const result = check();
    expect(result.out).not.toContain("FAIL");
    expect(result.status).toBe(0);
    expect(result.out.match(/^PASS: .*$/gm)).toEqual([
      `PASS: control, a container on network rf_default reaches the app (${APP_IP} port 3000): CONNECTED`,
      `PASS: agent host cannot reach the app (${APP_IP} port 3000): BLOCKED ECONNREFUSED`,
      `PASS: agent host cannot reach the published port through its gateway (${GATEWAY} port 3000): BLOCKED ECONNREFUSED`,
      "PASS: agent host still has outbound access (registry.npmjs.org port 443): CONNECTED"
    ]);
    expect(result.out).toContain("reduced, not closed");
    expect(result.out).toContain("default passwords");
    const runs = result.calls.filter((call) => call.startsWith("docker run "));
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatch(/^docker run --rm --entrypoint node --network rf_default sha256:abc -e/);
    expect(runs[0]).not.toMatch(/ (-v|--volume|--mount|--env|--env-file|--volumes-from) /);
  });

  it("fails when the two share a network, so the check can fail", () => {
    const result = check({ hostNetworks: ["rf_default"] });
    expect(result.status).toBe(1);
    expect(result.out).toContain(`FAIL: agent host cannot reach the app (${APP_IP} port 3000): CONNECTED`);
    expect(result.out).not.toContain("check passed");
  });

  it("probes the published port that compose reports, and a specific published address", () => {
    const result = check({ published: "10.0.0.5:8123" });
    expect(result.status).toBe(0);
    expect(result.out).toContain(`through its gateway (${GATEWAY} port 8123)`);
    expect(result.out).toContain("PASS: agent host cannot reach the published address (10.0.0.5 port 8123)");
  });

  it.each(["0.0.0.0:3000", "[::]:3000", "[::1]:3000"])("has no address of its own to probe for %s", (published) => {
    const result = check({ published });
    expect(result.status).toBe(0);
    expect(result.out).not.toContain("published address");
  });

  it.each<[string, Partial<Topology>, RegExp]>([
    ["the control cannot connect", { controlBlocked: true }, /FAIL: the control could not connect/],
    ["the published port answers on the gateway", { gatewayReachable: true }, /FAIL: .*through its gateway .*: CONNECTED/],
    ["a non-loopback published address answers", { published: "10.0.0.5:3000", publishedReachable: true }, /FAIL: .*published address .*: CONNECTED/],
    ["the app container is missing", { missing: "app" }, /FAIL: expected exactly one running app container/],
    ["the agent host container is missing", { missing: "agent-host" }, /FAIL: expected exactly one running agent-host container/],
    ["inspect gives the app no address", { noAddress: true }, /FAIL: docker inspect gave no address/],
    ["inspect gives the app no network", { appNetworks: [] }, /FAIL: docker inspect gave no network/],
    ["inspect gives the agent host no gateway", { noGateway: true }, /FAIL: docker inspect gave no gateway/],
    ["docker cannot tell the published port", { noPort: true }, /FAIL: docker could not tell/],
    ["docker reports port 0", { published: ":0" }, /FAIL: docker gave no published address/],
    ["docker reports no address", { published: "" }, /FAIL: docker gave no published address/],
    ["the port is published on two ports", { published: "127.0.0.1:3100\n10.67.67.251:3000" }, /FAIL: the app's port is published on more than one port/],
    ["docker exec fails", { exec: { output: "", status: 1 } }, /FAIL: .*did not run or gave no network result/],
    ["the probe times out after printing", { exec: { output: "BLOCKED ECONNREFUSED\n", status: 124 } }, /FAIL: .*did not run/],
    ["the probe prints something else", { exec: { output: "hello\n", status: 0 } }, /FAIL: .*did not run or gave no network result/],
    ["the probe prints more than a result", { exec: { output: "x\nBLOCKED ECONNREFUSED\n", status: 0 } }, /FAIL: .*did not run/],
    ["a name does not resolve", { outboundName: "does-not-exist.invalid" }, /FAIL: .*outbound access .*did not run/],
    ["outbound access is blocked", { outboundBlocked: true }, /FAIL: agent host still has outbound access .*BLOCKED/]
  ])("fails when %s", (_name, changes, message) => {
    const result = check(changes);
    expect(result.status).toBe(1);
    expect(result.out).toMatch(message);
    expect(result.out).not.toContain("check passed");
  });
});

// The project owner accepted exactly this address and port on 2026-12-25. These tests pin it: widening it must change them.
describe("the one published address the project owner accepted", { timeout: 120_000 }, () => {
  const ACCEPTED: Partial<Topology> = { published: "10.67.67.251:3100", publishedReachable: true };

  it("passes when only the accepted address and port connect, and says so", () => {
    const result = check(ACCEPTED);
    expect(result.out).not.toContain("FAIL");
    expect(result.status).toBe(0);
    expect(result.out).toContain("PASS: the project owner accepted that the agent host may reach the published address (10.67.67.251 port 3100): CONNECTED");
    expect(result.out).toContain("passed with the one accepted exception: agent sessions may connect to the app at 10.67.67.251 port 3100.");
    // Every other probe still ran and expected what it did before.
    expect(result.out).toContain(`PASS: agent host cannot reach the app (${APP_IP} port 3000): BLOCKED`);
    expect(result.out).toContain(`PASS: agent host cannot reach the published port through its gateway (${GATEWAY} port 3100): BLOCKED`);
  });

  it("passes with the accepted address and loopback on the same port, which compose publishes when RF_HOST_BIND names it", () => {
    const result = check({ ...ACCEPTED, published: "10.67.67.251:3100\n127.0.0.1:3100" });
    expect(result.out).not.toContain("FAIL");
    expect(result.status).toBe(0);
    expect(result.out).toContain("PASS: the project owner accepted that the agent host may reach the published address (10.67.67.251 port 3100): CONNECTED");
    // Loopback is not probed from the host: it cannot be reached from a container. The gateway probe covers the port.
    expect(result.out).not.toContain("(127.0.0.1 port 3100)");
    expect(result.out).toContain(`PASS: agent host cannot reach the published port through its gateway (${GATEWAY} port 3100): BLOCKED`);
  });

  it("still fails when another address is published beside loopback and connects", () => {
    const result = check({ published: "127.0.0.1:3100\n10.67.67.250:3100", publishedReachable: true });
    expect(result.status).toBe(1);
    expect(result.out).toMatch(/^FAIL: agent host cannot reach the published address \(10\.67\.67\.250 port 3100\): CONNECTED$/m);
  });

  it("probes every non-loopback address, the accepted one and another", () => {
    const result = check({ published: "10.67.67.251:3100\n10.67.67.250:3100\n127.0.0.1:3100", publishedReachable: true });
    expect(result.status).toBe(1);
    expect(result.out).toContain("(10.67.67.251 port 3100): CONNECTED");
    expect(result.out).toMatch(/^FAIL: agent host cannot reach the published address \(10\.67\.67\.250 port 3100\): CONNECTED$/m);
  });

  it("also passes when the accepted address is blocked", () => {
    const result = check({ ...ACCEPTED, publishedReachable: false });
    expect(result.status).toBe(0);
    expect(result.out).toContain("(10.67.67.251 port 3100): BLOCKED ECONNREFUSED");
  });

  it.each([
    ["another port", "10.67.67.251:3000"],
    ["a port that starts the same", "10.67.67.251:31000"],
    ["a port that ends the same", "10.67.67.251:13100"],
    ["another address on the same port", "10.67.67.250:3100"],
    ["an address that starts the same", "10.67.67.2:3100"],
    ["an address that ends the same", "110.67.67.251:3100"],
    ["an address that differs where the dots are", "10.67.67x251:3100"],
    ["the address written as IPv6", "[::ffff:10.67.67.251]:3100"]
  ])("fails when %s connects", (_name, published) => {
    const result = check({ published, publishedReachable: true });
    expect(result.status).toBe(1);
    expect(result.out).toMatch(/^FAIL: agent host cannot reach the published address .*: CONNECTED$/m);
    expect(result.out).not.toContain("check passed");
  });

  it("takes no other address from the environment", () => {
    const { env } = fakes({ ...SEPARATE, published: "10.0.0.5:8123", publishedReachable: true });
    const result = spawnSync("bash", [resolve(root, "scripts/check-agent-host-network.sh")], {
      env: { ...env, ACCEPTED_ADDRESS: "10.0.0.5", ACCEPTED_PORT: "8123" },
      encoding: "utf8",
      timeout: 60_000
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toMatch(/FAIL: .*published address \(10\.0\.0\.5 port 8123\): CONNECTED/);
  });

  it.each<[string, Partial<Topology>, RegExp]>([
    ["the app's own address connects too", { hostNetworks: ["rf_default"] }, /^FAIL: agent host cannot reach the app .*: CONNECTED$/m],
    ["the gateway connects too", { gatewayReachable: true }, /^FAIL: .*through its gateway .*port 3100\): CONNECTED$/m],
    ["outbound access is blocked", { outboundBlocked: true }, /^FAIL: agent host still has outbound access .*BLOCKED/m],
    ["the control cannot connect", { controlBlocked: true }, /^FAIL: the control could not connect/m],
    ["the accepted probe gives no network result", { publishedExec: { output: "hello\n", status: 0 } }, /^FAIL: .*10\.67\.67\.251 port 3100\): the probe did not run/m],
    ["the accepted probe fails after printing", { publishedExec: { output: "CONNECTED\n", status: 1 } }, /^FAIL: .*10\.67\.67\.251 port 3100\): the probe did not run/m]
  ])("still fails when %s", (_name, changes, message) => {
    const result = check({ ...ACCEPTED, ...changes });
    expect(result.status).toBe(1);
    expect(result.out).toMatch(message);
    expect(result.out).not.toContain("check passed");
  });
});

describe("the agent host deploy runs the network check", { timeout: 120_000 }, () => {
  it("passes on separate networks, after the conversations are resumed", () => {
    const result = runScript("deploy-agent-host.sh", SEPARATE);
    expect(result.status).toBe(0);
    expect(result.out).toContain("Done:");
    const resumed = result.calls.findIndex((call) => call.includes("resume-all"));
    expect(resumed).toBeGreaterThan(-1);
    expect(result.calls.indexOf("compose ps -q agent-host")).toBeGreaterThan(resumed);
  });

  it("reports success when the only connection is the accepted address", () => {
    const result = runScript("deploy-agent-host.sh", { ...SEPARATE, published: "10.67.67.251:3100", publishedReachable: true });
    expect(result.status).toBe(0);
    expect(result.out).toContain("Done:");
  });

  it("fails when another published address connects", () => {
    const result = runScript("deploy-agent-host.sh", { ...SEPARATE, published: "10.67.67.250:3100", publishedReachable: true });
    expect(result.status).toBe(1);
    expect(result.out).not.toContain("Done:");
  });

  it("stops before it builds or pauses anything when the deploy would open more than now", () => {
    const { env, calls } = fakes(SEPARATE);
    const checkout = mainCheckout();
    mkdirSync(join(checkout, ".data"));
    writeFileSync(join(checkout, ".data", "approved-exposure.json"), JSON.stringify({ id: "a".repeat(32), entries: [] }));
    for (const script of ["deploy-agent-host.sh", "deploy-web.sh"]) {
      const result = spawnSync("bash", [join(checkout, "scripts", script)], { env, encoding: "utf8", timeout: 60_000 });
      expect(result.status, script).toBe(1);
      expect(result.stderr, script).toContain("REFUSED");
    }
    expect(calls().filter((call) => /build|drain|up -d/.test(call))).toEqual([]);
  });

  it("fails on a shared network, saying the host is already replaced", () => {
    const result = runScript("deploy-agent-host.sh", { ...SEPARATE, hostNetworks: ["rf_default"] });
    expect(result.status).toBe(1);
    expect(result.err).toMatch(/ALREADY replaced, conversations were resumed/);
    expect(result.err).toContain("nothing was rolled back");
    expect(result.out).not.toContain("Done:");
  });

  it("is an executable bash script that both deploy scripts call", () => {
    for (const name of ["deploy-web.sh", "deploy-agent-host.sh"]) {
      expect(read(`scripts/${name}`), name).toContain("NETWORK_CHECK=(bash scripts/check-agent-host-network.sh)");
    }
    expect(read("scripts/check-agent-host-network.sh")).toMatch(/never by an agent/);
  });
});

/** What differs from the separation of the two networks in the compose file; empty when it holds. */
function topologyProblems(composeFile: string): string[] {
  const settings = composeFile.replace(/^\s*#.*\n/gm, "");
  const service = (name: string) =>
    new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z-]+:\\n|^volumes:)`, "m").exec(settings)?.[1] ?? "";
  const list = (name: string, key: string) =>
    new RegExp(`^ {4}${key}:\\n((?: {6}- .*\\n)+)`, "m").exec(service(name))?.[1].trim().split(/\s*\n\s*/);
  const found: string[] = [];
  for (const [name, network] of [["app", "default"], ["agent-host", "agents"]]) {
    if (JSON.stringify(list(name, "networks")) !== JSON.stringify([`- ${network}`])) found.push(`${name} is not only on ${network}`);
    if (service(name).match(/^ *networks:/gm)?.length !== 1) found.push(`${name} does not have one networks key`);
    if (/network_mode|^ *(extends|links):|<<:/m.test(service(name))) found.push(`${name} takes a network another way`);
    if (!list(name, "volumes")?.includes("- rf_run:/srv/recursive-factory/run")) found.push(`${name} does not mount rf_run`);
  }
  const networks = /^networks:\n((?: .*\n?)*)/m.exec(settings)?.[1].trimEnd();
  if (networks !== "  agents:") found.push("agents is not declared as a plain bridge");
  const mounts = ["code:/srv/recursive-factory/code", "data:/srv/recursive-factory/data", "homes:/srv/recursive-factory/homes", "run:/srv/recursive-factory/run"];
  const expected = [...mounts.map((mount) => `- rf_${mount}`), "- ${RF_HOST_LOGS_DIR:-./.data/logs}:/srv/recursive-factory/logs"];
  if (JSON.stringify(list("agent-host", "volumes")) !== JSON.stringify(expected)) found.push("agent-host's mounts changed");
  return found;
}

describe("compose: the agent host is not on the app's network", () => {
  const compose = read("docker-compose.yml");

  it("puts each on its own network and keeps the socket volume and the host's mounts", () => {
    expect(topologyProblems(compose)).toEqual([]);
  });

  it.each<[string, string, string]>([
    ["the host has no network of its own", "    networks:\n      - agents\n", ""],
    ["the host is also on the app's network", "      - agents\n", "      - agents\n      - default\n"],
    ["the app joins the host's network", "      - default\n", "      - default\n      - agents\n"],
    ["agents is internal", "  agents:\n", "  agents:\n    internal: true\n"],
    ["the default network is renamed to the host's", "  agents:\n", "  agents:\n  default:\n    name: agents\n"]
  ])("notices that %s", (_name, from, to) => {
    expect(compose).toContain(from);
    expect(topologyProblems(compose.replace(from, to))).not.toEqual([]);
  });

  it("leaves the published-port collector able to read the file", () => {
    const line = collectContainerConfig({
      project: {} as never,
      playbook: { id: "p", windowHours: 24, reviewTargets: undefined },
      now: new Date(),
      repoRoot: root,
      env: {}
    });
    expect(line).toContain("Published ports: ${RF_HOST_BIND:-127.0.0.1}:${RF_HOST_PORT:-3000}:3000");
    expect(line).not.toContain("could not verify");
  });
});
