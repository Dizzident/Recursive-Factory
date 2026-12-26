/** The deploy check of who can reach the containers: with a fake compose and docker, never the real ones. */
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { answerDecision } from "@/lib/autonomy/decisions";
import { getDb } from "@/lib/db/connection";
import { listAttentionItems } from "@/lib/mock-db";
import { raiseDeployQuestion } from "@/lib/must-ask/deploy-request";

import { makeFactoryProject } from "./playbooks-helpers";
import { makeTempDir } from "./temp";

const root = resolve(__dirname, "..");
const SECRET = "a-setting-nobody-may-see";
type Service = Record<string, unknown>;

let dir: string;
const state = () => join(dir, ".data", "approved-exposure.json");
const request = () => join(dir, ".data", "updater-status", "exposure-request.json");

/** What the containers run with now, and what the next deploy would start. */
function world(live: object[], next: Record<string, Service>, networks: object = { default: { name: "rf_default" } }) {
  writeFileSync(join(dir, "live.json"), JSON.stringify(live));
  writeFileSync(join(dir, "ids"), live.length ? "c1\n" : "");
  writeFileSync(join(dir, "config.json"), JSON.stringify({ services: next, networks }));
}
const running = (ip: string, more: object = {}, port = "3000") => ({
  Config: { Labels: { "com.docker.compose.service": "app" }, Env: [`X=${SECRET}`] },
  HostConfig: { NetworkMode: "rf_default", IpcMode: "private", PortBindings: { "3000/tcp": [{ HostIp: ip, HostPort: port }] }, ...more },
  NetworkSettings: { Networks: { rf_default: {} } },
  Mounts: []
});
const service = (ip: string, more: Service = {}, port = "3000"): Service => ({ environment: { X: SECRET }, networks: { default: null }, ports: [{ target: 3000, published: port, host_ip: ip, protocol: "tcp" }], ...more });

const guard = (...services: string[]) => check("up", "-d", "--no-deps", "--force-recreate", ...(services.length ? services : ["app"]));

/** With the words `docker compose` would be given. */
function check(...words: string[]) {
  const result = spawnSync(process.execPath, [join(dir, "scripts", "exposure-guard.mjs"), ...words], {
    encoding: "utf8",
    env: { PATH: `${dir}${delimiter}${process.env.PATH}`, COMPOSE: join(dir, "compose"), RF_DB_PATH: getDb().name } as unknown as NodeJS.ProcessEnv
  });
  expect(result.stdout + result.stderr).not.toContain(SECRET);
  return { status: result.status, out: result.stdout + result.stderr };
}

beforeEach(() => {
  dir = makeTempDir("rf-exposure-");
  mkdirSync(join(dir, "scripts"));
  for (const name of ["exposure-guard.mjs", "exposure-answer.mjs"]) cpSync(join(root, "scripts", name), join(dir, "scripts", name));
  // `exec -T app node <script> <id>` runs the script here, where it finds its library.
  const fake = (cases: string) => `#!/bin/sh\ncase "$*" in\n${cases}\n*) exit 9;;\nesac\n`;
  writeFileSync(join(dir, "compose"), fake(`"config --format json") cat "${dir}/config.json";;\n"ps -q") cat "${dir}/ids";;\n"exec -T app node scripts/exposure-answer.mjs "*) exec "${process.execPath}" "${root}/scripts/exposure-answer.mjs" "$6";;`));
  writeFileSync(join(dir, "docker"), fake(`"inspect c1") cat "${dir}/live.json";;`));
  for (const name of ["compose", "docker"]) chmodSync(join(dir, name), 0o755);
  makeFactoryProject();
  vi.stubEnv("RF_UPDATER_STATUS_DIR", join(dir, ".data", "updater-status"));
  return () => vi.unstubAllEnvs();
});

