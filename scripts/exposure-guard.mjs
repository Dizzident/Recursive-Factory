#!/usr/bin/env node
// Compares who could reach the containers after a deploy with what the project owner approved, before anything is
// recreated: node scripts/exposure-guard.mjs up <the options and services of the "compose up" that follows>. Run by
// scripts/deploy-web.sh and scripts/deploy-agent-host.sh on the server, never by an agent. They hand over the very words
// "up" is then started with, and COMPOSE; every other setting of the shell reaches both alike.
//
// - The first run records what the running containers publish now as the approved state: that is live already.
// - A deploy that opens nothing new passes. One that does is refused, and the app asks the owner; once a person said yes
//   to exactly that change, the next run passes and records the new state.
//
// The settings compose prints hold secrets: they are read in this process only. What is stored (.data/approved-exposure.json,
// mode 0600) and what is handed to the app (.data/updater-status/exposure-request.json) is hashes and descriptions. The
// only value in a description is the path of a folder a container would see; never an address or a key from .env.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const STATE = join(root, ".data", "approved-exposure.json");
const REQUEST = join(root, ".data", "updater-status", "exposure-request.json");
const compose = (process.env.COMPOSE || "docker compose").split(/\s+/);
const digest = (text) => createHash("sha256").update(text).digest("hex").slice(0, 32);

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 120_000 });
  // The output is not repeated: it can hold secrets.
  if (result.status !== 0) throw new Error(`"${[command, ...args.slice(0, 2)].join(" ")}" failed`);
  return result.stdout;
}

