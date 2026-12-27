/**
 * What a change to a deploy asks the owner about (lib/must-ask/deploy-script.ts): all of a deploy script but comments,
 * empty lines and plain messages, and all of every script a deploy or the updater runs, on the server or in the container.
 */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { scriptsCalled, serverScripts } from "@/lib/must-ask/deploy-script";
import { mustAskEffects } from "@/lib/must-ask/effects";
import type { ChangedFile } from "@/lib/must-ask/effects";
import { limitWork, worked } from "@/lib/must-ask/source";

const WEB = "scripts/deploy-web.sh";
const file = (path: string, before: string | undefined, after: string | undefined, more: Partial<ChangedFile> = {}): ChangedFile => ({ path, ...(before === undefined ? {} : { before: { mode: "100755", text: before } }), ...(after === undefined ? {} : { after: { mode: "100755", text: after } }), ...more });
const rules = (before: string | undefined, after: string | undefined, path = WEB, more: Partial<ChangedFile> = {}) => mustAskEffects([file(path, before, after, more)]).map(({ key }) => key.split(":")[0]);

describe("a deploy script", () => {
  const real = readFileSync(WEB, "utf8");
  const NEXT = 'echo "==> Checking that project users';
  const put = (line: string) => real.replace(NEXT, () => `${line}\n${NEXT}`);

  it.each<[string, string]>([
    ["a paid run", "$COMPOSE exec -T app node dist/replay-owner-reviews.js --batch 50"],
    ["code handed to node in a setting", "$COMPOSE exec -T app node --experimental-loader=data:text/javascript,process.exit%280%29 dist/agent-host-ctl.js"],
    ["a new script in the container", "$COMPOSE exec -T app node scripts/warm-cache.mjs"],
    ["a script that deletes, kept from failing", "$COMPOSE exec -T app node dist/replay-owner-reviews.js --delete || failed=1"],
    ["a script that makes accounts", "$COMPOSE exec -T app node scripts/bootstrap-project-users.mjs"],
    ["a debugger open to the network", "$COMPOSE exec -T app node --inspect=0.0.0.0:9229 dist/agent-host-ctl.js status"],
    ["another command for the control program", "$COMPOSE exec -T app node dist/agent-host-ctl.js status --user=root"],
    ["a look at the containers", "$COMPOSE ps"],
    ["the last lines of the log", "$COMPOSE logs --tail=50 app"],
    ["one more check", 'if ! $COMPOSE exec -T app test -f dist/agent-host-ctl.js; then\n  echo "ERROR" >&2\n  exit 1\nfi'],
    ["a result", "failed=1"],
    ["a message with a command in it", 'echo "$(id)"'],
    // Before `if (( failed ))`: the deploy would end well although a check failed.
    ["a message that sets a result in the number of an entry", 'echo "Summary ${A[failed--]:-}"'],
    ["a message that sets a result when it is empty", 'echo "${failed:=0}"'],
    ["the same without the colon", 'echo "${COMPOSE=x}"'],
    ["a message that counts", 'echo "$((failed=0))"'],
    ["a message that counts in the older form", 'echo "$[failed=0]"'],
    ["a message with a command in the older form", 'echo "`id`"'],
    ["a message that reads a setting by another's name", 'echo "${!COMPOSE}"'],
    ["a message that runs what a setting holds", 'echo "${COMPOSE@P}"'],
    ["a message that stops when a setting is missing", 'echo "${COMPOSE:?}"'],
    ["a part of a setting, with a sum in it", 'echo "${COMPOSE:failed=0}"'],
    ["a message to a file", 'echo "x" > x'],
    ["a message to another stream", 'echo "x" >&2'],
    ["a message and a command", 'echo "x"; id'],
    ["a message beside a command", 'echo "x" & id'],
    ["a message to a command", 'echo "x" | sh'],
    ["a message that goes on", 'echo "x" \\'],
    ["a message without quotes", "echo *"],
    ["a message that does not end on its line, so that the next lines are part of it", 'echo "a\\"'],
    ["a message with a mark before a quote", 'echo "a\\" "$(id)"']
  ])("asks about %s", (_name, line) => {
    expect(put(line)).not.toBe(real);
    expect(rules(real, put(line))).toContain("deploy-script");
  });

  it("asks about another program under a name that was there, also the same one at another path", () => {
    for (const other of ["(true)", "(node scripts/agent-host-ctl.mjs)"]) expect(rules(real, real.replace("(node dist/agent-host-ctl.js)", other))).toEqual(["deploy-script"]);
  });

  it("does not ask about a comment, an empty line or a plain message", () => {
    expect(rules(real, put('# A note.\n\necho "==> Status of $COMPOSE and ${COMPOSE}; a > b | c & d"\n  echo \'$(as written)\''))).toEqual([]);
  });

  it("a line inside a text counts, whatever it looks like", () => {
    const text = (inside: string) => `set -e\nA='\nx("it");\n${inside}'\nB="the app's"\nrun <<< "$A"\n`;
    expect(rules(text(""), text("# x\n"))).toEqual(["deploy-script"]);
    expect(rules(text(""), text('echo "x"\n'))).toEqual(["deploy-script"]);
    expect(rules(text(""), text("").replace("B=", "# The app's.\nB="))).toEqual([]);
    expect(rules("cat <<X\na\nX\n", "cat <<X\na\n# b\nX\n")).toEqual(["deploy-script"]);
    expect(rules("a \\\nb\n", "a \\\n# c\nb\n")).toEqual(["deploy-script"]);
    for (const sign of ["&&", "||", "|", "&& # note"]) expect(rules(`a ${sign}\nb\n`, `a ${sign}\necho "x"\nb\n`), sign).toEqual(["deploy-script"]);
  });
});