describe("the state that is approved", () => {
  it("starts as what runs now, and holds no address, folder or setting", () => {
    world([running("10.1.2.3")], { app: service("10.1.2.3") });
    const result = guard();
    expect(result).toMatchObject({ status: 0 });
    expect(result.out).toContain("Recorded who can reach the running containers now");
    expect(result.out).not.toContain("10.1.2.3");
    expect(readFileSync(state(), "utf8")).not.toMatch(/10\.1\.2\.3|rf_default|setting/);
    expect(statSync(state()).mode & 0o777).toBe(0o600);
    expect(existsSync(request())).toBe(false);
  });

  it("refuses the first deploy too, when it opens more than what runs now", () => {
    world([running("127.0.0.1")], { app: service("0.0.0.0") });
    expect(guard()).toMatchObject({ status: 1 });
  });

  it("refuses when its record cannot be read", () => {
    world([running("127.0.0.1")], { app: service("127.0.0.1") });
    mkdirSync(join(dir, ".data"));
    for (const text of ["{}", "", JSON.stringify({ id: "x", entries: [] })]) {
      writeFileSync(state(), text);
      expect(guard()).toMatchObject({ status: 1, out: expect.stringContaining("could not run") });
    }
  });

  it("refuses when nothing runs that it could start from", () => {
    world([], { app: service("127.0.0.1") });
    expect(guard()).toMatchObject({ status: 1 });
    expect(existsSync(state())).toBe(false);
  });

  it("looks at the service that is started, not at others", () => {
    world([running("127.0.0.1")], { app: service("127.0.0.1"), test: service("0.0.0.0") });
    expect(guard("app")).toMatchObject({ status: 0 });
    expect(guard("app", "test")).toMatchObject({ status: 1 });
    expect(guard("another")).toMatchObject({ status: 1 });
  });

  it.each([
    ["no words", []],
    ["another command", ["run", "--no-deps", "app"]],
    ["no service, which is all of them", ["up", "-d", "--no-deps"]],
    ["the services it depends on as well", ["up", "-d", "app"]],
    ["an option that changes what is started", ["up", "--no-deps", "--scale=app=2", "app"]],
    ["only the name of a service", ["app"]]
  ])("refuses when it is not told exactly what is started: %s", (_name, words) => {
    world([running("127.0.0.1")], { app: service("127.0.0.1") });
    expect(check(...words)).toMatchObject({ status: 1, out: expect.stringContaining("not told exactly what is started") });
    expect(existsSync(state())).toBe(false);
  });

  it("refuses when compose cannot say what it would start", () => {
    world([running("127.0.0.1")], {});
    expect(guard()).toMatchObject({ status: 1 });
  });
});

describe("a deploy", () => {
  beforeEach(() => {
    world([running("10.1.2.3")], { app: service("10.1.2.3") });
    expect(guard().status).toBe(0);
  });

  it.each<[string, Service]>([
    ["the same", service("10.1.2.3")],
    ["open to the server only", service("127.0.0.1")],
    ["one more port for the server only", service("10.1.2.3", { ports: [...(service("10.1.2.3").ports as object[]), { target: 9, published: "9", host_ip: "127.0.0.1" }] })],
    ["a new setting", service("10.1.2.3", { environment: { Y: "1" } })]
  ])("passes: %s", (_name, next) => {
    world([], { app: next });
    expect(guard()).toMatchObject({ status: 0 });
  });

  it.each<[string, Service, string]>([
    ["every address", service("0.0.0.0"), "every network the server is on"],
    ["no address", service(""), "every network the server is on"],
    ["another address of the private network", service("10.1.2.4"), "your private network"],
    ["a public address", service("8.8.8.8"), "a public address"],
    ["another port", service("10.1.2.3", {}, "80"), "your private network"],
    ["the server's own network", service("10.1.2.3", { network_mode: "host" }), "network mode"],
    ["one more network", service("10.1.2.3", { networks: { default: null, other: null } }), "joins another network"],
    ["all rights on the server", service("10.1.2.3", { privileged: true }), "more rights"],
    ["one more right", service("10.1.2.3", { cap_add: ["SYS_ADMIN"] }), "more rights"],
    ["the server's processes", service("10.1.2.3", { pid: "host" }), "more rights"],
    ["a folder of the server", service("10.1.2.3", { volumes: [{ type: "bind", source: "/var/run/docker.sock", target: "/x" }] }), "another folder of the server: /var/run/docker.sock"]
  ])("is refused: %s", (_name, next, said) => {
    world([], { app: next });
    const before = readFileSync(state(), "utf8");
    const result = guard();
    expect(result.status).toBe(1);
    expect(result.out).toContain(said);
    expect(readFileSync(state(), "utf8")).toBe(before);
  });
});

it("what a deploy closed asks again, and what another container has open stays approved", () => {
  const both = { app: service("10.1.2.3"), other: service("10.1.2.3") };
  world([running("10.1.2.3"), { ...running("10.1.2.3"), Config: { Labels: { "com.docker.compose.service": "other" }, Env: [] } }], both);
  expect(guard().status).toBe(0);
  world([], { ...both, app: service("127.0.0.1") });
  expect(guard().status).toBe(0);
  world([], both);
  expect(guard("other").status).toBe(0);
  expect(guard("app").status).toBe(1);
});

