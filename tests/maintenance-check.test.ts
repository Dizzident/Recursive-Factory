import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildAgentHostBundle } from "./agent-host-build";
import { makeTempDir } from "./temp";

let bundle: ReturnType<typeof buildAgentHostBundle>;
beforeAll(() => {
  bundle = buildAgentHostBundle();
});
afterAll(() => bundle?.remove());

/**
 * Runs the built check with fake `npm` and `claude` as the only programs on PATH, so no install or Claude call is real.
 * The fakes record their arguments next to themselves.
 */
function run(options: { prefix?: string; installExit?: number; args?: string[] } = {}) {
  const bin = makeTempDir("rf-fake-maintenance-");
  const record = 'require("node:fs").appendFileSync(require("node:path").join(__dirname, "calls"), require("node:path").basename(__filename) + " " + process.argv.slice(2).join(" ") + "\\n");';
  const fake = (name: string, body: string) => writeFileSync(join(bin, name), `#!${process.execPath}\n${record}\n${body}\n`, { mode: 0o700 });
  fake(
    "npm",
    `if (process.argv[2] === "prefix") console.log(${JSON.stringify(options.prefix ?? "/usr/local")});
else {
  console.log("proxy " + process.env.HTTPS_PROXY);
  process.exitCode = ${options.installExit ?? 0};
}`
  );
  fake("claude", 'console.log("1.2.3");');
  const env = { PATH: bin, HOME: bin, HTTPS_PROXY: "http://someone:hunter2hunter2@proxy.invalid:3128", SESSION_SECRET: "planted-secret-value" };
  const result = spawnSync(process.execPath, [bundle.maintenanceCheck, ...(options.args ?? [])], { encoding: "utf8", env: env as unknown as NodeJS.ProcessEnv });
  const calls = existsSync(join(bin, "calls")) ? readFileSync(join(bin, "calls"), "utf8").trim().split("\n") : [];
  const output = `${result.stdout}${result.stderr}`;
  expect(output).not.toContain("planted-secret-value");
  expect(output).not.toContain("hunter2");
  return { status: result.status, output, calls };
}

describe("the maintenance check", () => {
  it("is bundled without any database code", () => {
    const code = readFileSync(bundle.maintenanceCheck, "utf8");
    expect(code).toContain("lib/maintenance-command.ts");
    for (const forbidden of ["better-sqlite3", "lib/mock-db", "lib/db/", "lib/scheduler.ts"]) {
      expect(code, forbidden).not.toContain(forbidden);
    }
  });

  it("runs the update once with the allow-listed environment and confirms the prefix", () => {
    const { status, output, calls } = run();
    expect(status, output).toBe(0);
    expect(calls).toEqual(["npm prefix -g", "claude --version", "npm install -g @anthropic-ai/claude-code@latest", "claude --version", "npm prefix -g"]);
    expect(output).toContain("Variables a maintenance command receives: PATH, HOME, HTTPS_PROXY\n");
    expect(output).not.toContain("SESSION_SECRET");
    expect(output).toContain("proxy http://[REDACTED]@proxy.invalid:3128");
    expect(output).toContain("ok: Claude auto-update job");
  });

  it("fails on another prefix, unless that one is expected", () => {
    const wrong = run({ prefix: "/root/.npm-global" });
    expect(wrong.status).toBe(1);
    expect(wrong.output).toContain("FAILED: npm global prefix before the update: expected /usr/local, got /root/.npm-global");
    expect(run({ prefix: "/opt/npm", args: ["/opt/npm"] }).status).toBe(0);
  });

  it("fails when the install fails", () => {
    const { status, output } = run({ installExit: 1 });
    expect(status).toBe(1);
    expect(output).toContain("FAILED: Claude auto-update job");
  });
});
