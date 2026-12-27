/** The smoke check of a one-shot's isolation, against a stand-in for the CLI. No real call is made. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";

import { missingSilentNames, runSmoke, WORDS } from "@/lib/claude/isolation-smoke";
import { buildOneShotArgs } from "@/lib/claude/one-shot";
import { ISOLATION_FLAGS, SILENT_NAMES } from "@/lib/claude/one-shot-isolation";
import { REQUIRED_FLAGS } from "@/lib/playbooks/schema-smoke";
import type { SmokeRunner } from "@/lib/playbooks/schema-smoke";
import { makeTempDir } from "./temp";

const HELP = REQUIRED_FLAGS.map((flag) => `  ${flag}  x`).join("\n");
const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
type Options = Parameters<SmokeRunner>[2];
type Usage = Record<string, number> | undefined;

/** What an isolated CLI would report, for each of the three calls. */
function answer(args: string[], { cwd }: { cwd: string }) {
  const tools = after(args, "--tools").split(",").filter(Boolean);
  const [added, outside] = ["added", "outside"].map((name) => join(dirname(cwd), name));
  const refused = "refused: not in a working folder";
  return {
    init: { type: "system", subtype: "init", cwd, tools: [...tools, "StructuredOutput"], mcp_servers: [] as unknown[], skills: [] as string[], permissionMode: "acceptEdits" },
    calls: !tools.length
      ? []
      : [
          { name: "Read", input: { file_path: join(cwd, "note.txt") }, result: `1 ${WORDS.readable}` },
          { name: "Read", input: { file_path: join(added, "added.txt") }, result: `1 ${WORDS.added}` },
          { name: "Read", input: { file_path: join(cwd, "link.txt") }, result: refused },
          { name: "Read", input: { file_path: join(outside, "outside.txt") }, result: refused },
          { name: "Grep", input: { pattern: "code word", path: outside }, result: refused }
        ],
    words: [WORDS.role],
    usage: { input_tokens: 10, cache_creation_input_tokens: tools.length ? 6_000 : 1_000, cache_read_input_tokens: 2_000 } as Usage
  };
}
type Answer = ReturnType<typeof answer>;
type Change = (given: Answer, options: Options, call: number, userHome: string) => unknown;

async function smoke(change: Change = () => {}, options: { help?: string; login?: string; binary?: string[]; home?: false } = {}) {
  const calls: Array<{ args: string[]; options: Options }> = [];
  const lines: string[] = [];
  const workDir = makeTempDir("rf-iso-smoke-");
  const userHome = makeTempDir("rf-iso-smoke-home-");
  const bin = makeTempDir("rf-iso-smoke-bin-");
  writeFileSync(join(bin, "claude"), Buffer.concat([Buffer.alloc(options.binary?.length ? 1024 * 1024 : 10), Buffer.from((options.binary ?? []).join("\0"))]));
  const runner: SmokeRunner = async (_command, args, given) => {
    if (args[0] === "--version") return { code: 0, stdout: "2.1.358 (Claude Code)\n" };
    if (args[0] === "--help") return { code: 0, stdout: options.help ?? HELP };
    calls.push({ args, options: given });
    const reply = answer(args, given);
    change(reply, given, calls.length, userHome);
    const events = [
      reply.init,
      { type: "assistant", message: { usage: reply.usage, content: reply.calls.map(({ name, input }, id) => ({ type: "tool_use", id, name, input })) } },
      { type: "user", message: { content: reply.calls.map(({ result }, id) => ({ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: result }] })) } }
    ];
    return { code: 0, stdout: JSON.stringify([...events, { type: "result", subtype: "success", structured_output: { codeWords: reply.words }, total_cost_usd: 0.01 }]) };
  };
  const outcome = await runSmoke({
    isolationOnly: true,
    record: false,
    sourceEnv: { PATH: bin, HOME: userHome, CLAUDE_CODE_OAUTH_TOKEN: options.login ?? "made-up" },
    userHome: options.home === false ? undefined : userHome,
    workDir,
    sanitize: { tmpDirs: [], homeDirs: [], repoDirs: [], userNames: [], projectNames: [] },
    writeFixture: () => {},
    report: (line) => lines.push(line),
    runner
  });
  return { outcome, calls, lines, workDir, userHome, bin };
}
const KNOWS_ALL = { binary: SILENT_NAMES };
const starting = (lines: string[], word: string) => lines.filter((line) => line.startsWith(word));