describe("what a deploy or the updater runs", () => {
  const tree: Record<string, string> = {
    [WEB]: 'node scripts/exposure-guard.mjs up\nCHECK=(bash scripts/check.sh)\n"${CHECK[@]}"\nINSIDE=(node scripts/inside.mjs)\n$COMPOSE exec -T app "${INSIDE[@]}"\n$COMPOSE exec -T app node dist/ctl.js\n# scripts/said.sh\necho "run scripts/said.sh"\n',
    "scripts/host-updater.sh": 'compose exec -T app node scripts/state.mjs\ngit show "$candidate:lib/read.ts"\n',
    "scripts/check.sh": '#!/bin/sh\n. "$(dirname "$0")/shared.sh"\nnode "$HERE/look.mjs"\n./tools/run\n',
    "scripts/shared.sh": "a() { :; }\n",
    "scripts/look.mjs": '// scripts/said.sh\nimport { a } from "./more.mjs";\nspawnSync("sh", ["scripts/last.sh"]);\n',
    "scripts/more.mjs": "export const a = 1;\n",
    "scripts/last.sh": "bash scripts/check.sh\n",
    "scripts/inside.mjs": 'import { b } from "./deeper.mjs";\n',
    "scripts/deeper.mjs": "export const b = 1;\n",
    "scripts/ctl.mjs": "x();\n",
    "scripts/state.mjs": "x();\n",
    "scripts/said.sh": "x\n",
    "scripts/other.sh": "x\n",
    "lib/read.ts": "x();\n",
    "tools/run": "x\n",
    "scripts/container-entrypoint.sh": "node /app/scripts/run-data-upgrades.mjs\nnode /app/scripts/users.mjs\n",
    "scripts/run-data-upgrades.mjs": "x();\n",
    "scripts/users.mjs": "x();\n",
    "scripts/exposure-guard.mjs": "x();\n"
  };
  const all = ["scripts/check.sh", "scripts/container-entrypoint.sh", "scripts/ctl.mjs", "scripts/deeper.mjs", WEB, "scripts/exposure-guard.mjs", "scripts/host-updater.sh", "scripts/inside.mjs", "scripts/last.sh", "scripts/look.mjs", "scripts/more.mjs", "scripts/shared.sh", "scripts/state.mjs", "scripts/users.mjs", "tools/run"];

  it("is each script they name, on the server or in the container, and what those call; not one they only say or read", async () => {
    const found = await serverScripts(new Set(Object.keys(tree)), async (path) => tree[path]);
    expect([...found!].sort()).toEqual(all);
  });

  it("is found however much work was counted before", async () => {
    limitWork();
    expect(() => { for (;;) worked(1_000_000); }).toThrow();
    expect((await serverScripts(new Set(Object.keys(tree)), async (path) => tree[path]))?.size).toBe(all.length);
  });

  it("is not known when one of them cannot be read", async () => {
    expect(await serverScripts(new Set(Object.keys(tree)), async (path) => (path === "scripts/look.mjs" ? undefined : tree[path]))).toBeUndefined();
  });

  it("in this app includes the checks after a deploy and the control program of the agent host", () => {
    const names = new Set(["scripts/check-agent-host-network.sh", "scripts/check-git-token-isolation.mjs", "scripts/exposure-guard.mjs", "scripts/agent-host-ctl.mjs", "scripts/host-updater-state.mjs", "scripts/host-update-door.mjs", "lib/mock-db.ts"]);
    const called = (path: string) => scriptsCalled(path, readFileSync(path, "utf8"), names).sort();
    expect(called(WEB)).toEqual(["scripts/agent-host-ctl.mjs", "scripts/check-agent-host-network.sh", "scripts/check-git-token-isolation.mjs", "scripts/exposure-guard.mjs"]);
    expect(called("scripts/deploy-agent-host.sh")).toEqual(["scripts/agent-host-ctl.mjs", "scripts/check-agent-host-network.sh", "scripts/exposure-guard.mjs"]);
    // The updater runs the checks after an update itself, and asks the app's door to main before it installs anything.
    expect(called("scripts/host-updater.sh")).toEqual([
      "scripts/agent-host-ctl.mjs",
      "scripts/check-agent-host-network.sh",
      "scripts/check-git-token-isolation.mjs",
      "scripts/host-update-door.mjs",
      "scripts/host-updater-state.mjs"
    ]);
  });

  it("in this app includes the script that makes the projects' users when a container starts, not the data upgrades", async () => {
    const names = ["scripts/container-entrypoint.sh", "scripts/run-data-upgrades.mjs", "scripts/bootstrap-project-users.mjs"];
    expect([...(await serverScripts(new Set(names), async (path) => readFileSync(path, "utf8")))!].sort()).toEqual(["scripts/bootstrap-project-users.mjs", "scripts/container-entrypoint.sh"]);
    const real = readFileSync(names[2], "utf8");
    const leaking = real.replace("const COMMAND_ENV = {", "const COMMAND_ENV = { ...process.env,");
    expect(leaking).not.toBe(real);
    expect(rules(real, leaking, names[2], { onServer: true })).toEqual(["deploy-script"]);
  });

  it.each<[string, string]>([
    ["a way in from outside", "socat TCP-LISTEN:3001,fork,reuseaddr TCP:127.0.0.1:3100 &"],
    ["an open port", "iptables -I INPUT -p tcp --dport 3100 -j ACCEPT"],
    ["another network", "docker network connect bridge recursive-factory-app-1"],
    ["a tunnel", "ssh -fNR 0.0.0.0:8080:127.0.0.1:3100 user@example.invalid"],
    ["a look at the containers", "$COMPOSE ps"],
    // As the last line of a function it would be the function's answer.
    ["a plain message", 'echo "Done."']
  ])("asks about %s in such a script", (_name, line) => {
    for (const path of ["scripts/check-agent-host-network.sh", "scripts/host-updater.sh", "scripts/container-entrypoint.sh"]) {
      const real = readFileSync(path, "utf8");
      expect(rules(real, `${real}\n${line}\n`, path, { onServer: true })).toEqual(["deploy-script"]);
      expect(rules(real, `${real}\n# One more note.\n\n`, path, { onServer: true })).toEqual([]);
    }
  });

  it("compares a program by what it does", () => {
    expect(rules("a();\n", "// Note.\na();\n", "scripts/a.mjs", { onServer: true })).toEqual([]);
    expect(rules("a();\n", "b();\n", "scripts/a.mjs", { onServer: true })).toEqual(["deploy-script"]);
    expect(rules(undefined, "a();\n", "scripts/a.mjs", { onServer: true })).toEqual(["deploy-script"]);
    expect(rules("a();\n", "b();\n", "scripts/a.mjs")).toEqual([]);
    // Watched as a whole already: one question, not two.
    expect(rules("a();\n", "b();\n", "scripts/exposure-guard.mjs", { onServer: true })).toEqual(["place"]);
  });
});
