/** The project's eslint config parses TSX with type syntax and reports hooks mistakes. Lints in memory only. */
import { ESLint } from "eslint";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const eslint = new ESLint({ cwd: fileURLToPath(new URL("../", import.meta.url)) });

const SAMPLE = `import { useState } from "react";

type Props = { label: string; onPick: (value: string) => void };

export function Sample({ label, onPick }: Props) {
  if (label) {
    const [value] = useState<string>(label as string);
    return <button onClick={() => onPick(value)}>{value}</button>;
  }
  return null;
}
`;

describe("lint config", () => {
  it("parses TSX with type syntax and reports a hooks-rule violation", async () => {
    const [result] = await eslint.lintText(SAMPLE, { filePath: "components/lint-sample.tsx" });

    expect(result.messages.map((message) => message.ruleId)).toEqual(["react-hooks/rules-of-hooks"]);
    // ESLint loads its whole config on the first call: under the full parallel suite that took over 10 s.
  }, 60_000);

  it("parses a plain TS file with an angle-bracket type assertion", async () => {
    const [result] = await eslint.lintText("export const value = <string>(\"a\" as unknown);\n", { filePath: "lib/lint-sample.ts" });

    expect(result.messages).toEqual([]);
  });
});