describe("the owner's answer", () => {
  const open = () => listAttentionItems({ status: "open" }).filter((item) => item.decision?.ruleId === "must_ask:access");
  /** A refused deploy, and the app's question about it. */
  function refused(next: Service) {
    world([running("10.1.2.3")], { app: next });
    expect(guard().status).toBe(1);
    raiseDeployQuestion();
    raiseDeployQuestion();
    expect(open()).toHaveLength(1);
    return open()[0];
  }

  it("lets exactly that change through, once", async () => {
    const item = refused(service("0.0.0.0"));
    expect(item.detail).toContain("every network the server is on");
    expect(await answerDecision({ itemId: item.id, user: { id: "u-admin" }, optionId: "allow" })).toMatchObject({ ok: true });
    world([], { app: service("0.0.0.0", { privileged: true }) });
    expect(guard().status).toBe(1);
    world([], { app: service("0.0.0.0") });
    expect(guard().out).toContain("a person approved this change");
    expect(guard().out).toContain("nothing becomes reachable");
  });

  it("does not come from the operator, whatever the screen says", async () => {
    const item = refused(service("0.0.0.0"));
    getDb().prepare("UPDATE records SET json = json_set(json, '$.kind', 'operator') WHERE type = 'user' AND id = 'u-admin'").run();
    expect(await answerDecision({ itemId: item.id, user: { id: "u-admin" }, optionId: "allow" })).toEqual({ ok: false, error: "forbidden" });
    expect(guard().status).toBe(1);
  });

  it("stops the deploy when it is a no", async () => {
    const item = refused(service("0.0.0.0"));
    expect(await answerDecision({ itemId: item.id, user: { id: "u-admin" }, optionId: "refuse" })).toMatchObject({ ok: true });
    expect(guard().status).toBe(1);
  });

  it("can be another one when the deploy is started again after a no", async () => {
    const item = refused(service("0.0.0.0"));
    await answerDecision({ itemId: item.id, user: { id: "u-admin" }, optionId: "refuse" });
    raiseDeployQuestion();
    expect(open()).toEqual([]);
    const later = new Date(Date.now() + 5000);
    expect(guard().status).toBe(1);
    utimesSync(request(), later, later);
    raiseDeployQuestion();
    raiseDeployQuestion();
    expect(open()).toHaveLength(1);
    expect(await answerDecision({ itemId: open()[0].id, user: { id: "u-admin" }, optionId: "allow" })).toMatchObject({ ok: true });
    expect(guard().status).toBe(0);
  });

  it("does not count when only the stored text claims it", () => {
    const item = refused(service("0.0.0.0"));
    // As if answered before the app recorded kinds, or by an account it does not know.
    getDb().prepare("UPDATE records SET json = json_set(json, '$.status', 'answered', '$.decision.answer', json('{\"optionId\":\"allow\"}')) WHERE id = ?").run(item.id);
    expect(guard().status).toBe(1);
  });
});

it.each(["deploy-web.sh", "deploy-agent-host.sh"])("%s starts exactly what it had checked", (script) => {
  const lines = readFileSync(join(root, "scripts", script), "utf8").split("\n").map((line) => line.replace(/#.*/, "").trim());
  const uses = lines.filter((line) => /\bUP\b|\bup\b/.test(line) && !line.startsWith("echo"));
  expect(uses).toEqual([
    expect.stringMatching(/^UP=\(up -d --no-deps --force-recreate (?:app|agent-host)\)$/),
    'COMPOSE="$COMPOSE" node scripts/exposure-guard.mjs "${UP[@]}"',
    expect.stringMatching(/^\$COMPOSE "\$\{UP\[@\]\}"(?: \|\| fail .*)?$/)
  ]);
  expect(lines.filter((line) => /^(?:export |\w+=)/.test(line) && /COMPOSE|DOCKER/.test(line) && !line.startsWith("COMPOSE=\"$COMPOSE\" "))).toEqual(['COMPOSE="${COMPOSE:-docker compose}"']);
});

it("a file the app cannot trust raises no question", () => {
  mkdirSync(join(dir, ".data", "updater-status"), { recursive: true });
  for (const text of ["", "{}", JSON.stringify({ id: "x", changes: ["a"] }), JSON.stringify({ id: "a".repeat(32), changes: [1] }), "x".repeat(20_000)]) {
    writeFileSync(request(), text);
    raiseDeployQuestion();
  }
  expect(listAttentionItems({ status: "open" }).filter((item) => item.decision?.ruleId === "must_ask:access")).toEqual([]);
});
