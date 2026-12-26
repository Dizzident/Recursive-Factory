/**
 * What a change to a deploy asks the owner about (lib/must-ask/deploy-script.ts): lines that only look and report do not,
 * everything else does, and so does a change to any script a deploy runs on the server.
 */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { hostScripts, onlyReportsMore, scriptsCalled } from "@/lib/must-ask/deploy-script";
import { mustAskEffects } from "@/lib/must-ask/effects";
import type { ChangedFile } from "@/lib/must-ask/effects";
import { limitWork, worked } from "@/lib/must-ask/source";

const PATH = "scripts/deploy-web.sh";
const CHECK = 'COMPOSE="$COMPOSE" node scripts/exposure-guard.mjs "${UP[@]}"';
const START = '$COMPOSE "${UP[@]}"';
const STATUS = 'if ! $COMPOSE exec -T app "${AGENT_CTL[@]}" status; then';
const CTL = "AGENT_CTL=(node dist/agent-host-ctl.js)";
const lines = [
  "#!/usr/bin/env bash", "set -euo pipefail", 'COMPOSE="${COMPOSE:-docker compose}"', "UP=(up -d app)", CTL,
  "say() {", '  $COMPOSE exec -T app "${AGENT_CTL[@]}" "$@"', "}",
  CHECK, START, "for _ in 1 2; do", "  sleep 2", "done", STATUS, '  echo "It does not answer." >&2', "  exit 1", "fi", "say done"
];
const DEPLOY = `${lines.join("\n")}\n`;
/** The deploy with lines put in after one of its own. */
const put = (after: string, ...more: string[]) => DEPLOY.replace(`${after}\n`, () => `${after}\n${more.join("\n")}\n`);
const file = (path: string, before: string | undefined, after: string | undefined, more: Partial<ChangedFile> = {}): ChangedFile => ({ path, ...(before === undefined ? {} : { before: { mode: "100755", text: before } }), ...(after === undefined ? {} : { after: { mode: "100755", text: after } }), ...more });
const rules = (before: string | undefined, after: string | undefined, path = PATH, more: Partial<ChangedFile> = {}) => mustAskEffects([file(path, before, after, more)]).map(({ key }) => key.split(":")[0]);

const ISOLATION = ["ISOLATION_CHECK=(node scripts/check-git-token-isolation.mjs)", 'if ! $COMPOSE exec -T app "${ISOLATION_CHECK[@]}"; then', '  echo "FAILED: $COMPOSE exec -T app ${ISOLATION_CHECK[*]}" >&2', "  failed=1", "fi"];

describe("lines added to a deploy that only look and report", () => {
  it.each<[string, string]>([
    ["a check in the app's container that ends the deploy with an error", put(START, "if ! $COMPOSE exec -T app test -f dist/agent-host-ctl.js; then", '  echo "ERROR: it is not there." >&2', "  exit 1", "fi")],
    ["the state of the containers and their last lines", put(START, "$COMPOSE ps", "$COMPOSE logs --tail=50 app || failed=1", '$COMPOSE exec -T app node scripts/x.mjs "$RF_HOST_PORT" >/dev/null 2>&1 || echo "no"')],
    ["one more check at the end", put("say done", "failed=0", ...ISOLATION, "if (( failed )); then", "  exit 1", "fi")],
    ["a choice between two reports", put(START, "if $COMPOSE exec -T app test -e dist/a.js; then", "  $COMPOSE ps app", "elif $COMPOSE ps; then", "  failed=1", "else", "  $COMPOSE logs app", "fi")],
    ["the program in the container at another path", DEPLOY.replace(CTL, "AGENT_CTL=(node scripts/agent-host-ctl.mjs)")],
    // s-1335: the error is still the end of it, one check later.
    ["an error that is kept until the next check has run", DEPLOY.replace(STATUS, `failed=0\n${STATUS}`).replace("  exit 1\n", () => `  failed=1\nfi\n${ISOLATION.join("\n")}\nif (( failed )); then\n  exit 1\n`)]
  ])("%s", (_name, after) => {
    expect(rules(DEPLOY, after)).toEqual([]);
  });

  it("in the deploy of this app", () => {
    const real = readFileSync(PATH, "utf8");
    expect(rules(real, real.replace('echo "==> Checking that the agent host cannot', () => 'if ! $COMPOSE exec -T app node scripts/x.mjs; then\n  failed=1\nfi\n$&'.replace("$&", 'echo "==> Checking that the agent host cannot')))).toEqual([]);
    expect(rules(real, real.replace("ISOLATION_CHECK=(node scripts/check-git-token-isolation.mjs)", "ISOLATION_CHECK=(true)"))).toEqual(["deploy-script"]);
  });
});

