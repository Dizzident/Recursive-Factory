/** The places and guards the must-ask check names are in the code: one that moved would no longer be watched. */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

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
