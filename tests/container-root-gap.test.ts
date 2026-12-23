import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

// The threat model has a Known gap that describes how the containers run. A failure here means those facts
// changed: update that gap in docs/security/threat-model.md (and its change log) together with this test.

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
    if (!/^\s+- \.\/\.data\/logs:\/srv\/recursive-factory\/logs$/m.test(byName[name] ?? "")) found.push(`${name} has no logs bind mount`);
  }
  const settings = composeFile.replace(/^\s*#.*$/gm, "");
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

  it("is recorded under Known gaps", () => {
    const gaps = read("docs/security/threat-model.md").split("\n## Known gaps\n")[1]?.split("\n## ")[0] ?? "";
    const items = gaps.split(/^(?=\d+\.\s)/m);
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
    ["a removed logs mount", dockerfile, compose.replace("- ./.data/logs:", "- rf_logs:")]
  ])("notices %s", (_name, docker, composeFile) => {
    expect(differences(docker, composeFile)).not.toEqual([]);
  });
});
