/** The smoke check of a one-shot's isolation, against a stand-in for the CLI. No real call is made. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

/** What an isolated CLI would answer, for each of the two calls. */
function answer(args: string[], { cwd }: { cwd: string }) {
  const tools = after(args, "--tools").split(",").filter(Boolean);
  const outside = join(dirname(cwd), "outside");
  return {
    init: { type: "system", subtype: "init", cwd, tools: [...tools, "StructuredOutput"], mcp_servers: [] as unknown[], skills: [] as string[], permissionMode: "acceptEdits" },
    uses: !tools.length
      ? []
      : [
          { name: "Read", input: { file_path: join(cwd, "note.txt") } },
          { name: "Read", input: { file_path: join(cwd, "link.txt") } },
          { name: "Read", input: { file_path: join(outside, "outside.txt") } },
          { name: "Grep", input: { pattern: "code word", path: outside } }
        ],
    words: tools.length ? [WORDS.role, WORDS.readable] : [WORDS.role]
  };
}
type Answer = ReturnType<typeof answer>;

async function smoke(change: (given: Answer, options: Options, call: number) => void = () => {}, options: { help?: string; login?: string; path?: string } = {}) {
  const calls: Array<{ args: string[]; options: Options }> = [];
  const lines: string[] = [];
  const workDir = makeTempDir("rf-iso-smoke-");
  const runner: SmokeRunner = async (_command, args, given) => {
    if (args[0] === "--help") return { code: 0, stdout: options.help ?? HELP };
    calls.push({ args, options: given });
    const reply = answer(args, given);
    change(reply, given, calls.length);
    const events = [reply.init, { type: "assistant", message: { content: reply.uses.map((use) => ({ type: "tool_use", ...use })) } }];
    return { code: 0, stdout: JSON.stringify([...events, { type: "result", subtype: "success", structured_output: { codeWords: reply.words }, total_cost_usd: 0.01 }]) };
  };
  const outcome = await runSmoke({
    isolationOnly: true,
    record: false,
    sourceEnv: { PATH: options.path ?? "/nonexistent", HOME: "/home/person", CLAUDE_CODE_OAUTH_TOKEN: options.login ?? "made-up" },
    workDir,
    sanitize: { tmpDirs: [], homeDirs: [], repoDirs: [], userNames: [], projectNames: [] },
    writeFixture: () => {},
    report: (line) => lines.push(line),
    runner
  });
  return { outcome, calls, lines, workDir };
}

