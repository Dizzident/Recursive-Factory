/** Which files an import could mean by the same name (lib/must-ask/modules.ts), and that such a new file asks the owner. */
import { describe, expect, it } from "vitest";

import { mustAskEffects } from "@/lib/must-ask/effects";
import { sharedNames } from "@/lib/must-ask/modules";

const GATE = "lib/must-ask/gate.ts";
const besides = (path: string, ...tree: string[]) => sharedNames([...tree, path], [path]).get(path) ?? [];
const ask = (path: string, text = "export const a = 1;\n", before?: string) => mustAskEffects([{ path, isNew: true, ...(before === undefined ? {} : { before: { mode: "100644", text: before } }), after: { mode: "100644", text }, sameName: [GATE] }]).map(({ item, key }) => `${item} ${key}`);

describe("a new file with the name of one that is there", () => {
  it.each(["tsx", "js", "jsx", "mjs", "cjs", "mts", "cts"])("gate.%s beside gate.ts", (ending) => {
    expect(besides(`lib/must-ask/gate.${ending}`, GATE, "lib/must-ask/gates.ts", "lib/gate.ts")).toEqual([GATE]);
  });

  it.each<[string, string]>([
    ["lib/must-ask/gate/index.ts", GATE],
    ["lib/must-ask/gate/index.jsx", GATE],
    ["lib/must-ask/gate", GATE],
    ["lib/a.ts", "lib/a/index.tsx"],
    ["lib/a/index.js", "lib/a/index.ts"],
    ["lib/a/package.json", "lib/a/index.ts"],
    ["lib/must-ask/upgrade-losses.js", "lib/must-ask/upgrade-losses.json"],
    ["proxy.js", "proxy.ts"]
  ])("%s beside %s", (path, other) => {
    expect(besides(path, other)).toEqual([other]);
  });

  it.each<[string, string]>([
    ["lib/a.d.ts", "lib/a.ts"],
    ["lib/a.test.ts", "lib/a.ts"],
    ["lib/a.md", "lib/a.ts"],
    ["lib/a.json", "lib/a.ts"],
    ["lib/a/b.ts", "lib/a.ts"],
    ["index.ts", "package.json"],
    ["Dockerfile", "docker-compose.yml"]
  ])("not %s beside %s", (path, other) => {
    expect(besides(path, other)).toEqual([]);
  });

  it("asks, whatever the file is, unless it is a test or was there before", () => {
    expect(ask("lib/must-ask/gate.tsx")).toEqual(["rules same-name:lib/must-ask/gate.tsx"]);
    expect(ask("components/a.js")).toEqual(["rules same-name:components/a.js"]);
    expect(ask("tests/a.test.tsx")).toEqual([]);
    expect(ask("tests/helpers.tsx")).toEqual(["rules same-name:tests/helpers.tsx"]);
    expect(ask("components/a.js", "export const a = 2;\n", "export const a = 1;\n")).toEqual([]);
    expect(ask("lib/a/package.json", '{ "name": "a" }')).toEqual([]);
    expect(ask("lib/a/package.json", '{ "main": "./b.js" }')).toEqual(["rules same-name:lib/a/package.json"]);
  });
});
