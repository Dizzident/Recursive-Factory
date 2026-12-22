import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { inspectCheckout } from "@/lib/autonomy/finished-work";
import type { CheckoutRunner } from "@/lib/autonomy/finished-work";
import { assessPlanRisk, detectHardStops, presetRules } from "@/lib/autonomy/policy";
import { generateSessionPlan } from "@/lib/claude/session-plan";
import type { SessionPlanInput } from "@/lib/claude/session-plan";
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
