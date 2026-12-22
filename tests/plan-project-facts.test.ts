import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { inspectCheckout } from "@/lib/autonomy/finished-work";
import type { CheckoutRunner } from "@/lib/autonomy/finished-work";
import { assessPlanRisk, detectHardStops, presetRules } from "@/lib/autonomy/policy";
import { generateSessionPlan } from "@/lib/claude/session-plan";
import type { SessionPlanInput } from "@/lib/claude/session-plan";
import { predictAreasFromText } from "@/lib/dispatch/areas";
import { getSystemSettings } from "@/lib/mock-db";
import { hasPackageScript, readPackageScripts } from "@/lib/package-scripts";
import { makeTempDir } from "./temp";

const PROJECT = "p-recursive-core";

function repo(packageJson?: string | Record<string, unknown>): string {
  const dir = makeTempDir("rf-plan-facts-");
  if (packageJson !== undefined) {
    writeFileSync(join(dir, "package.json"), typeof packageJson === "string" ? packageJson : JSON.stringify(packageJson));
  }
  return dir;
}

/** Replaces the project's shared checkout with one holding only this package.json. */
function sharedCheckout(packageJson: Record<string, unknown>): string {
  const dir = join(getSystemSettings().sourceCodeRoot, PROJECT, "repo");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify(packageJson));
  return dir;
}

const allScripts = { scripts: { test: "vitest", typecheck: "tsc", lint: "eslint ." } };

async function promptFor(checkout: SessionPlanInput["checkout"]): Promise<string> {
  let prompt = "";
  await generateSessionPlan({ projectId: PROJECT, projectName: "Recursive Core", prompt: "Add a button", refinement: "", checkout }, async (input) => {
    prompt = input.prompt;
    return { ok: false, reason: "not needed", code: "failed" } as never;
  });
  return prompt;
}

const promptAt = (cwd: string) => promptFor({ cwd, baseBranch: "main" });

describe("verification commands in the plan prompt", () => {
  it("lists the test, typecheck and lint commands the project has, and never script bodies", async () => {
    const prompt = await promptAt(
      repo({ scripts: { test: "BODY-test", typecheck: "BODY-typecheck", lint: "BODY-lint", deploy: "BODY-deploy", "docker:up": "docker compose up", "test:unit": "BODY-unit" } })
    );
    expect(prompt).toContain("plan only these: `npm test`, `npm run typecheck`, `npm run lint`.");
    expect(prompt).not.toContain("Missing:");
    expect(prompt).not.toMatch(/BODY-|docker|test:unit/);
  });

  it("names a missing lint script and does not list its command", async () => {
    const prompt = await promptAt(repo({ scripts: { test: "x", typecheck: "y" } }));
    expect(prompt).toContain("plan only these: `npm test`, `npm run typecheck`.");
    expect(prompt).toContain("there is no `lint` script");
    expect(prompt).toContain("do not run or invent `npm run lint`");
  });

  it("says when a valid package.json has none of the three", async () => {
    const prompt = await promptAt(repo({ name: "no-scripts" }));
    expect(prompt).toContain("It has no test, typecheck or lint script.");
    expect(prompt).not.toContain("plan only these");
  });

  it("says no npm commands were found without a usable package.json", async () => {
    for (const dir of [repo(), repo("{ not json"), repo("null"), repo(`{"scripts":{"test":"x"},"pad":"${"x".repeat(1024 * 1024)}"}`)]) {
      const prompt = await promptAt(dir);
      expect(prompt).toContain("No npm commands were found");
      expect(prompt).not.toContain("plan only these");
    }
  });

  it("does not follow a symbolic link to another package.json", async () => {
    const dir = repo();
    symlinkSync(join(repo(allScripts), "package.json"), join(dir, "package.json"));
    const prompt = await promptAt(dir);
    expect(prompt).toContain("No npm commands were found");
    expect(prompt).not.toContain("plan only these");
  });

  it("reads the plan copy of a named base branch, not the shared checkout", async () => {
    sharedCheckout({ scripts: { test: "x" } });
    const prompt = await promptFor({ cwd: repo(allScripts), baseBranch: "rf/feature" });
    expect(prompt).toContain("branch rf/feature");
    expect(prompt).toContain("`npm run lint`.");
    expect(prompt).not.toContain("Missing:");
  });

  it("reads the shared checkout when there is no plan copy", async () => {
    sharedCheckout({ scripts: { test: "x" } });
    const prompt = await promptFor(undefined);
    expect(prompt).toContain("plan only these: `npm test`.");
  });
});

