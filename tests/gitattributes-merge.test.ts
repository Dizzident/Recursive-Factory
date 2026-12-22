// The root .gitattributes merges IMPLEMENTATION_PLAN.md and the security change log with git's built-in union driver, so
// sessions that each append a section or a line do not conflict at integration. Any other merge driver needs a separate
// Security decision.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

import { diffHardStopPaths } from "@/lib/playbooks/owner-review";
import { makeTempDir } from "./temp";

const ROOT = process.cwd();
const ATTRIBUTES = join(ROOT, ".gitattributes");
const PLAN = "IMPLEMENTATION_PLAN.md";
const CHANGE_LOG = "docs/security/change-log.md";
/** The only files merged with git's union driver. */
const UNION_FILES = [PLAN, CHANGE_LOG];

// No inherited repository, config or attributes: only the .gitattributes under test can change the merge.
const env: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
  NODE_ENV: process.env.NODE_ENV,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ATTR_NOSYSTEM: "1"
};
const SETTINGS = ["-c", "core.attributesFile=/dev/null", "-c", "user.name=Test", "-c", "user.email=test@example.invalid"];

/** Two branches append a different section to the same file, then both are merged as lib/integration.ts merges them. */
function mergeAppendedSections(file: string) {
  const repo = makeTempDir("rf-gitattributes-");
  const git = (...args: string[]) => execFileSync("git", [...SETTINGS, ...args], { cwd: repo, env, encoding: "utf8", stdio: "pipe" });
  const base = "# Plan\n\n## 1. Base\n\n- [x] base task\n";
  const commit = (content: string, message: string) => {
    writeFileSync(join(repo, file), content);
    git("add", "-A");
    git("commit", "-m", message);
  };

  git("init", "--template=", "-b", "main");
  if (existsSync(ATTRIBUTES)) writeFileSync(join(repo, ".gitattributes"), readFileSync(ATTRIBUTES));
  commit(base, "base");
  for (const name of ["first", "second"]) {
    git("checkout", "-b", name, "main");
    commit(`${base}\n## 2. The ${name} section\n\n- [ ] ${name} task\n`, name);
  }
  git("checkout", "-b", "integration", "main");
  git("merge", "--no-ff", "--no-edit", "first");
  const second = spawnSync("git", [...SETTINGS, "merge", "--no-ff", "--no-edit", "second"], { cwd: repo, env, encoding: "utf8" });
  return { status: second.status, output: second.stdout, base, merged: readFileSync(join(repo, file), "utf8") };
}

describe("merging sections appended by parallel sessions", () => {
  it("keeps both sections of IMPLEMENTATION_PLAN.md without a conflict", () => {
    const { status, output, base, merged } = mergeAppendedSections(PLAN);
    expect(status, output).toBe(0);
    expect(merged.startsWith(base)).toBe(true);
    for (const name of ["first", "second"]) {
      expect(merged).toContain(`## 2. The ${name} section`);
      expect(merged).toContain(`- [ ] ${name} task`);
    }
    expect(merged).not.toMatch(/^(<{7}|={7}|>{7})/m);
  });

  it("keeps both lines two sessions add at the top of the security change log", () => {
    const repo = makeTempDir("rf-gitattributes-log-");
    const git = (...args: string[]) => execFileSync("git", [...SETTINGS, ...args], { cwd: repo, env, encoding: "utf8", stdio: "pipe" });
    const head = "# Security change log\n\nOwner: Security.\n\n";
    const write = (content: string, message: string) => {
      execFileSync("mkdir", ["-p", join(repo, "docs/security")]);
      writeFileSync(join(repo, CHANGE_LOG), content);
      git("add", "-A");
      git("commit", "-m", message);
    };
    git("init", "--template=", "-b", "main");
    writeFileSync(join(repo, ".gitattributes"), readFileSync(ATTRIBUTES));
    write(`${head}- 2026-12-21, s-1: older line.\n`, "base");
    for (const name of ["first", "second"]) {
      git("checkout", "-b", name, "main");
      write(`${head}- 2026-12-22, ${name}: new line.\n- 2026-12-21, s-1: older line.\n`, name);
    }
    git("checkout", "-b", "integration", "main");
    git("merge", "--no-ff", "--no-edit", "first");
    const second = spawnSync("git", [...SETTINGS, "merge", "--no-ff", "--no-edit", "second"], { cwd: repo, env, encoding: "utf8" });
    expect(second.status, second.stdout).toBe(0);
    const merged = readFileSync(join(repo, CHANGE_LOG), "utf8");
    expect(merged).toContain("- 2026-12-22, first: new line.");
    expect(merged).toContain("- 2026-12-22, second: new line.");
    expect(merged.match(/older line/g)).toHaveLength(1);
    expect(merged).not.toMatch(/^(<{7}|={7}|>{7})/m);
  });

  it("still conflicts for another file", () => {
    const { status, output, merged } = mergeAppendedSections("SPEC.md");
    expect(status, output).toBe(1);
    expect(output).toContain("CONFLICT");
    expect(merged).toMatch(/^<{7}/m);
  });
});

