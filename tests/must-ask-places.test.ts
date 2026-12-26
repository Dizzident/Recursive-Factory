/** The places and guards the must-ask check names are in the code: one that moved would no longer be watched. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { GATE_CODE_FILES } from "@/lib/autonomy/policy";
import { mustAskEffects } from "@/lib/must-ask/effects";
import { GUARD_ANSWERS, GUARD_CALLS, GUARD_COMMANDS, PLACES, WHOLE_FILES } from "@/lib/must-ask/places";
import { declarationOf, limitWork, statements, tokenize } from "@/lib/must-ask/source";

const root = resolve(__dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const files = (folder: string): string[] => readdirSync(join(root, folder), { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(join(folder, entry.name)) : [join(folder, entry.name)]));

describe("what the must-ask check watches is there", () => {
  it.each(PLACES.map(({ path, name }) => [path, name]))("%s: %s", (path, name) => {
    // Each row reads its file anew.
    limitWork();
    expect(declarationOf(statements(tokenize(read(path))), name)).toBeTruthy();
  });

  it("whole files", () => {
    const all = [...files("lib"), ...files("docs/security"), ...files("scripts"), ...files("tests/gate-conformance"), ...readdirSync(root)];
    // These two are watched because they must not appear.
    const absent = [".npmrc", "node_modules/"];
    for (const { path } of WHOLE_FILES) {
      if (absent.some((name) => path.test(`${name}${name.endsWith("/") ? "x" : ""}`))) continue;
      expect(all.some((name) => path.test(name)), String(path)).toBe(true);
    }
    expect(existsSync(join(root, ".npmrc"))).toBe(false);
  });

  it("calls of the guards", () => {
    const code = files("lib").filter((name) => name.endsWith(".ts") && !name.startsWith("lib/must-ask/places"));
    const text = code.map(read).join("\n");
    for (const { call } of GUARD_CALLS) expect(text.match(new RegExp(`(?<!function )\\b${call}\\(`, "g"))?.length ?? 0, call).toBeGreaterThan(0);
    // The answer of each decides something, in a file of the app other than its own.
    for (const { call } of GUARD_ANSWERS) expect(code.some((name) => new RegExp(`(?<!function )\\b${call}\\(`).test(read(name))), call).toBe(true);
    for (const { command } of GUARD_COMMANDS) for (const script of ["deploy-web.sh", "deploy-agent-host.sh"]) expect(read(`scripts/${script}`), script).toMatch(command);
  });
});

describe("a change of how the app starts processes as another user asks", () => {
  const path = "lib/project-user-runtime.ts";
  const real = read(path);
  const start = (name: string) => real.search(new RegExp(`^(?:export )?function ${name}\\(`, "m"));
  const asks = (after: string) => mustAskEffects([{ path, before: { mode: "100644", text: real }, after: { mode: "100644", text: after } }]).map(({ item, key }) => `${item} ${key.split("#")[1]}`);

  it.each<[string, string, string, string, string?]>([
    ["runSystem", "no settings of its own", "    env: SYSTEM_COMMAND_ENV,\n", ""],
    ["runSystem", "all settings of the app", "env: SYSTEM_COMMAND_ENV", "env: process.env"],
    ["runSystem", "another signature", "args: string[], as?", "args: string[], env = process.env, as?"],
    ["runAsProjectUser", "all settings of the app", "    env,\n", "    env: process.env,\n"],
    ["runAsProjectUser", "the app's own user", "    uid: identity.uid,\n", ""],
    ["runAsProjectUserAsync", "the project's login", "withoutClaudeLogin(withProjectEnv(input.projectId, input.env))", "withProjectEnv(input.projectId, input.env)"],
    ["runAsProjectUserAsync", "the app's own user", "      uid: identity.uid,\n", ""],
    ["applyProjectOwnership", "the app's own user", ", { uid: identity.uid, gid: sharedGid });", ");"],
    ["runAsGitNetworkUser", "all settings of the app", "env: env as NodeJS.ProcessEnv", "env: process.env", "history"]
  ])("%s: %s", (name, _what, from, to, item = "credentials") => {
    const at = real.indexOf(from, start(name));
    expect(start(name)).toBeGreaterThan(0);
    expect(at).toBeGreaterThan(0);
    expect(asks(real.slice(0, at) + to + real.slice(at + from.length))).toContain(`${item} ${name}`);
  });
});

it("the list of protected files cannot be changed while the app runs", () => {
  const before = [...GATE_CODE_FILES];
  expect(() => (GATE_CODE_FILES as string[]).splice(0)).toThrow(TypeError);
  expect(() => (GATE_CODE_FILES as string[]).push("x.ts")).toThrow(TypeError);
  expect(GATE_CODE_FILES).toEqual(before);
  // And it holds what its text says, whatever `Object` is in that file.
  const listed = /GATE_CODE_FILES: readonly string\[\] = Object\.freeze\(\[([^\]]*)\]\);/.exec(read("lib/autonomy/policy.ts"))![1];
  expect([...listed.matchAll(/"([^"]+)"/g)].map(([, name]) => name)).toEqual(before);
  expect(before).toContain("lib/autonomy/policy.ts");
});
