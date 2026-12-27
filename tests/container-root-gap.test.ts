import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// The threat model has a Known gap that describes how the containers run. A failure here means those facts
// changed: update that gap in docs/security/known-gaps/ together with this test.

const read = (path: string) => readFileSync(join(process.cwd(), path), "utf8");
const dockerfile = read("Dockerfile");
const compose = read("docker-compose.yml");
const GAP_TITLE = "**The app and agent host containers run as root.**";

/** The text of each service in the compose file, by name. */
function services(document: string): Record<string, string> {
  const block = document.split(/^services:\n/m)[1]?.split(/^(?=\S)/m)[0] ?? "";
  const parts = block.split(/^ {2}([\w-]+):\n/m);
  const result: Record<string, string> = {};
  for (let index = 1; index < parts.length; index += 2) result[parts[index]] = parts[index + 1];
  return result;
}

/** What differs from the container facts the gap states; empty when they all still hold. */
function differences(docker: string, composeFile: string): string[] {
  const found: string[] = [];
  if (/^\s*USER\s/im.test(docker)) found.push("Dockerfile has a USER instruction");
  if (!/^ENV RF_APP_USER=root$/m.test(docker)) found.push("Dockerfile RF_APP_USER is not root");
  const byName = services(composeFile);
  for (const name of ["app", "agent-host", "test"]) {
    if (!/^\s+RF_APP_USER: root$/m.test(byName[name] ?? "")) found.push(`${name} RF_APP_USER is not root`);
  }
  for (const name of ["app", "agent-host"]) {
    // The host folder is `.data/logs`, or the one the host updater names from its config (RF_HOST_LOGS_DIR).
    if (!/^\s+- \$\{RF_HOST_LOGS_DIR:-\.\/\.data\/logs\}:\/srv\/recursive-factory\/logs$/m.test(byName[name] ?? "")) found.push(`${name} has no logs bind mount`);
  }
  const settings = composeFile.replace(/^\s*#.*$/gm, "");
  const active = services(settings);
  const host = active["agent-host"] ?? "";
  // Anywhere in the service, so map, list and inline forms and a secret passed under another name all count.
  for (const secret of ["SESSION_SECRET", "APP_ENCRYPTION_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]) {
    if (new RegExp(`\\b${secret}\\b`).test(host)) found.push(`agent-host names ${secret}`);
  }
  if (/^\s*env_file\s*:/m.test(host)) found.push("agent-host has an env_file");
  // A merge, an alias or `extends` brings in settings that the service's own text does not name.
  if (/<<\s*:|^\s*extends\s*:|(?::|^\s*-)\s+\*[\w-]+/m.test(host)) found.push("agent-host takes settings from elsewhere");
  for (const name of ["app", "agent-host"]) {
    for (const volume of ["code", "data", "homes"]) {
      const line = new RegExp(`^\\s+- rf_${volume}:/srv/recursive-factory/${volume}$`, "m");
      if (!line.test(active[name] ?? "")) found.push(`${name} does not mount rf_${volume}`);
    }
  }
  // The gap counts the database among what the data volume holds.
  if (!/^\s+RF_DB_PATH: \/srv\/recursive-factory\/data\//m.test(active.app ?? "")) found.push("app database is not on rf_data");
  const absent: [string, RegExp][] = [
    ["privileged", /^\s*privileged:/m],
    ["cap_add", /^\s*cap_add:/m],
    ["host PID", /^\s*pid:\s*["']?host/m],
    ["host network", /^\s*network_mode:\s*["']?host/m],
    ["user", /^\s*user:/m],
    ["Docker socket", /docker\.sock/]
  ];
  for (const [label, pattern] of absent) if (pattern.test(settings)) found.push(`compose sets ${label}`);
  return found;
}

describe("containers running as root (threat model Known gap)", () => {
  it("still match what the gap states", () => {
    expect(differences(dockerfile, compose)).toEqual([]);
  });

  it("is recorded as a known gap", () => {
    const folder = join(process.cwd(), "docs/security/known-gaps");
    const items = readdirSync(folder).filter((name) => name.endsWith(".md") && name !== "index.md").map((name) => readFileSync(join(folder, name), "utf8"));
    expect(items.filter((item) => item.replace(/^\d+\.\s+/, "").startsWith(GAP_TITLE))).toHaveLength(1);
  });

  const inService = (name: string, line: string) => compose.replace(`\n  ${name}:\n`, `\n  ${name}:\n    ${line}\n`);

  it.each([
    ["a USER line", `${dockerfile}\nUSER node\n`, compose],
    ["another app user in the image", dockerfile.replace("RF_APP_USER=root", "RF_APP_USER=node"), compose],
    ["another app user in compose", dockerfile, compose.replace("RF_APP_USER: root", "RF_APP_USER: node")],
    ["a privileged service", dockerfile, inService("app", "privileged: true")],
    ["added capabilities", dockerfile, inService("agent-host", "cap_add: [SYS_ADMIN]")],
    ["host PID", dockerfile, inService("app", "pid: host")],
    ["host network", dockerfile, inService("app", 'network_mode: "host"')],
    ["a compose user", dockerfile, inService("agent-host", 'user: "1000"')],
    ["the Docker socket", dockerfile, compose.replace("- rf_run:", "- /var/run/docker.sock:/var/run/docker.sock\n      - rf_run:")],
    ["a removed logs mount", dockerfile, compose.replace("- ${RF_HOST_LOGS_DIR:-./.data/logs}:", "- rf_logs:")]
  ])("notices %s", (_name, docker, composeFile) => {
    expect(differences(docker, composeFile)).not.toEqual([]);
  });

  /** A copy of the compose file with only the agent host's text altered. */
  const inAgentHost = (from: string, to: string) => {
    const start = compose.indexOf("\n  agent-host:\n");
    const end = compose.indexOf("\n  test:\n");
    return compose.slice(0, start) + compose.slice(start, end).replace(from, to) + compose.slice(end);
  };
  const addedVariable = (line: string) => inAgentHost("      RF_ROLE: agent-host\n", `      RF_ROLE: agent-host\n      ${line}\n`);
  const mount = (volume: string) => `      - rf_${volume}:/srv/recursive-factory/${volume}\n`;

  it.each([
    ["a session secret", addedVariable("SESSION_SECRET: ${SESSION_SECRET}"), "agent-host names SESSION_SECRET"],
    ["an encryption key in list form", inAgentHost("    volumes:\n", "    environment:\n      - APP_ENCRYPTION_KEY\n    volumes:\n"), "agent-host names APP_ENCRYPTION_KEY"],
    ["a Claude token in inline form", inAgentHost("    volumes:\n", "    environment: [CLAUDE_CODE_OAUTH_TOKEN]\n    volumes:\n"), "agent-host names CLAUDE_CODE_OAUTH_TOKEN"],
    ["a secret under another name", addedVariable("OTHER_NAME: ${SESSION_SECRET}"), "agent-host names SESSION_SECRET"],
    ["an env_file", inAgentHost("    init: true\n", "    init: true\n    env_file: .env\n"), "agent-host has an env_file"],
    ["a YAML merge", addedVariable("<<: *app-environment"), "agent-host takes settings from elsewhere"],
    ["a YAML alias", inAgentHost("    volumes:\n", "    environment: *app-environment\n    volumes:\n"), "agent-host takes settings from elsewhere"],
    ["an extends", inAgentHost("    init: true\n", "    extends: app\n"), "agent-host takes settings from elsewhere"],
    ["no code mount on the agent host", inAgentHost(mount("code"), ""), "agent-host does not mount rf_code"],
    ["a commented-out data mount", inAgentHost(mount("data"), `      # ${mount("data").trim()}\n`), "agent-host does not mount rf_data"],
    ["a retargeted homes mount", inAgentHost(mount("homes"), "      - rf_homes:/srv/elsewhere\n"), "agent-host does not mount rf_homes"],
    ["no data mount on the app", compose.replace(mount("data"), ""), "app does not mount rf_data"],
    ["a database outside the data volume", compose.replace("RF_DB_PATH: /srv/recursive-factory/data/", "RF_DB_PATH: /srv/elsewhere/"), "app database is not on rf_data"]
  ])("names the difference for %s", (_name, composeFile, difference) => {
    expect(differences(dockerfile, composeFile)).toContain(difference);
  });
});