/** Whether the content sets the union merge of the plan file (and optionally the change log), and nothing else. */
function setsOnlyThePlanUnion(content: string): boolean {
  const lines = content.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
  const allowed = new Set(UNION_FILES.map((file) => `${file} merge=union`));
  const seen = lines.map((line) => line.split(/\s+/).join(" "));
  return seen.includes(`${PLAN} merge=union`) && seen.every((line) => allowed.has(line)) && new Set(seen).size === seen.length;
}

/** Every .gitattributes file under the directory, found on disk: CI checks out without history. */
function attributeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules" || entry.name === ".git") return [];
    if (entry.name === ".gitattributes") return [relative(ROOT, join(dir, entry.name))];
    return entry.isDirectory() ? attributeFiles(join(dir, entry.name)) : [];
  });
}

describe("what .gitattributes may set", () => {
  it("is one root file with only the plan's and the change log's union merge", () => {
    expect(attributeFiles(ROOT)).toEqual([".gitattributes"]);
    expect(setsOnlyThePlanUnion(readFileSync(ATTRIBUTES, "utf8"))).toBe(true);
    expect(readFileSync(ATTRIBUTES, "utf8")).toContain(`${CHANGE_LOG} merge=union`);
  });

  it("accepts comments and blank lines around that line", () => {
    expect(setsOnlyThePlanUnion(`# why\n\n${PLAN} merge=union\n`)).toBe(true);
  });

  it.each([
    ["ours", `${PLAN} merge=ours`],
    ["a custom driver", `${PLAN} merge=plan-driver`],
    ["a second driver line", `${PLAN} merge=union\nSPEC.md merge=ours`],
    ["a later override", `${PLAN} merge=union\n${PLAN} merge=ours`],
    ["another path", "SPEC.md merge=union"],
    ["another security document", `${PLAN} merge=union\ndocs/security/policy.md merge=union`],
    ["the change log with ours", `${PLAN} merge=union\n${CHANGE_LOG} merge=ours`],
    ["the change log twice", `${PLAN} merge=union\n${CHANGE_LOG} merge=union\n${CHANGE_LOG} merge=union`],
    ["a wildcard over the security documents", `${PLAN} merge=union\ndocs/security/*.md merge=union`],
    ["a wildcard", "*.md merge=union"],
    ["an extra attribute", `${PLAN} merge=union filter=x`],
    ["a macro", `[attr]plan merge=union\n${PLAN} plan`],
    ["a macro beside the line", `[attr]binary merge=ours\n${PLAN} merge=union`],
    ["nothing", ""]
  ])("rejects %s", (_name, content) => {
    expect(setsOnlyThePlanUnion(content)).toBe(false);
  });
});

describe("a change to .gitattributes", () => {
  it("is a hard stop at the root, nested, and quoted by git", () => {
    const protectedPaths = [".gitattributes", "docs/.gitattributes", "lib/a/b/.gitattributes", '"caf\\303\\251/.gitattributes"'];
    expect(diffHardStopPaths(protectedPaths)).toEqual(protectedPaths);
  });

  it("does not stop files that only resemble it", () => {
    expect(diffHardStopPaths([".gitattributes.md", "docs/x.gitattributes", "tests/gitattributes-merge.test.ts", ".gitignore"])).toEqual([]);
  });
});