describe("base state in the plan prompt", () => {
  it("asks to confirm file names and to leave version and section numbers to the base branch", async () => {
    const prompt = await promptAt(repo(allScripts));
    expect(prompt).toContain("only after confirming it is in the code you are reading");
    expect(prompt).toContain('write "verify on the base branch" in the plan instead of a version or section number');
    expect(prompt).toContain("do not mention schema versions");
  });

  it("does not make an ordinary plan risky when it notes a missing lint script", () => {
    const text = "Steps:\n1. Add the button.\n\nAssumptions / open questions:\n- There is no lint script, so no lint command is run.\n- Verify on the base branch before editing.";
    expect(assessPlanRisk({ newRepositories: 0, filesToModify: 2, text }, presetRules("balanced").risk)).toEqual({ risky: false, reasons: [] });
    expect(detectHardStops(text)).toEqual([]);
  });
});

const note = (command: string, script: string) => `The plan names \`${command}\`, but the plan copy's root package manifest has no \`${script}\` script.`;

async function planFor(checkout: SessionPlanInput["checkout"], steps: string[], options: { assumptions?: string[]; whilePlanning?: () => void } = {}) {
  const result = await generateSessionPlan({ projectId: PROJECT, projectName: "Recursive Core", prompt: "Add a button", refinement: "", checkout }, async () => {
    options.whilePlanning?.();
    const reply = { summary: "Adds a button", steps, newRepositories: [], filesToModify: 1, testSuites: 1, assumptions: options.assumptions ?? [] };
    return { ok: true, text: JSON.stringify(reply) } as never;
  });
  if (!result.ok) throw new Error(result.reason);
  return result;
}

const at = (cwd: string) => ({ cwd, baseBranch: "main" });