function reachOf(address) {
  const bare = address.replace(/^\[|\]$/g, "").toLowerCase();
  if (/^127\./.test(bare) || bare === "::1") return "this server only";
  if (/^(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\./.test(bare) || /^f(?:[cd]|e8)/.test(bare)) return "your private network";
  return !bare || bare === "0.0.0.0" || bare === "::" ? "every network the server is on" : "a public address";
}

/** One thing a container opens: `key` tells two of them apart, `said` is for a person. */
function entry(service, kind, value, said) {
  return { key: `${service}:${digest(JSON.stringify([service, kind, value]))}`, said: `${service}: ${said}` };
}

function port(service, target, protocol, address, published) {
  const reach = reachOf(address);
  // Open to this server only is not open.
  return reach === "this server only" ? [] : [entry(service, "port", [String(target), protocol, ["", "::"].includes(address) ? "0.0.0.0" : address, String(published)], `port ${target} is reachable from ${reach}`)];
}

function rights(service, settings) {
  return Object.entries(settings).flatMap(([name, value]) => {
    const values = (Array.isArray(value) ? value : [value]).filter((one) => one && one !== "private" && one !== "no-new-privileges:true" && one !== "no-new-privileges");
    return values.map((one) => entry(service, name, one, `has more rights on the server (${name.replace(/_/g, " ")})`));
  });
}

/** Options of "up" that start nothing more and take no value. */
const UP_OPTIONS = new Set(["-d", "--detach", "--no-deps", "--force-recreate"]);

/** The services "compose up" starts with these words. Without --no-deps it could start others as well. */
function startedBy(words) {
  const [command, ...rest] = words;
  const names = rest.filter((word) => !word.startsWith("-"));
  if (command !== "up" || !names.length || !rest.includes("--no-deps") || rest.some((word) => word.startsWith("-") && !UP_OPTIONS.has(word))) {
    throw new Error("it was not told exactly what is started: up --no-deps <service>");
  }
  return names;
}

/** A folder as a person reads it: one line, not too long. */
const shown = (path) => String(path).replace(/[^\x20-\x7e]/g, "?").slice(0, 120);

/** What compose would create for these services from the files and .env as they are now. One that is not started opens nothing. */
function planned(names) {
  const config = JSON.parse(run(compose[0], [...compose.slice(1), "config", "--format", "json"]));
  const services = Object.entries(config.services ?? {}).filter(([name]) => names.includes(name));
  if (!names.length || services.length !== names.length) throw new Error("compose does not name the services to start");
  return services.flatMap(([service, own]) => [
    ...(own.ports ?? []).flatMap((one) => port(service, one.target, one.protocol ?? "tcp", one.host_ip ?? "", one.published ?? "")),
    ...(own.network_mode ? [entry(service, "network", own.network_mode, "joins another network mode")] : Object.keys(own.networks ?? { default: null }).map((name) => entry(service, "network", config.networks?.[name]?.name ?? name, "joins another network"))),
    ...(own.volumes ?? []).filter((one) => one.type === "bind").map((one) => entry(service, "folder", one.source, `sees another folder of the server: ${shown(one.source)}`)),
    ...rights(service, { privileged: own.privileged ? "yes" : "", cap_add: own.cap_add, pid: own.pid, ipc: own.ipc, devices: (own.devices ?? []).map((one) => (typeof one === "string" ? one.split(":")[0] : one.source)), security_opt: own.security_opt })
  ]);
}

/** What the running containers have, in the same terms. */
function live() {
  const ids = run(compose[0], [...compose.slice(1), "ps", "-q"]).split("\n").map((line) => line.trim()).filter(Boolean);
  if (!ids.length) throw new Error("no container runs, so there is no approved state to compare with; start the app once with docker compose, then deploy");
  return JSON.parse(run(process.env.DOCKER || "docker", ["inspect", ...ids])).flatMap((one) => {
    const service = one.Config?.Labels?.["com.docker.compose.service"] ?? "unknown";
    const host = one.HostConfig ?? {};
    const own = /^(?:host|none|bridge|container:|service:)/.test(host.NetworkMode ?? "");
    return [
      ...Object.entries(host.PortBindings ?? {}).flatMap(([name, bindings]) => (bindings ?? []).flatMap((binding) => port(service, name.split("/")[0], name.split("/")[1] ?? "tcp", binding.HostIp ?? "", binding.HostPort ?? ""))),
      ...(own ? [entry(service, "network", host.NetworkMode, "joins another network mode")] : Object.keys(one.NetworkSettings?.Networks ?? {}).map((name) => entry(service, "network", name, "joins another network"))),
      ...(one.Mounts ?? []).filter((mount) => mount.Type === "bind").map((mount) => entry(service, "folder", mount.Source, `sees another folder of the server: ${shown(mount.Source)}`)),
      ...rights(service, { privileged: host.Privileged ? "yes" : "", cap_add: host.CapAdd, pid: host.PidMode, ipc: host.IpcMode === "shareable" ? "" : host.IpcMode, devices: (host.Devices ?? []).map((device) => device.PathOnHost), security_opt: host.SecurityOpt })
    ];
  });
}

function save(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.new`, `${JSON.stringify(value)}\n`, { mode: path === STATE ? 0o600 : 0o644 });
  renameSync(`${path}.new`, path);
}

/** `id` is new with every approved state, so a yes given for one deploy does not count for the same change later on. */
const newState = (entries) => ({ id: randomBytes(16).toString("hex"), entries: [...new Set(entries.map(({ key }) => key))].sort() });

function approvedState() {
  if (!existsSync(STATE)) {
    const state = newState(live());
    save(STATE, state);
    console.log("Recorded who can reach the running containers now as the approved starting state.");
    return state;
  }
  const state = JSON.parse(readFileSync(STATE, "utf8"));
  if (!/^[0-9a-f]{32}$/.test(state?.id) || !Array.isArray(state.entries)) throw new Error(`${STATE} cannot be read`);
  return state;
}

/** Asks the app's own store, inside its container, whether a person said yes. */
function personSaidYes(request) {
  const answer = spawnSync(compose[0], [...compose.slice(1), "exec", "-T", "app", "node", "scripts/exposure-answer.mjs", request], { cwd: root, encoding: "utf8", timeout: 60_000 });
  return answer.status === 0 && answer.stdout.trim() === `yes ${request}`;
}

function main() {
  const started = startedBy(process.argv.slice(2));
  const state = approvedState();
  const next = planned(started);
  // What this deploy closes is no longer approved afterwards; a container it does not start keeps what it has.
  const others = state.entries.filter((key) => !started.includes(key.split(":")[0]));
  const opened = next.filter(({ key }) => !state.entries.includes(key));
  if (!opened.length) {
    const left = newState([...next, ...others.map((key) => ({ key }))]);
    if (left.entries.length < state.entries.length) save(STATE, left);
    console.log("PASS: nothing becomes reachable that the owner has not approved.");
    return 0;
  }
  const request = digest(JSON.stringify([state.id, [...new Set(opened.map(({ key }) => key))].sort()]));
  const said = [...new Set(opened.map((one) => one.said))].sort();
  if (personSaidYes(request)) {
    save(STATE, newState([...next, ...others.map((key) => ({ key }))]));
    console.log("PASS: a person approved this change of who can reach the app. It is the approved state now.");
    return 0;
  }
  save(REQUEST, { id: request, changes: said.slice(0, 20) });
  console.error("REFUSED: this deploy would open something the owner has not approved:");
  for (const line of said) console.error(`  - ${line}`);
  console.error("Nothing was changed. The app asks the owner within a few minutes; run the deploy again after a yes.");
  return 1;
}

try {
  process.exit(main());
} catch (error) {
  console.error(`REFUSED: the check of who can reach the app could not run: ${error instanceof Error ? error.message : "unknown error"}. Nothing was changed.`);
  process.exit(1);
}