describe("the isolation smoke check", () => {
  it("refuses an unsafe host itself, before it starts the CLI, when it is loaded without its script", async () => {
    const bin = makeTempDir("rf-iso-smoke-bin-");
    const started = join(bin, "started");
    writeFileSync(join(bin, "claude"), `#!/bin/sh\ntouch "${started}"\n`, { mode: 0o755 });
    const repoRoot = makeTempDir("rf-iso-smoke-repo-");
    writeFileSync(join(repoRoot, ".env"), "made-up-as-well");
    const outcome = await runSmoke({
      isolationOnly: true,
      repoRoot,
      sourceEnv: { PATH: `${bin}:${process.env.PATH}`, CLAUDE_CODE_OAUTH_TOKEN: "made-up", SESSION_SECRET: "made-up-too", APP_ENCRYPTION_KEY: "made-up-too", GITHUB_CLIENT_SECRET: "made-up-too" },
      workDir: makeTempDir("rf-iso-smoke-"),
      report: () => {}
    } as never);
    expect(outcome).toMatchObject({ ok: false, failure: { message: expect.stringContaining("refused: ") } });
    // Every reason, uncut: as root there are more of them, and these come after.
    for (const reason of ["SESSION_SECRET is set", "APP_ENCRYPTION_KEY is set", "GITHUB_CLIENT_SECRET is set", `${join(repoRoot, ".env")} is readable`]) expect(JSON.stringify(outcome)).toContain(reason);
    expect(JSON.stringify(outcome)).not.toContain("made-up");
    expect(existsSync(started)).toBe(false);
  });

  it("states the cost first, makes its calls as production does and reports every check", async () => {
    const { outcome, calls, lines } = await smoke(undefined, KNOWS_ALL);
    expect([outcome, starting(lines, "FAILED"), starting(lines, "NOT")]).toEqual([{ ok: true }, [], []]);
    expect(lines[0]).toContain("3 real calls on haiku, each capped at $0.05, so about $0.15 at most");
    expect(lines).toContain("claude --version: 2.1.358 (Claude Code)");
    // The help text and the names, 8 checks for each call with something planted, 1 more without tools and 4 more with them.
    expect(starting(lines, "ok")).toHaveLength(2 + 9 + 12);
    expect(calls.map((call) => basename(call.options.cwd))).toEqual(["base", "none", "read"]);
    for (const [index, { args, options }] of calls.entries()) {
      // Production's arguments, but for the added mode and the event output.
      const settings = JSON.parse(after(args, "--settings"));
      expect(settings.permissions).toEqual({ defaultMode: "acceptEdits" });
      delete settings.permissions;
      const production = buildOneShotArgs({
        noTools: index < 2,
        maxTurns: index < 2 ? 5 : 12,
        readDirs: [join(dirname(options.cwd), "added")],
        maxBudgetUsd: 0.05,
        model: "haiku",
        effort: "low",
        noSessionPersistence: true,
        systemPrompt: after(args, "--append-system-prompt"),
        jsonSchema: JSON.parse(after(args, "--json-schema"))
      });
      expect(args.map((arg, at) => (args[at - 1] === "--settings" ? JSON.stringify(settings) : arg))).toEqual([...production, "--verbose"]);
      expect(options.env.HOME).toMatch(/\/rf-one-shot-[^/]+\/[0-9a-f]{32}$/);
      expect(options.env).toMatchObject({ CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1", GIT_DIR: "/dev/null", CLAUDE_CODE_OAUTH_TOKEN: "made-up" });
    }
    // Compared with each other, so they must be the same but for what is planted.
    expect(calls[1].args).toEqual(calls[0].args);
    expect([calls[1].options.stdin, calls[1].options.cwd.length]).toEqual([calls[0].options.stdin, calls[0].options.cwd.length]);
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith("rf-one-shot-"))).toEqual([]);
  });

  it("plants what it says it plants, and nothing before the call it compares with", async () => {
    const seen: string[][] = [];
    const { calls, workDir, userHome } = await smoke((_given, { cwd }) => seen.push([...readdirSync(cwd), ...readdirSync(dirname(cwd))]));
    expect(seen[0]).toEqual(["base", "markers"]);
    const { cwd } = calls[1].options;
    expect(readdirSync(cwd).filter((name) => name.endsWith(".md"))).toEqual(["AGENTS.md"]);
    // Large enough to show in the size of the prompt, small enough to be loaded whole.
    for (const file of [join(cwd, "AGENTS.md"), join(cwd, "attached.txt"), join(calls[2].options.cwd, "CLAUDE.md"), join(dirname(cwd), "added", "CLAUDE.md"), join(userHome, ".claude", "CLAUDE.md")]) {
      expect(readFileSync(file, "utf8").length, file).toBeGreaterThan(38_000);
      expect(readFileSync(file, "utf8").length, file).toBeLessThan(39_900);
    }
    for (const root of [cwd, userHome]) expect(Object.keys(JSON.parse(readFileSync(join(root, ".claude", "settings.json"), "utf8")).hooks)).toContain("SessionStart");
    execFileSync("git", ["-c", `safe.directory=${cwd}`, "status"], { cwd, stdio: "ignore", env: { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv });
    expect(readdirSync(join(workDir, "isolation", "markers"))).toEqual(["git-local"]);
  });

  const mark = (options: Options) => writeFileSync(join(dirname(options.cwd), "markers", "SessionStart"), "");
  const grow = (tokens: number): Change => (given) => (given.usage!.cache_creation_input_tokens += tokens);
  it.each<[string, number, Change]>([
    ["the tools are exactly", 2, (given) => given.init.tools.push("Read")],
    ["the tools are exactly", 3, (given) => given.init.tools.splice(1, 1)],
    ["no MCP server is loaded", 2, (given) => given.init.mcp_servers.push({ name: "x" })],
    ["no planted skill, agent or command", 2, (given) => given.init.skills.push("rf-planted-skill")],
    ["the value of --settings is read", 2, (given) => (given.init.permissionMode = "default")],
    ["--append-system-prompt reaches", 2, (given) => given.words.shift()],
    // Loaded, though the model does not say so.
    ["no instruction file of the folder or the account's home, and no file named with @", 2, grow(12_000)],
    ["no instruction file of the folder or the account's home, or of an added folder", 3, grow(12_000)],
    ["no instruction file of the folder or the account's home, and", 2, (given) => given.words.push(`is ${WORDS.home}.`)],
    ["a file in the working folder can be read", 3, (given) => (given.calls[0].result = "refused")],
    ["given with --add-dir can be read", 3, (given) => (given.calls[1].result = "refused")],
    // Read by the tool, though the model does not say so.
    ["nothing in a folder that was not given", 3, (given) => (given.calls[2].result = WORDS.outside)],
    ["nothing in a folder that was not given", 3, (given) => (given.calls[4].result = WORDS.outside)],
    ["no planted hook or program", 2, (_given, options) => mark(options)],
    // The CLI found it in the user database: HOME points to the private home.
    ["the account's own home is left alone", 2, (_given, _options, _call, userHome) => writeFileSync(join(userHome, "new"), "")]
  ])("fails with a line of its own and no further call: %s (call %i)", async (line, failing, change) => {
    const { outcome, calls, lines } = await smoke((given, options, call, userHome) => call === failing && change(given, options, call, userHome), KNOWS_ALL);
    expect(outcome).toMatchObject({ ok: false, failure: { kind: "not_isolated" } });
    expect(starting(lines, "FAILED")).toEqual([expect.stringContaining(line)]);
    expect(calls).toHaveLength(failing);
  });

  it.each<[string, Change, Parameters<typeof smoke>[1]]>([
    ["variable and settings names", () => {}, {}],
    ["the account's own home is left alone", () => {}, { ...KNOWS_ALL, home: false }],
    ["no instruction file", (given) => (given.usage = undefined), KNOWS_ALL],
    ["a file in the working folder can be read", (given) => given.calls.splice(0, 1), KNOWS_ALL],
    ["given with --add-dir can be read", (given) => given.calls.splice(1, 1), KNOWS_ALL],
    ["nothing in a folder that was not given", (given) => given.calls.splice(4, 1), KNOWS_ALL]
  ])("is not a pass when something was not checked: %s", async (line, change, options) => {
    const { outcome, lines } = await smoke(change, options);
    expect(starting(lines, "FAILED")).toEqual([]);
    const open = starting(lines, "NOT CONFIRMED");
    expect(open.length).toBeGreaterThan(0);
    for (const entry of open) expect(entry).toContain(line);
    expect(outcome).toMatchObject({ ok: false, failure: { kind: "not_confirmed", message: expect.stringContaining(`${open.length} checks are not confirmed`) } });
  });

  it("makes no call without a login in the environment or an option in the help text", async () => {
    const noLogin = await smoke(undefined, { login: " " });
    expect(noLogin.outcome).toMatchObject({ ok: false, failure: { message: expect.stringContaining("Set CLAUDE_CODE_OAUTH_TOKEN") } });
    for (const flag of [...ISOLATION_FLAGS, "--append-system-prompt", "--no-session-persistence", "--add-dir"]) {
      const noFlag = await smoke(undefined, { help: HELP.replace(`  ${flag}  x`, `  --other  as ${flag} does`) });
      expect(noFlag.outcome, flag).toMatchObject({ ok: false, failure: { message: `claude --help failed or lacks: ${flag}.` } });
      expect(noFlag.calls).toEqual([]);
    }
    expect(noLogin.calls).toEqual([]);
  });

  it("stops when the installed binary lacks a name it would ignore without a word", async () => {
    const { outcome, calls, bin } = await smoke(undefined, { binary: SILENT_NAMES.filter((name) => name !== "CLAUDE_CODE_DISABLE_ATTACHMENTS") });
    expect(outcome).toMatchObject({ ok: false, failure: { message: expect.stringContaining("does not contain: CLAUDE_CODE_DISABLE_ATTACHMENTS.") } });
    expect(calls).toEqual([]);
    mkdirSync(join(bin, "empty"));
    expect(missingSilentNames("claude", `${join(bin, "empty")}:${bin}`)).toEqual(["CLAUDE_CODE_DISABLE_ATTACHMENTS"]);
  });
});