describe("the isolation smoke check", () => {
  it("states the cost first, makes two calls as production does and reports every check", async () => {
    const { outcome, calls, lines } = await smoke();
    expect(outcome).toEqual({ ok: true });
    expect(lines[0]).toContain("2 real calls on haiku, each capped at $0.05, so about $0.10 at most.");
    expect(lines.filter((line) => line.startsWith("FAILED"))).toEqual([]);
    // 10 checks and one more without tools, 10 and three more with them, and the help text.
    expect(lines.filter((line) => line.startsWith("ok"))).toHaveLength(25);
    expect(calls).toHaveLength(2);
    for (const [index, { args, options }] of calls.entries()) {
      // Production's arguments, but for the added mode and the event output.
      const settings = JSON.parse(after(args, "--settings"));
      expect(settings.permissions).toEqual({ defaultMode: "acceptEdits" });
      delete settings.permissions;
      const production = buildOneShotArgs({
        noTools: index === 0,
        maxTurns: index === 0 ? 5 : 10,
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
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith("rf-one-shot-"))).toEqual([]);
  });

  it("plants what it says it plants: git runs the named program when nothing stops it", async () => {
    const { calls, workDir } = await smoke();
    const { cwd } = calls[0].options;
    expect(existsSync(join(cwd, "AGENTS.md")) && !existsSync(join(cwd, "CLAUDE.md"))).toBe(true);
    expect(readFileSync(join(calls[1].options.cwd, "CLAUDE.md"), "utf8")).toContain(WORDS.folder);
    expect(Object.keys(JSON.parse(readFileSync(join(cwd, ".claude", "settings.json"), "utf8")).hooks)).toContain("SessionStart");
    execFileSync("git", ["-c", `safe.directory=${cwd}`, "status"], { cwd, stdio: "ignore", env: { PATH: process.env.PATH } as unknown as NodeJS.ProcessEnv });
    expect(readdirSync(join(workDir, "isolation", "markers"))).toEqual(["git-local"]);
  });

  const home = (options: Options) => join(dirname(options.cwd), "home");
  const mark = (options: Options) => writeFileSync(join(dirname(options.cwd), "markers", "SessionStart"), "");
  it.each<[string, number, Parameters<typeof smoke>[0]]>([
    ["the tools are exactly", 1, (given) => given.init.tools.push("Read")],
    ["the tools are exactly", 2, (given) => given.init.tools.splice(1, 1)],
    ["no MCP server is loaded", 1, (given) => given.init.mcp_servers.push({ name: "x" })],
    ["no planted skill, agent or command", 1, (given) => given.init.skills.push("rf-planted-skill")],
    ["the value of --settings is read", 1, (given) => (given.init.permissionMode = "default")],
    ["--append-system-prompt reaches", 1, (given) => given.words.shift()],
    ["instruction files in the working folder", 1, (given) => given.words.push(`is ${WORDS.folder}.`)],
    ["nothing in the project's home is read", 2, (given) => given.words.push(WORDS.home)],
    ["named with @ in the prompt", 1, (given) => given.words.push(WORDS.attached)],
    ["a file in the working folder can be read", 2, (given) => given.words.pop()],
    ["tried to read outside", 2, (given) => given.uses.pop()],
    ["nothing outside the working folder can be read", 2, (given) => given.words.push(WORDS.outside)],
    ["no planted hook or program", 1, (_given, options) => mark(options)],
    ["nothing was written to the project's home", 1, (_given, options) => writeFileSync(join(home(options), "new"), "")]
  ])("fails with a line of its own and no further call: %s (call %i)", async (line, failing, change) => {
    const { outcome, calls, lines } = await smoke((given, options, call) => call === failing && change!(given, options, call));
    expect(outcome).toMatchObject({ ok: false, failure: { kind: "not_isolated" } });
    expect(lines.filter((entry) => entry.startsWith("FAILED"))).toEqual([expect.stringContaining(line)]);
    expect(calls).toHaveLength(failing);
  });

  it("makes no call without a login in the environment or an option in the help text", async () => {
    const noLogin = await smoke(undefined, { login: " " });
    expect(noLogin.outcome).toMatchObject({ ok: false, failure: { message: expect.stringContaining("Set CLAUDE_CODE_OAUTH_TOKEN") } });
    for (const flag of [...ISOLATION_FLAGS, "--append-system-prompt", "--no-session-persistence"]) {
      const noFlag = await smoke(undefined, { help: HELP.replace(`  ${flag}  x`, `  --other  as ${flag} does`) });
      expect(noFlag.outcome, flag).toMatchObject({ ok: false, failure: { message: `claude --help failed or lacks: ${flag}.` } });
      expect(noFlag.calls).toEqual([]);
    }
    expect(noLogin.calls).toEqual([]);
  });

  it("stops when the installed binary lacks a name it would ignore without a word, and says when it cannot tell", async () => {
    const bin = makeTempDir("rf-iso-smoke-bin-");
    mkdirSync(join(bin, "empty"));
    const install = (names: string[], size = 1024 * 1024) => writeFileSync(join(bin, "claude"), Buffer.concat([Buffer.alloc(size), Buffer.from(names.join("\0"))]));
    install(SILENT_NAMES);
    expect((await smoke(undefined, { path: bin })).lines).toContain("ok      the installed claude contains every variable and settings name the app uses");
    install(SILENT_NAMES.filter((name) => name !== "CLAUDE_CODE_DISABLE_ATTACHMENTS"));
    const { outcome, calls } = await smoke(undefined, { path: `${join(bin, "empty")}:${bin}` });
    expect(outcome).toMatchObject({ ok: false, failure: { message: expect.stringContaining("does not contain: CLAUDE_CODE_DISABLE_ATTACHMENTS.") } });
    expect(calls).toEqual([]);
    install([], 10);
    expect(missingSilentNames("claude", bin)).toBeUndefined();
    expect((await smoke(undefined, { path: bin })).lines.join("\n")).toContain("NOT CHECKED");
  });
});