describe("every other line of a deploy", () => {
  const INSIDE = "if $COMPOSE ps; then";
  it.each<[string, string]>([
    ["a stop before the check", DEPLOY.replace(CHECK, () => `if ! $COMPOSE exec -T app true; then\n  exit 1\nfi\n${CHECK}`)],
    ["a look before the check", DEPLOY.replace(CHECK, () => `$COMPOSE ps\n${CHECK}`)],
    ["a condition around the check", DEPLOY.replace(CHECK, () => `${INSIDE}\n${CHECK}\nfi`)],
    ["a condition around a line that was there", DEPLOY.replace("say done", `${INSIDE}\nsay done\nfi`)],
    ["a condition that ends one that was there and starts another", put(STATUS, "fi", INSIDE)],
    ["the other branch of a condition that was there", put(STATUS, "else")],
    ["one more branch of a condition that was there", put(STATUS, "elif $COMPOSE ps; then")],
    ["a condition that is never closed", put(START, INSIDE)],
    ["a stop for no reason", put(START, "exit 1")],
    ["a stop for no reason by the helper", put(START, 'fail "no"')],
    ["a stop that looks like success", put(START, INSIDE, "  exit 0", "fi")],
    ["a stop with the last command's result", put(START, INSIDE, "  exit", "fi")],
    ["another condition", put(START, 'if [[ -n "$(id)" ]]; then', "  failed=1", "fi")],
    ["a command inside a word", put(START, '$COMPOSE ps "$(touch x)"')],
    ["the same in the older form", put(START, "$COMPOSE ps `touch x`")],
    ["a setting made inside a word", put(START, '$COMPOSE ps "${COMPOSE:=x}"')],
    ["a second command on the line", put(START, "$COMPOSE ps; touch x")],
    ["a command at the same time", put(START, "$COMPOSE ps & touch x")],
    ["output to a file", put(START, "$COMPOSE logs > x")],
    ["output to another program", put(START, "$COMPOSE logs | sh")],
    ["another command if it fails", put(START, "$COMPOSE ps || touch x")],
    ["a new meaning for COMPOSE", put(START, 'COMPOSE="docker -H tcp://x compose"')],
    ["a new meaning for COMPOSE as a list", put(START, "COMPOSE=(docker)")],
    ["another program for one line", put(START, "COMPOSE=sh $COMPOSE ps")],
    ["another start", put(START, "$COMPOSE up -d")],
    ["another start from a list", put(START, "MORE_ARGS=(up -d)", '$COMPOSE "${MORE_ARGS[@]}"')],
    ["a list for the container that is also used for a start", put(START, "MORE_ARGS=(node x.js)", '$COMPOSE exec -T app "${MORE_ARGS[@]}"', '"${MORE_ARGS[@]}"')],
    ["a list nothing uses", put(START, "MORE_ARGS=(node x.js)")],
    ["a list that compose reads itself", put(START, "COMPOSE_FILE=(node x.yml)", '$COMPOSE exec -T app "${COMPOSE_FILE[@]}"')],
    ["a list with a program that changes things", put(START, "MORE_ARGS=(rm x)", '$COMPOSE exec -T app "${MORE_ARGS[@]}"')],
    ["a list with code of its own", put(START, "MORE_ARGS=(node -e 'x()')", '$COMPOSE exec -T app "${MORE_ARGS[@]}"')],
    ["a list nobody made, in the container", put(START, '$COMPOSE exec -T app "${MORE_ARGS[@]}"')],
    ["code in the line itself", put(START, "$COMPOSE exec -T app node -e 'x()'")],
    ["code in the line itself, after a list that was there", put(START, `$COMPOSE exec -T app "\${AGENT_CTL[@]}" --eval='x()'`)],
    ["a program that changes things", put(START, "$COMPOSE exec -T app rm x")],
    ["another shell in the container", put(START, "$COMPOSE exec -T app sh x.sh")],
    ["another container", put(START, "$COMPOSE exec -T agent-host node x.js")],
    ["another account in the container", put(START, "$COMPOSE exec -T -u root app node x.js")],
    ["a line in a function that others ask", put("say() {", "  $COMPOSE ps")],
    ["a check that is gone", DEPLOY.replace(`${CHECK}\n`, "")],
    ["a line that is gone", DEPLOY.replace("say done\n", "")],
    ["lines in another order", DEPLOY.replace(`${CHECK}\n${START}\n`, () => `${START}\n${CHECK}\n`)],
    ["another program under the name of one that was there", DEPLOY.replace(CTL, "AGENT_CTL=(true)")],
    ["another program with the same file", DEPLOY.replace(CTL, "AGENT_CTL=(ls dist/agent-host-ctl.js)")],
    ["the same program that is only read, not run", DEPLOY.replace(CTL, "AGENT_CTL=(node --check dist/agent-host-ctl.js)")],
    ["another program in place of one", DEPLOY.replace(CTL, "AGENT_CTL=(node dist/other.js)")],
    ["an earlier error that stops only after the next start", DEPLOY.replace(`${STATUS}\n  echo "It does not answer." >&2\n  exit 1\nfi\nsay done\n`, () => `${STATUS}\n  failed=1\nfi\nsay done\nif (( failed )); then\n  exit 1\nfi\n`)],
    ["something else before an earlier error", DEPLOY.replace("  exit 1\n", () => "  touch x\n  failed=1\nfi\nif (( failed )); then\n  exit 1\n")],
    ["an earlier error that ends the deploy only for another reason", DEPLOY.replace("  exit 1\n", () => `  failed=1\nfi\n${INSIDE}\n  exit 1\n`)],
    ["an earlier error that is forgotten", DEPLOY.replace("  exit 1\n", () => "  failed=1\nfi\nfailed=0\nif (( failed )); then\n  exit 1\n")]
  ])("%s asks", (_name, after) => {
    expect(after).not.toBe(DEPLOY);
    expect(rules(DEPLOY, after)).toContain("deploy-script");
  });

  const with_ = (text: string, more = "$COMPOSE ps") => [`set -e\n${text.replace("MORE\n", "")}`, `set -e\n${text.replace("MORE", () => more)}`] as const;
  it.each<[string, readonly [string, string]]>([
    ["goes on after errors", [DEPLOY.replace("set -euo pipefail", "set -u"), put(START, "$COMPOSE ps").replace("set -euo pipefail", "set -u")]],
    ["forgets what an earlier check found", with_("failed=1\nMORE\n(( failed )) && exit 1\n", "failed=0")],
    ["changes what the next line looks at", with_("a\nMORE\nb=$?\n")],
    ["has a text of its own over some lines", with_("cat <<X\nMORE\nX\n")],
    ["has the line inside an open text", with_('a="\nMORE\n"\n')],
    ["has the line inside a list", with_("A=(\nMORE\n)\n")],
    ["has the line after one that goes on", with_("a \\\nMORE\nb\n")],
    ["has the line after one that waits for a result", with_("a ||\nMORE\nb\n")],
    ["has the line between a condition and its branch", with_("if a\nMORE\nthen\nb\nfi\n")],
    ["has the line between two parts of a condition", with_("if a\nMORE\nb\nthen\nc\nfi\n")],
    ["has the line in a function", with_("f() {\nMORE\nb\n}\n")],
    ["has the line between a loop and what it does", with_("for a in b\nMORE\ndo\nc\ndone\n")],
    ["runs what it only listed before", ["ls node", "node"].map((words) => `set -e\nEXTRA_CTL=(${words} x.js)\n$COMPOSE exec -T app "\${EXTRA_CTL[@]}"\n`) as [string, string]],
    ["uses the name of the new list already", with_('MORE\n$COMPOSE exec -T app "${EXTRA_CTL[@]}"\n', "EXTRA_CTL=(node x.js)")]
  ])("a harmless line where the deploy %s asks", (_name, [before, after]) => {
    expect(onlyReportsMore(before, after)).toBe(false);
  });

  it("the same lines in a deploy where they are harmless", () => {
    expect(onlyReportsMore(...with_("a\nMORE\nb\n"))).toBe(true);
    expect(onlyReportsMore(...with_("if a\nthen\nMORE\nfi\n"))).toBe(true);
  });
});

