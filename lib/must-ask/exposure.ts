/** Who can reach the app: what the container settings allow, compared by effect, so order, layout and names do not count. */
import { worked } from "./source";
import type { Setting } from "./yaml";

export interface Exposure {
  about: string;
  what: string;
  /** Which containers, ports or networks, for the details only. */
  detail?: string;
  /** What is newly allowed. */
  state: string;
}

/** The value of `${NAME:-value}`; a setting without a default could be anything. */
function withDefaults(text: string): string {
  return text.replace(/\$\{\w+:?-([^{}]*)\}/g, "$1");
}

/** 0: only this machine. 1: one address of a private network. 2: every address, a public one, or one the file does not say. */
export function reachOf(address: string): 0 | 1 | 2 {
  const bare = address.replace(/^\[|\]$/g, "").toLowerCase();
  if (/^127\.\d+\.\d+\.\d+$/.test(bare) || bare === "::1" || bare === "localhost") return 0;
  return /^(?:10\.\d+|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7]))\.\d+\.\d+$/.test(bare) || /^f(?:[cd][0-9a-f]{2}|e80):[0-9a-f:]+$/.test(bare) ? 1 : 2;
}

interface Published {
  container: string;
  reach: 0 | 1 | 2;
  written: string;
}

function published(entry: readonly Setting[]): Published {
  const written = entry.map(({ keys, value }) => `${keys.at(-1)!.startsWith("#") ? "" : `${keys.at(-1)}=`}${value}`).join(" ");
  const long = (key: string) => entry.find(({ keys }) => keys.at(-1) === key)?.value;
  if (long("target") !== undefined) return { container: withDefaults(long("target")!), reach: long("host_ip") === undefined ? 2 : reachOf(withDefaults(long("host_ip")!)), written };
  const short = /^(?:(\[[^\]]*\]|[^:]*):)?(?:[^:]*:)?([^:]+)$/.exec(withDefaults(entry[0].value));
  // `host:container` has no address: the first part is a port then.
  const parts = withDefaults(entry[0].value).replace(/^\[[^\]]*\]/, "x").split(":").length;
  return { container: short?.[2].replace(/\/tcp$/, "") ?? written, reach: parts === 3 && short ? reachOf(short[1] ?? "") : 2, written };
}

interface Reach {
  /** By service and container port. */
  ports: Map<string, Published>;
  /** Pairs of containers that can reach each other, and containers on a network of their own making. */
  neighbours: Set<string>;
  /** Rights on the server itself. */
  rights: Set<string>;
}

const RIGHTS = new Set(["privileged", "cap_add", "devices", "pid", "ipc", "uts", "userns_mode", "security_opt", "cgroup", "extends", "external_links", "volumes_from"]);
const HARMLESS = /^(?:false|none|private|no-new-privileges(?::true)?)$/;
/** Folders of the server outside this project's, and the control socket of the container engine. */
const SERVER_FOLDER = /^(?:\/|~|\$\{?(?:HOME|PWD|USER)\b|\.\.)|docker\.sock/;

function add<T>(lists: Map<string, T[]>, key: string, value: T): void {
  const list = lists.get(key);
  if (list) list.push(value);
  else lists.set(key, [value]);
}

function read(settings: readonly Setting[]): Reach {
  const reach: Reach = { ports: new Map(), neighbours: new Set(), rights: new Set() };
  const services = new Map<string, Setting[]>();
  const outside = new Set<string>();
  for (const setting of settings) {
    const [top, name, ...rest] = setting.keys;
    if (top === "services" && name) add(services, name, { keys: rest, value: setting.value });
    else if (top === "networks" && name && rest.length && !["internal", "attachable", "labels"].includes(rest[0]) && setting.value !== "false") outside.add(name);
    else if (top === "volumes" && rest.join(".") === "driver_opts.device" && SERVER_FOLDER.test(setting.value)) reach.rights.add(`storage ${name}: folder ${setting.value}`);
    else if (top === "include") reach.rights.add(`include ${setting.value}`);
    // Without `services:` the whole file is one service.
    else if (top === "ports" || top === "network_mode") add(services, "app", setting);
  }
  const members = new Map<string, string[]>();
  for (const [service, own] of services) {
    const under = (key: string) => own.filter(({ keys }) => keys[0] === key);
    const entries = new Map<string, Setting[]>();
    for (const setting of under("ports")) add(entries, setting.keys[1] ?? "", setting);
    for (const entry of entries.values()) {
      if (!entry[0].value && entry.length === 1) continue;
      const port = published(entry);
      const key = `${service}:${port.container}`;
      if ((reach.ports.get(key)?.reach ?? -1) < port.reach) reach.ports.set(key, port);
    }
    const mode = under("network_mode")[0]?.value;
    const names = mode ? [] : under("networks").map(({ keys, value }) => (keys[1]?.startsWith("#") ? value : (keys[1] ?? value))).filter(Boolean);
    for (const name of mode ? [] : new Set(names.length ? names : ["default"])) {
      add(members, name, service);
      if (outside.has(name)) reach.neighbours.add(`${service} on the outside network ${name}`);
    }
    if (mode?.startsWith("service:")) reach.neighbours.add([service, mode.slice(8)].sort().join(" with "));
    else if (mode && mode !== "none") reach.neighbours.add(`${service} on the server's network ${mode}`);
    for (const { keys, value } of own) {
      if (RIGHTS.has(keys[0]) && !HARMLESS.test(value)) reach.rights.add(`${service}: ${keys.filter((key) => !key.startsWith("#")).join(".")} ${value}`);
      if (keys[0] === "volumes" && SERVER_FOLDER.test(value)) reach.rights.add(`${service}: folder ${value}`);
    }
  }
  // Every pair is kept as a text, which takes far more than a step.
  for (const services of members.values()) worked(services.length ** 2 * 20);
  for (const services of members.values()) for (const one of services) for (const other of services) if (one < other) reach.neighbours.add(`${one} with ${other}`);
  return reach;
}

/** What the second settings allow that the first did not. A port that only this machine can reach is not published. */
export function exposureWidened(before: readonly Setting[], after: readonly Setting[]): Exposure[] {
  const [had, has] = [read(before), read(after)];
  const ports = [...has.ports].filter(([key, port]) => {
    const old = had.ports.get(key);
    return port.reach > (old?.reach ?? 0);
  });
  const neighbours = [...has.neighbours].filter((entry) => !had.neighbours.has(entry));
  const rights = [...has.rights].filter((entry) => !had.rights.has(entry));
  // A container that is new counts too: one that passes requests on from outside needs no published port. In a file that is
  // new as a whole there is nothing it could come close to.
  const closer = neighbours.filter((entry) => !entry.includes(" with ") || before.length > 0);
  return [
    ...(ports.length ? [{ about: "ports", what: `The app would be reachable from more places: from ${ports.some(([, port]) => port.reach !== 1) ? "every network the server is on" : "your private network"}.`, detail: ports.map(([key, port]) => `${key.split(":")[0]} port ${port.container} from ${port.reach === 1 ? "your private network" : "every network the server is on"}`).join(", "), state: ports.map(([key, port]) => `${key} ${port.written}`).sort().join("\n") }] : []),
    ...(closer.length ? [{ about: "networks", what: "More programs could reach the app's containers over the network.", detail: closer.join(", "), state: closer.sort().join("\n") }] : []),
    ...(rights.length ? [{ about: "rights", what: "A container would get more access to the server itself.", detail: rights.map((entry) => entry.slice(0, 80)).join(", "), state: rights.sort().join("\n") }] : [])
  ];
}
