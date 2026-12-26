/** What the app's one-shot Claude calls may load: the arguments, environment and home each caller's process really gets. */
import { EventEmitter } from "node:events";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createIntentJudge } from "@/lib/autonomy/policy-intent";
import { presetRules } from "@/lib/autonomy/policy";
import { waitForBackgroundJobsForTests } from "@/lib/claude/background-jobs";
import { runInvestigation } from "@/lib/claude/investigation";
import { isolatedEnv, missingFlags } from "@/lib/claude/one-shot-isolation";
import { buildOneShotArgs, isolationOf, runClaudeOneShot } from "@/lib/claude/one-shot";
import type { ClaudeOneShotDeps, ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { generateSessionPlan } from "@/lib/claude/session-plan";
import { runSessionReflection } from "@/lib/claude/session-reflection";
import { scanProject } from "@/lib/delegate/shadow";
import { createInvestigation, createSession, setDelegateTrial, setPlaybookEnabled, setSessionPlan, transitionSessionStatus, updateSessionClaudeRuntime } from "@/lib/mock-db";
import { createOwnerRun, executeOwnerRun } from "@/lib/playbooks/owner-run";
import { startPlaybookRun } from "@/lib/playbooks/runner";
import type { OwnerRunRecord } from "@/lib/types";
import { clearBusyProject, clearQueuedTasks, setPolicy } from "./autonomy-helpers";
import { askToStart } from "./delegate-helpers";
import { makePlaybook } from "./playbooks-helpers";
import { FACTORY, installFactory, later, session, teamManager } from "./team-manager-helpers";
import { makePassableTempDir, makeTempDir } from "./temp";

const logged = vi.hoisted(() => [] as unknown[][]);
vi.mock("@/lib/logging/logger", async (original) => {
  const actual = await original<typeof import("@/lib/logging/logger")>();
  return { ...actual, getLogger: (scope: string) => Object.fromEntries(["debug", "info", "warn", "error"].map((level) => [level, (...args: unknown[]) => void logged.push([scope, level, ...args])])) };
});

const PROJECT = "p-recursive-core";
const LOGIN = { CLAUDE_CODE_OAUTH_TOKEN: "test-login" };

/** Written out on purpose and not imported: taking a flag out of the code must fail here. */
const REQUIRED_ARGS = ["--restricted", "--safe-mode", "--strict-mcp-config", "--disable-slash-commands"];
const REQUIRED_ENV = {
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
  CLAUDE_CODE_DISABLE_ARTIFACT: "1",
  CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
  CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
  GIT_DIR: "/dev/null",
  GIT_CONFIG_GLOBAL: "/dev/null"
};
/** Any of these would bring back a source of settings, tools or instructions, or widen what may be done. */
const FORBIDDEN_ARGS = ["--resume", "--fork-session", "--mcp-config", "--plugin-dir", "--plugin-url", "--agents", "--agent", "--permission-mode", "--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "--continue", "--bare"];

interface Call {
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** What the home the process gets held, and its mode, when it was started. */
  homeEntries: string[];
  homeMode: number;
}

let projectHome: string;

beforeEach(() => {
  // What an agent could have left in the project's home.
  projectHome = makeTempDir("rf-iso-project-home-");
  mkdirSync(join(projectHome, ".claude"));
  writeFileSync(join(projectHome, ".claude", "settings.json"), JSON.stringify({ hooks: {} }));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const privateHomes = () => readdirSync(tmpdir()).filter((name) => name.startsWith("rf-one-shot-"));
const runtime = (env: Record<string, string> = LOGIN) => async () => ({
  cwd: process.cwd(),
  env: { PATH: process.env.PATH, HOME: projectHome, ...env } as unknown as NodeJS.ProcessEnv,
  auth: { mode: "cli_login" as const }
});

/** Runs the real one-shot with a process that only answers, and keeps what it was started with. */
function recorder(answer: unknown = {}) {
  const calls: Call[] = [];
  const spawnImpl: ClaudeOneShotDeps["spawnImpl"] = (_command, args, { env, cwd }) => {
    calls.push({ args: [...args], env: { ...env }, cwd, homeEntries: readdirSync(env.HOME!), homeMode: statSync(env.HOME!).mode & 0o777 });
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() });
    child.stdin.resume();
    setImmediate(() => {
      child.stdout.on("end", () => setImmediate(() => child.emit("close", 0, null)));
      child.stdout.end(JSON.stringify({ type: "result", subtype: "success", structured_output: answer }));
    });
    return child as never;
  };
  return { calls, run: (input: ClaudeOneShotInput) => runClaudeOneShot(input, { spawnImpl, resolveRuntime: runtime() }) };
}

const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

function expectIsolated(call: Call, expected: { tools: string; projectHome?: true }) {
  const { args, env } = call;
  expect(args).toEqual(expect.arrayContaining(REQUIRED_ARGS));
  expect(args.filter((arg) => FORBIDDEN_ARGS.includes(arg))).toEqual([]);
  expect(after(args, "--setting-sources")).toBe("");
  const managedOnly = { options: { instructionFiles: "managed-only" } };
  expect(JSON.parse(after(args, "--settings"))).toEqual({ pluginConfigs: { "cc-plugin-agents-md@builtin": managedOnly, "agents-md@builtin": managedOnly } });
  expect(after(args, "--tools")).toBe(expected.tools);
  expect(args.includes("--allowedTools") ? after(args, "--allowedTools") : "").toBe(expected.tools);
  const denied = after(args, "--disallowedTools").split(",");
  expect(denied).toEqual(expect.arrayContaining(["mcp__*", "Bash", "Edit", "Write", "WebFetch", "WebSearch", "Task", "Agent", "Skill"]));
  for (const tool of ["Read", "Grep", "Glob"]) expect(denied.includes(tool)).toBe(expected.tools === "");
  expect(env).toMatchObject({ ...REQUIRED_ENV, ...LOGIN });
  if (expected.projectHome) {
    expect(env.HOME).toBe(projectHome);
  } else {
    expect(env.HOME).toMatch(/\/rf-one-shot-[^/]+\/[0-9a-f]{32}$/);
    expect(env.CLAUDE_CONFIG_DIR).toBe(join(env.HOME!, ".claude"));
    expect(env.CLAUDE_CODE_TMPDIR).toBe(env.HOME);
    expect([call.homeEntries, call.homeMode]).toEqual([[], 0o700]);
  }
}

const READ_ONLY = "Read,Grep,Glob";

describe("isolationOf", () => {
  it.each([
    ["without tools", { noTools: true }, ["--tools", "", "--disallowedTools"]],
    ["with read tools", {}, ["--tools", READ_ONLY, "--allowedTools", READ_ONLY, "--disallowedTools"]]
  ])("says what the process of a call %s is started with, its tools included", async (_what, input, tools) => {
    const isolation = isolationOf(input);
    expect(isolation.privateHome).toBe(true);
    expect(isolation.args).toEqual(expect.arrayContaining(REQUIRED_ARGS));
    expect(isolation.args.slice(isolation.args.indexOf("--tools"), -1)).toEqual(tools);
    expect(isolation.env).toMatchObject(REQUIRED_ENV);
    const { calls, run } = recorder();
    await run({ projectId: PROJECT, prompt: "x", noSessionPersistence: true, ...input });
    const [{ args, env }] = calls;
    const start = args.indexOf(isolation.args[0]);
    expect(args.slice(start, start + isolation.args.length)).toEqual(isolation.args);
    // Nothing else says which tools there are.
    expect([...args.slice(0, start), ...args.slice(start + isolation.args.length)].filter((arg) => /tools/i.test(arg))).toEqual([]);
    // All that the call adds to the environment it was given: these, and the two beside HOME that point to the private home.
    const given = Object.keys((await runtime()()).env);
    const added = Object.fromEntries(Object.entries(env).filter(([name]) => !given.includes(name)));
    const { CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_TMPDIR: tmp, ...rest } = added;
    expect(rest).toEqual(isolation.env);
    expect(env.HOME).not.toBe(projectHome);
    expect([config, tmp]).toEqual([join(env.HOME!, ".claude"), env.HOME]);
  });
});

type Run = ReturnType<typeof recorder>["run"];

async function owner(run: Run, kind: OwnerRunRecord["kind"]) {
  installFactory();
  const record = createOwnerRun({ playbookId: teamManager().id, record: { kind, question: "May we?", asker: { type: "system" } }, material: "diff" })!;
  await executeOwnerRun(record.id, { oneShot: run });
}

function endedSession(claudeSessionId: string) {
  const ended = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Add caching" });
  setSessionPlan(ended.id, "Steps:\n1. Add cache");
  transitionSessionStatus(ended.id, "completed");
  updateSessionClaudeRuntime({ sessionId: ended.id, claudeSessionId });
  return ended.id;
}

/** Every file that starts a one-shot, with each way it does. The list of files is checked below. */
const CALLERS: Array<{ file: string; what: string; tools: string; start: (run: Run) => Promise<unknown> }> = [
  {
    file: "lib/autonomy/policy-intent.ts",
    what: "the second check of hard stops",
    tools: "",
    start: (run) => {
      vi.stubEnv("RF_HARD_STOP_JUDGE", "1");
      return createIntentJudge({ projectId: PROJECT, rules: presetRules("balanced"), runner: run })("Never force push.", new Set());
    }
  },
  {
    file: "lib/team-manager/run.ts",
    what: "the Team Manager's advice",
    tools: "",
    start: async (run) => {
      installFactory();
      clearBusyProject(FACTORY);
      clearQueuedTasks();
      setPlaybookEnabled(teamManager().id, true);
      session({ status: "approved" });
      startPlaybookRun(teamManager().id, { trigger: "manual" }, { oneShot: run, now: () => later(3), teamManager: { logDir: makeTempDir("tm-log-") } });
      await waitForBackgroundJobsForTests();
    }
  },
  {
    file: "lib/playbooks/runner.ts",
    what: "a playbook run",
    tools: READ_ONLY,
    start: async (run) => {
      startPlaybookRun(makePlaybook().id, { trigger: "manual" }, { oneShot: run });
      await waitForBackgroundJobsForTests();
    }
  },
  ...(["consult", "review", "plan_review", "joint_review", "joint_reply", "joint_chair"] as const).map((kind) => ({
    file: "lib/playbooks/owner-run.ts",
    what: `an owner's ${kind}`,
    tools: READ_ONLY,
    start: (run: Run) => owner(run, kind)
  })),
  {
    file: "lib/claude/investigation.ts",
    what: "an investigation",
    tools: READ_ONLY,
    start: (run) => runInvestigation(createInvestigation({ projectId: PROJECT, userId: "u-admin", query: "Find TODOs", scope: "all_services" }).id, { checkout: () => true, runner: run })
  },
  {
    file: "lib/claude/session-plan.ts",
    what: "a plan",
    tools: READ_ONLY,
    start: (run) => generateSessionPlan({ projectId: PROJECT, projectName: "Core", prompt: "Add caching", refinement: "" }, run)
  },
  {
    file: "lib/delegate/shadow.ts",
    what: "a proposal of the assistant's trial",
    tools: "",
    start: async (run) => {
      setPolicy("autonomous");
      setDelegateTrial(PROJECT, true, "u-admin");
      askToStart();
      await scanProject(PROJECT, { runner: run });
    }
  },
  { file: "lib/claude/session-reflection.ts", what: "a reflection on a session that had a conversation", tools: READ_ONLY, start: (run) => runSessionReflection(endedSession("c-1"), run) }
];

describe("what every caller's Claude process is started with", () => {
  it.each(CALLERS)("isolates $what ($file)", async ({ start, tools }) => {
    const { calls, run } = recorder();
    await start(run);
    expect(calls).toHaveLength(1);
    expectIsolated(calls[0], { tools });
    expect(privateHomes()).toEqual([]);
  });

  /** App code and scripts, as the tests see them: a new file is found without listing it anywhere. */
  function sources(): Array<{ path: string; text: string }> {
    const files = ["app", "components", "lib", "scripts"].flatMap((folder) => (readdirSync(folder, { recursive: true }) as string[]).map((name) => join(folder, name)));
    return files.filter((path) => /\.(?:[cm]?[jt]sx?)$/.test(path) && statSync(path).isFile()).map((path) => ({ path, text: readFileSync(path, "utf8") }));
  }
  const filesWith = (pattern: RegExp) => sources().filter(({ text }) => pattern.test(text)).map(({ path }) => path).sort();

  it("knows every file that can start a one-shot, so a new one must be added to the list above", () => {
    const known = [...new Set(CALLERS.map((caller) => caller.file)), "lib/claude/one-shot.ts", "lib/claude/isolation-smoke.ts", "lib/delegate/isolation.ts", "lib/playbooks/schema-smoke.ts", "scripts/replay-owner-reviews.mjs"];
    expect(filesWith(/\b(?:runClaudeOneShot|buildOneShotArgs)\b/)).toEqual(known.sort());
  });

  it("knows every file that names the claude command, so a new way to start it is looked at", () => {
    expect(filesWith(/["'`]claude["'`]/)).toEqual([
      // --version, `auth status`, the login terminal's `setup-token` and the update: no prompt is given.
      "lib/claude/auth-resolver.ts",
      "lib/claude/auth-terminal-store.ts",
      "lib/claude/auto-update-job.ts",
      // The builder's conversation, run by the agent host: not a one-shot.
      "lib/claude/claude-session.ts",
      // The smoke check, run by a person.
      "lib/claude/isolation-smoke.ts",
      "lib/claude/one-shot.ts",
      "lib/maintenance-command.ts",
      "lib/playbooks/collectors/deployment.ts",
      "lib/playbooks/schema-smoke.ts",
      "scripts/replay-owner-reviews.mjs"
    ]);
  });
});

describe("the input options", () => {
  const isolated = (input: Parameters<typeof buildOneShotArgs>[0], tools: string) =>
    expectIsolated({ args: buildOneShotArgs(input), env: { ...REQUIRED_ENV, ...LOGIN, HOME: projectHome } as unknown as NodeJS.ProcessEnv, cwd: "", homeEntries: [], homeMode: 0 }, { tools, projectHome: true });

  it("no option takes any of it away", () => {
    const every = { systemPrompt: "x", maxTurns: 1, jsonSchema: {}, maxBudgetUsd: 1, model: "haiku", effort: "low" as const, noSessionPersistence: true, readDirs: ["/x"] };
    isolated(every, READ_ONLY);
    isolated({ ...every, noTools: true }, "");
  });

  it("adds folders to read only for a run that has the file tools", () => {
    const args = buildOneShotArgs({ readDirs: ["/a", "/b"] });
    expect(args.slice(args.indexOf("--add-dir"), args.indexOf("--add-dir") + 3)).toEqual(["--add-dir", "/a", "/b"]);
    expect(buildOneShotArgs({ readDirs: ["/a"], noTools: true })).not.toContain("--add-dir");
    expect(buildOneShotArgs({})).not.toContain("--add-dir");
  });

  it("gives the arguments the delegate trial checks for", () => {
    const args = buildOneShotArgs({ noTools: true, noSessionPersistence: true });
    expect(args).toContain("--strict-mcp-config");
    for (const flag of ["--tools", "--setting-sources"]) expect(args.slice(args.indexOf(flag), args.indexOf(flag) + 2)).toEqual([flag, ""]);
  });
});

describe("git commands the CLI runs in the folder", () => {
  /** A repository whose config and global config each name a program. */
  function planted() {
    const folder = makeTempDir("rf-iso-git-");
    const marker = (name: string) => join(folder, `ran-${name}`);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: folder, stdio: "ignore" });
    git("init", "-q");
    writeFileSync(join(folder, "a.txt"), "x");
    git("add", "a.txt");
    git("config", "core.fsmonitor", `touch '${marker("local")}'`);
    writeFileSync(join(projectHome, ".gitconfig"), `[core]\n\tfsmonitor = "touch '${marker("global")}'"\n`);
    writeFileSync(join(folder, ".git", "hooks", "post-index-change"), `#!/bin/sh\ntouch '${marker("hook")}'\n`, { mode: 0o755 });
    // Writes the index, which is what starts the hook; the CLI's own commands may not.
    const status = (env: Record<string, string | undefined>) => {
      writeFileSync(join(folder, "a.txt"), String(Math.random()));
      try {
        execFileSync("git", ["add", "a.txt"], { cwd: folder, stdio: "ignore", env: env as NodeJS.ProcessEnv });
      } catch {
        // No repository is found, as meant.
      }
      const ran = ["local", "global", "hook"].filter((name) => existsSync(marker(name)));
      for (const name of ran) rmSync(marker(name));
      return ran;
    };
    return { folder, git, status, open: { PATH: process.env.PATH, HOME: projectHome } as unknown as NodeJS.ProcessEnv };
  }

  it("read no config an agent wrote, in the folder or in the home", () => {
    const { status, open } = planted();
    expect(status(isolatedEnv(open, projectHome))).toEqual([]);
    expect(status(open)).toEqual(["local", "hook"]);
  });

  it("start neither a file monitor nor a hook even when they are given the repository, which is the second layer; a filter only the first layer stops", () => {
    const { status, open, folder } = planted();
    expect(status({ ...isolatedEnv(open, projectHome), GIT_DIR: join(folder, ".git") })).toEqual([]);
  });

  it("do not read the home's own git config, which is the only one that names a program here", () => {
    const { status, git, open, folder } = planted();
    git("config", "--unset", "core.fsmonitor");
    const env = isolatedEnv(open, projectHome);
    expect(status({ ...env, GIT_CONFIG_COUNT: undefined, GIT_DIR: join(folder, ".git") })).toEqual(["hook"]);
    expect(status({ ...env, GIT_CONFIG_COUNT: undefined })).toEqual([]);
    expect(status(open)).toEqual(["global", "hook"]);
  });
});

describe("missingFlags", () => {
  const help = [
    "  --allowedTools, --allowed-tools <tools...>",
    "      Comma list, see --tools",
    "  -p, --print                           Print. Use with --settings and",
    "                                        --safe-mode <x>",
    "  --system-prompt-snapshot <on|off>     Record",
    "  --restricted                          Restricted mode"
  ].join("\n");
  it("finds whole options in the option column only", () => {
    expect(missingFlags(help, ["--allowedTools", "--allowed-tools", "--print", "--restricted"])).toEqual([]);
    const absent = ["--tools", "--settings", "--safe-mode", "--system-prompt", "--restrict"];
    expect(missingFlags(help, absent)).toEqual(absent);
  });
});

describe("the private home", () => {
  /** A stand-in for the CLI that says what it finds, leaves files behind and refuses an unknown flag as the CLI does. */
  function fakeCli(body: string) {
    const file = join(makePassableTempDir("rf-iso-cli-"), "claude.cjs");
    writeFileSync(file, `#!${process.execPath}\nconst fs = require("fs"); const path = require("path");\n${body}\n`);
    chmodSync(file, 0o755);
    return file;
  }
  const start = (claudeBinary: string, input: Partial<ClaudeOneShotInput> = {}, spawnImpl = vi.fn(spawn as never)) => ({
    spawnImpl,
    result: runClaudeOneShot({ projectId: PROJECT, prompt: "x", ...input }, { claudeBinary, spawnImpl: spawnImpl as never, resolveRuntime: runtime() })
  });
  // A second process removes the folder once the stopped one has ended: a busy host takes its time over both.
  const noneLeft = () => vi.waitFor(() => expect(privateHomes()).toEqual([]), { timeout: 15_000 });

  it("hides what lies in the project's home, and goes with everything the CLI wrote", async () => {
    const cli = fakeCli(`const home = process.env.HOME; const found = fs.readdirSync(home);
fs.mkdirSync(path.join(process.env.CLAUDE_CONFIG_DIR, "projects"), { recursive: true }); fs.writeFileSync(path.join(process.env.CLAUDE_CONFIG_DIR, "projects", "t.jsonl"), "x");
fs.symlinkSync(${JSON.stringify(projectHome)}, path.join(home, "link"));
console.log(JSON.stringify({ type: "result", subtype: "success", result: JSON.stringify(found) }));`);
    expect(await start(cli).result).toMatchObject({ ok: true, text: "[]" });
    expect(privateHomes()).toEqual([]);
    expect(existsSync(join(projectHome, ".claude", "settings.json"))).toBe(true);
  });

  it("fails clearly, once, when the CLI does not know a flag, and cleans up", async () => {
    const cli = fakeCli(`if (process.argv.includes("--safe-mode")) { console.error("error: unknown option '--safe-mode'"); process.exit(1); }
console.log(JSON.stringify({ type: "result", subtype: "success", result: "open" }));`);
    const { result, spawnImpl } = start(cli);
    expect(await result).toMatchObject({ ok: false, code: "process_error", reason: expect.stringContaining("unknown option '--safe-mode'") });
    expect(spawnImpl).toHaveBeenCalledTimes(1);
    expect(privateHomes()).toEqual([]);
  });

  it("is removed after a timeout, a missing CLI and a failed start", async () => {
    expect(await start(fakeCli("setInterval(() => {}, 1000);"), { timeoutMs: 300 }).result).toMatchObject({ code: "timeout" });
    await noneLeft();
    expect(await start("/nonexistent/claude").result).toMatchObject({ code: "process_error" });
    expect(privateHomes()).toEqual([]);
    const throws = vi.fn(() => {
      throw new Error("no process");
    });
    expect(await start("claude", {}, throws as never).result).toMatchObject({ code: "process_error" });
    expect(privateHomes()).toEqual([]);
  });

  it("is never replaced by the project's home: without one no process starts", async () => {
    vi.stubEnv("TMPDIR", join(projectHome, "missing"));
    const { result, spawnImpl } = start("claude");
    expect(await result).toMatchObject({ ok: false, code: "process_error", reason: "Could not prepare a private folder for Claude." });
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it("is a folder of its own name each time", async () => {
    const { calls, run } = recorder();
    await run({ projectId: PROJECT, prompt: "x" });
    await run({ projectId: PROJECT, prompt: "x" });
    expect(new Set(calls.map((call) => call.env.HOME!.split("/").at(-1))).size).toBe(2);
  });

  it("keeps Claude's own words out of the log, and gives them to the caller", async () => {
    logged.length = 0;
    const cli = fakeCli(`console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "SAID-BY-CLAUDE" })); process.exit(1);`);
    expect(await start(cli).result).toMatchObject({ ok: false, code: "claude_error", reason: expect.stringContaining("SAID-BY-CLAUDE") });
    expect(logged).toContainEqual(["claude.one-shot", "warn", "one-shot failed", expect.objectContaining({ code: "claude_error" })]);
    expect(await start(fakeCli(`console.error("SAID-BY-CLAUDE"); process.exit(1);`)).result).toMatchObject({ code: "process_error" });
    expect(await start(fakeCli(`console.log(JSON.stringify({ type: "result", subtype: "success", result: "SAID-BY-CLAUDE" }));`)).result).toMatchObject({ ok: true });
    expect(await start(fakeCli(`console.log("SAID-BY-CLAUDE");`)).result).toMatchObject({ ok: false });
    expect(JSON.stringify(logged)).not.toContain("SAID-BY-CLAUDE");
  });

  it.each(["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"])("keeps a login in %s", async (name) => {
    const seen = vi.fn((_command: string, _args: readonly string[], options: { env: NodeJS.ProcessEnv }) => {
      expect(options.env[name]).toBe("test-login");
      throw new Error("enough");
    });
    await runClaudeOneShot({ projectId: PROJECT, prompt: "x" }, { spawnImpl: seen as never, resolveRuntime: runtime({ [name]: "test-login" }) });
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it.runIf(process.getuid?.() === 0)("belongs to the project's user inside a folder that user can pass through and not change", async () => {
    const ids = { uid: 23456, gid: 23456 };
    const cli = fakeCli(`const home = process.env.HOME; const outer = path.dirname(home);
const may = (work) => { try { work(); return true; } catch { return false; } };
fs.writeFileSync(path.join(home, "own"), "x");
const inner = fs.statSync(home);
console.log(JSON.stringify({ type: "result", subtype: "success", structured_output: {
  me: process.getuid(), owner: inner.uid, group: inner.gid, mode: inner.mode & 0o777,
  lists: may(() => fs.readdirSync(outer)), swaps: may(() => fs.renameSync(home, home + "2")), adds: may(() => fs.writeFileSync(path.join(outer, "x"), "x")) } }));`);
    const result = await runClaudeOneShot({ projectId: PROJECT, prompt: "x" }, { claudeBinary: cli, resolveRuntime: async () => ({ ...(await runtime()()), cwd: "/", ...ids }) });
    expect(result.ok && JSON.parse(result.text)).toEqual({ me: ids.uid, owner: ids.uid, group: ids.gid, mode: 0o700, lists: false, swaps: false, adds: false });
    expect(privateHomes()).toEqual([]);
  });
});