describe("what a deploy runs on the server", () => {
  const tree: Record<string, string> = {
    [PATH]: `${DEPLOY}NETWORK_CHECK=(bash scripts/check.sh)\nCOMPOSE="$COMPOSE" "\${NETWORK_CHECK[@]}"\n$COMPOSE exec -T app node scripts/inside.mjs\n# scripts/said.sh\necho "run scripts/said.sh"\n`,
    "scripts/check.sh": '#!/bin/sh\n. "$(dirname "$0")/shared.sh"\nnode "$HERE/look.mjs"\n./tools/run\n',
    "scripts/shared.sh": "a() { :; }\n",
    "scripts/look.mjs": '// scripts/said.sh\nimport { a } from "./more.mjs";\nspawnSync("sh", ["scripts/last.sh"]);\n',
    "scripts/more.mjs": "export const a = 1;\n",
    "scripts/last.sh": "bash scripts/check.sh\n",
    "scripts/inside.mjs": "x();\n",
    "scripts/said.sh": "x\n",
    "scripts/other.sh": "x\n",
    "tools/run": "x\n",
    "scripts/exposure-guard.mjs": "x();\n",
    "dist/agent-host-ctl.js": "x();\n"
  };

  it("is each script it names, and what those call in turn; not what it starts in the container or only says", async () => {
    const found = await hostScripts(new Set(Object.keys(tree)), async (path) => tree[path]);
    expect([...found!].sort()).toEqual(["scripts/check.sh", PATH, "scripts/exposure-guard.mjs", "scripts/last.sh", "scripts/look.mjs", "scripts/more.mjs", "scripts/shared.sh", "tools/run"]);
  });

  it("is found however much work was counted before", async () => {
    limitWork();
    expect(() => { for (;;) worked(1_000_000); }).toThrow();
    expect((await hostScripts(new Set(Object.keys(tree)), async (path) => tree[path]))?.size).toBe(8);
  });

  it("is not known when one of them cannot be read", async () => {
    expect(await hostScripts(new Set(Object.keys(tree)), async (path) => (path === "scripts/look.mjs" ? undefined : tree[path]))).toBeUndefined();
  });

  it("in this app is the check of the network and the check of who can reach it", () => {
    const names = new Set(["scripts/check-agent-host-network.sh", "scripts/check-git-token-isolation.mjs", "scripts/exposure-guard.mjs", "scripts/deploy-agent-host.sh", "scripts/deploy-web.sh", "docker-compose.yml"]);
    for (const path of ["scripts/deploy-web.sh", "scripts/deploy-agent-host.sh"]) expect(scriptsCalled(path, readFileSync(path, "utf8"), names).sort()).toEqual(expect.arrayContaining(["scripts/check-agent-host-network.sh", "scripts/exposure-guard.mjs"]));
    expect(scriptsCalled(PATH, readFileSync(PATH, "utf8"), names)).not.toContain("scripts/check-git-token-isolation.mjs");
  });

  it.each<[string, string]>([
    ["a way in from outside", "socat TCP-LISTEN:3001,fork,reuseaddr TCP:127.0.0.1:3100 &"],
    ["an open port", "iptables -I INPUT -p tcp --dport 3100 -j ACCEPT"],
    ["another network", "docker network connect bridge recursive-factory-app-1"],
    ["a tunnel", "ssh -fNR 0.0.0.0:8080:127.0.0.1:3100 user@example.invalid"],
    ["a line that would be harmless in a deploy", "$COMPOSE ps"]
  ])("asks about %s in such a script", (_name, line) => {
    const path = "scripts/check-agent-host-network.sh";
    const real = readFileSync(path, "utf8");
    expect(rules(real, `${real}\n${line}\n`, path, { onServer: true })).toEqual(["deploy-script"]);
    expect(rules(real, `${real}\n# One more note.\necho "Done."\n`, path, { onServer: true })).toEqual([]);
  });

  it("a line inside a text of such a script counts, whatever it looks like", () => {
    const text = (inside: string) => `set -e\nA='\nx("it");\n${inside}'\nB="the app's"\nrun <<< "$A"\n`;
    expect(rules(text(""), text("# x\n"), "scripts/a.sh", { onServer: true })).toEqual(["deploy-script"]);
    expect(rules(text(""), text("").replace("B=", "# The app's.\nB="), "scripts/a.sh", { onServer: true })).toEqual([]);
  });

  it("asks about a line in such a script that a deploy itself may gain", () => {
    const more = ["set -e\na\n", "set -e\na\n$COMPOSE ps\n"] as const;
    expect(rules(...more, "scripts/a.sh", { onServer: true })).toEqual(["deploy-script"]);
    expect(rules(...more)).toEqual([]);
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