describe("npm scripts named by a returned plan", () => {
  it("notes each script the plan copy lacks once, without changing the steps", async () => {
    const steps = ["Run `npm run e2e`.", "Then run npm run e2e, npm run db:check: and `npm run build-all`.", "Run npm run --silent e2e and npm run lint and npm test."];
    const { plan, planText } = await planFor(at(repo(allScripts)), steps);
    expect(plan.steps).toEqual(steps);
    expect(plan.assumptions).toEqual([note("npm run e2e", "e2e"), note("npm run db:check", "db:check"), note("npm run build-all", "build-all")]);
    expect(planText).toContain(`Assumptions / open questions:\n- ${note("npm run e2e", "e2e")}`);
  });

  it("notes npm test when there is no test script", async () => {
    const { plan } = await planFor(at(repo({ scripts: { lint: "x" } })), ["Run `npm test`.", "Run npm run test.", "Run pnpm test and npm run lint."]);
    expect(plan.assumptions).toEqual([note("npm test", "test")]);
  });

  it("says nothing when every named script exists", async () => {
    const { plan } = await planFor(at(repo(allScripts)), ["Run `npm run lint`, `npm run typecheck` and `npm test`."]);
    expect(plan.assumptions).toEqual([]);
  });

  it("leaves out commands the step says not to run", async () => {
    const { plan } = await planFor(at(repo({ scripts: {} })), [
      "Do not run npm run lint, npm run typecheck or npm test.",
      "Don't run `npm run e2e`; never use npm run build.",
      "Check by hand without npm run a11y.",
      "There is no `npm run docs` here."
    ]);
    expect(plan.assumptions).toEqual([]);
  });

  it("notes a command that follows a negated clause", async () => {
    const { plan } = await planFor(at(repo({ scripts: {} })), [
      "Do not run npm run lint; run npm run one.",
      "Never edit the config. Run npm run two.",
      "Without changing the config, run npm run three.",
      "Don't skip the build but run npm run four."
    ]);
    expect(plan.assumptions).toEqual(["one", "two", "three", "four"].map((name) => note(`npm run ${name}`, name)));
  });

  it("adds its notes after a full list of assumptions", async () => {
    const assumptions = Array.from({ length: 12 }, (_, index) => `Assumption ${index}`);
    const { plan, planText } = await planFor(at(repo(allScripts)), ["Run npm run e2e."], { assumptions });
    expect(plan.assumptions).toEqual([...assumptions.slice(0, 10), note("npm run e2e", "e2e")]);
    expect(planText).toContain(note("npm run e2e", "e2e"));
  });

  it("checks nothing without a plan copy", async () => {
    sharedCheckout({ scripts: {} });
    const { plan } = await planFor(undefined, ["Run npm run e2e."]);
    expect(plan.assumptions).toEqual([]);
  });

  it("adds no note when the package.json is missing, unreadable, oversized or a link", async () => {
    const linked = repo();
    writeFileSync(join(linked, "package.json"), JSON.stringify(allScripts));
    rmSync(join(linked, "package.json"));
    symlinkSync(join(repo(allScripts), "package.json"), join(linked, "package.json"));
    for (const dir of [repo(), repo("{ not json"), repo(`{"scripts":{},"pad":"${"x".repeat(1024 * 1024)}"}`), linked]) {
      const { plan } = await planFor(at(dir), ["Run npm run e2e."]);
      expect(plan.assumptions).toEqual([]);
    }
  });

  it("checks against what it read before the planner ran", async () => {
    const dir = repo(allScripts);
    const other = repo({ scripts: { e2e: "x" } });
    const { plan } = await planFor(at(dir), ["Run npm run e2e and npm run lint."], {
      whilePlanning: () => {
        rmSync(join(dir, "package.json"));
        symlinkSync(join(other, "package.json"), join(dir, "package.json"));
      }
    });
    expect(plan.assumptions).toEqual([note("npm run e2e", "e2e")]);
  });

  it("does not make a plan risky or a hard stop, nor give it a code area", async () => {
    const { planText } = await planFor(at(repo(allScripts)), ["Run npm run e2e."]);
    expect(planText).toContain(note("npm run e2e", "e2e"));
    expect(assessPlanRisk({ newRepositories: 0, filesToModify: 1, text: planText }, presetRules("balanced").risk)).toEqual({ risky: false, reasons: [] });
    expect(detectHardStops(planText)).toEqual([]);
    expect(predictAreasFromText(planText)).toEqual([]);
  });
});

describe("script detection for the finished-work and integration checks", () => {
  it("still follows links, as npm does", () => {
    const dir = repo();
    symlinkSync(join(repo(allScripts), "package.json"), join(dir, "package.json"));
    expect(hasPackageScript(dir, "test")).toBe(true);
    expect(readPackageScripts(dir).status).toBe("unreadable");
  });

  it("is false for a missing file, invalid JSON and a script that is not text", () => {
    expect(hasPackageScript(repo(), "test")).toBe(false);
    expect(hasPackageScript(repo("{ not json"), "test")).toBe(false);
    expect(hasPackageScript(repo({ scripts: { test: 1 } }), "test")).toBe(false);
    expect(readPackageScripts(repo()).status).toBe("missing");
  });

  it("is what the finished-work check uses by default", async () => {
    const dir = sharedCheckout({ scripts: {} });
    const calls: string[] = [];
    const runner: CheckoutRunner = async ({ args }) => {
      calls.push(args.join(" "));
      return { status: 0, stdout: args[0] === "rev-list" ? "1\n" : "", stderr: "", timedOut: false };
    };
    expect(await inspectCheckout(PROJECT, { runner })).toMatchObject({ typecheck: "unavailable", tests: "unavailable" });
    writeFileSync(join(dir, "package.json"), JSON.stringify(allScripts));
    expect(await inspectCheckout(PROJECT, { runner })).toMatchObject({ typecheck: "passed", tests: "passed" });
    expect(calls).toContain("run typecheck");
  });
});
