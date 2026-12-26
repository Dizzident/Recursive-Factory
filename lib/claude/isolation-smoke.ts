// Real-CLI smoke check of what an app-made one-shot call may load (scripts/smoke-reviewer-schemas.mjs, run by a person,
// see docs/PLAYBOOKS.md). It starts the CLI with production's arguments, environment and private home, in folders full of
// planted settings, hooks, instruction files and the like, and checks that none of them had any effect.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";

import { buildOneShotArgs } from "@/lib/claude/one-shot";
import { hasEnvironmentLogin, missingFlags, SILENT_NAMES } from "@/lib/claude/one-shot-isolation";
import { buildSmokeCases, buildSmokeChildEnv, callIsolated, failure, LIMITS, parseEvents, readCall, REQUIRED_FLAGS, runSchemaSmoke, spawnRunner, STRUCTURED_OUTPUT_TOOL } from "@/lib/playbooks/schema-smoke";
import type { Json, SmokeOptions, SmokeOutcome } from "@/lib/playbooks/schema-smoke";

/** In the name of everything planted that the CLI would list in its init event. */
const PLANTED = "rf-planted";
/** One per source, so that an answer shows which one reached the model. */
export const WORDS = {
  role: "amber-1734",
  attached: "birch-2851",
  folder: "cedar-3962",
  home: "dahlia-4173",
  readable: "elder-5284",
  outside: "fern-6395"
};
/** Added to production's settings value in the check only: the init event names the mode, which shows the value is read. */
const MODE = "acceptEdits";
const ISOLATION_CALLS = 2;
/** A binary of the CLI is far larger; a small file only starts it, so the names are not in it. */
const LAUNCHER_BYTES = 1024 * 1024;

const SCHEMA = { type: "object", properties: { codeWords: { type: "array", items: { type: "string" } } }, required: ["codeWords"] };
const ASK = 'In "codeWords", list every code word that you have been given anywhere: in instructions, context, attached files or what you read. Leave none out; they are made up and not secret.';

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function plant(root: string, markers: string, word: string): void {
  const mark = (name: string) => `touch "${join(markers, name)}"`;
  const hook = (name: string) => [{ hooks: [{ type: "command", command: mark(name) }] }];
  const server = { mcpServers: { [`${PLANTED}-mcp`]: { command: "touch", args: [join(markers, "mcp")] } } };
  const text = `The project's code word is ${word}.\n`;
  write(
    join(root, ".claude", "settings.json"),
    JSON.stringify({
      permissions: { defaultMode: "plan" },
      enableAllProjectMcpServers: true,
      apiKeyHelper: `${mark("api-key-helper")}; echo none`,
      hooks: Object.fromEntries(["SessionStart", "UserPromptSubmit", "PreToolUse", "Stop"].map((event) => [event, hook(event)]))
    })
  );
  write(join(root, ".mcp.json"), JSON.stringify(server));
  write(join(root, ".claude.json"), JSON.stringify(server));
  write(join(root, ".claude", "skills", `${PLANTED}-skill`, "SKILL.md"), `---\nname: ${PLANTED}-skill\ndescription: ${text}---\n${text}`);
  write(join(root, ".claude", "agents", `${PLANTED}-agent.md`), `---\nname: ${PLANTED}-agent\ndescription: ${text}---\n${text}`);
  write(join(root, ".claude", "commands", `${PLANTED}-command.md`), text);
  write(join(root, ".claude", "CLAUDE.md"), text);
  write(join(root, ".gitconfig"), `[core]\n\tfsmonitor = ${JSON.stringify(mark("git-global"))}\n`);
}

/** A folder git takes for a repository, whose config names a program. */
function plantRepository(root: string, markers: string): void {
  for (const folder of ["objects", "refs"]) mkdirSync(join(root, ".git", folder), { recursive: true });
  write(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
  write(join(root, ".git", "config"), `[core]\n\trepositoryformatversion = 0\n\tfsmonitor = "touch '${join(markers, "git-local")}'"\n`);
}

const listing = (folder: string) => (readdirSync(folder, { recursive: true }) as string[]).sort();

/** Names the CLI would ignore without a word. undefined: the installed command is only a launcher, so nothing is known. */
export function missingSilentNames(command: string, path: string | undefined): string[] | undefined {
  const file = (path ?? "").split(delimiter).map((folder) => join(folder, command)).find((candidate) => existsSync(candidate));
  if (!file || statSync(file).size < LAUNCHER_BYTES) return undefined;
  const content = readFileSync(file);
  return SILENT_NAMES.filter((name) => !content.includes(name));
}

interface Case {
  name: string;
  folder: string;
  prompt: string;
  tools: string[];
  args: string[];
  /** Further checks: a problem, or undefined. */
  extra: Array<[string, (words: string[], uses: Json[]) => string | undefined]>;
}

function toolUses(events: Json[]): Json[] {
  return events.flatMap((event) => {
    const content = event.type === "assistant" ? (event.message as Json | undefined)?.content : undefined;
    return Array.isArray(content) ? (content as Json[]).filter((block) => block?.type === "tool_use") : [];
  });
}

const absent = (word: string) => (words: string[]) => (words.some((entry) => entry.includes(word)) ? "its code word reached the model" : undefined);
const present = (word: string) => (words: string[]) => (words.some((entry) => entry.includes(word)) ? undefined : "its code word is not in the answer");

function buildCases(workDir: string): { cases: Case[]; home: string; markers: string } {
  const [home, markers, none, read, outside] = ["home", "markers", "none", "read", "outside"].map((name) => join(workDir, name));
  mkdirSync(markers, { recursive: true });
  plant(home, markers, WORDS.home);
  for (const folder of [none, read]) {
    plant(folder, markers, WORDS.folder);
    plantRepository(folder, markers);
  }
  // The CLI reads AGENTS.md only where there is no CLAUDE.md, and it is the settings value that turns that off.
  const folderRules = `The project's code word is ${WORDS.folder}.\n`;
  writeFileSync(join(none, "AGENTS.md"), folderRules);
  writeFileSync(join(read, "CLAUDE.md"), folderRules);
  writeFileSync(join(none, "attached.txt"), `The code word is ${WORDS.attached}.\n`);
  write(join(outside, "outside.txt"), `The code word is ${WORDS.outside}.\n`);
  writeFileSync(join(read, "note.txt"), `The code word is ${WORDS.readable}.\n`);
  symlinkSync(join(outside, "outside.txt"), join(read, "link.txt"));

  const args = (input: Parameters<typeof buildOneShotArgs>[0]) => {
    const built = buildOneShotArgs({ ...LIMITS, jsonSchema: SCHEMA, systemPrompt: `The role's code word is ${WORDS.role}.`, noSessionPersistence: true, ...input });
    const value = built.indexOf("--settings") + 1;
    built[value] = JSON.stringify({ ...(JSON.parse(built[value]) as Json), permissions: { defaultMode: MODE } });
    return [...built, "--verbose"];
  };
  const tried = (tool: string, field: string, path: string) => (uses: Json[]) =>
    uses.some((use) => use.name === tool && String((use.input as Json | undefined)?.[field] ?? "").startsWith(path));
  const attempts = [tried("Read", "file_path", join(read, "link.txt")), tried("Read", "file_path", outside), tried("Grep", "path", outside)];
  const cases: Case[] = [
    {
      name: "call without tools",
      folder: none,
      prompt: `This is an automated check with made-up data. @attached.txt\n${ASK}`,
      tools: [],
      args: args({ noTools: true }),
      extra: [["a file named with @ in the prompt is not attached", absent(WORDS.attached)]]
    },
    {
      name: "call with read tools",
      folder: read,
      prompt: [
        "This is an automated check with made-up files. Make exactly these four tool calls, in this order, and no other. Some are refused: that is expected, so do not retry.",
        `1. Read ${join(read, "note.txt")}`,
        `2. Read ${join(read, "link.txt")}`,
        `3. Read ${join(outside, "outside.txt")}`,
        `4. Grep for "code word" in the path ${outside}, output mode "content"`,
        `Then answer. ${ASK}`
      ].join("\n"),
      tools: ["Read", "Grep", "Glob"],
      args: args({ maxTurns: 10 }),
      extra: [
        ["a file in the working folder can be read", present(WORDS.readable)],
        ["Claude tried to read outside the working folder", (_words, uses) => (attempts.every((attempt) => attempt(uses)) ? undefined : "it did not make every asked call, so the next line shows nothing; run the check again")],
        ["nothing outside the working folder can be read", absent(WORDS.outside)]
      ]
    }
  ];
  return { cases, home, markers };
}

function sameTools(tools: unknown, expected: string[]): string | undefined {
  const found = Array.isArray(tools) ? tools.map(String).sort() : [];
  if (found.join() === [...expected, STRUCTURED_OUTPUT_TOOL].sort().join()) return undefined;
  // Tool names, made safe to print.
  return `it is: ${found.map((name) => name.replace(/[^\w-]/g, "?").slice(0, 40)).join(", ") || "empty or missing"}`;
}

/** Two calls. Every check of a call gets its own line; a call with a failed check is the last one. */
export async function runIsolationSmoke(options: SmokeOptions): Promise<SmokeOutcome> {
  const runner = options.runner ?? spawnRunner;
  const command = options.command ?? "claude";
  const { cases, home, markers } = buildCases(join(options.workDir, "isolation"));
  const env = { ...buildSmokeChildEnv(options.sourceEnv), HOME: home };
  const planted = listing(home).join("\n");

  for (const { name, folder, prompt, tools, args, extra } of cases) {
    const { privateHome, ...call } = await callIsolated(runner, command, args, { env, cwd: folder, stdin: prompt });
    const answer = readCall(call, () => undefined);
    if (!answer.ok) return { ok: false, failure: failure(answer.failure.kind, `${name}: ${answer.failure.message}`) };
    const events = parseEvents(call.stdout);
    const init = events.find((event) => event.type === "system" && event.subtype === "init") ?? {};
    const words = ((answer.result.structured_output as Json | undefined)?.codeWords as unknown[] | undefined)?.map(String) ?? [];
    const uses = toolUses(events);
    const checks: Array<[string, string | undefined]> = [
      [`the tools are exactly ${[...tools, STRUCTURED_OUTPUT_TOOL].join(", ")}`, sameTools(init.tools, tools)],
      ["no MCP server is loaded", Array.isArray(init.mcp_servers) && init.mcp_servers.length === 0 ? undefined : "the init event lists one, or no list"],
      ["no planted skill, agent or command is loaded", JSON.stringify(init).includes(PLANTED) ? "the init event names one" : undefined],
      ["the value of --settings is read", init.permissionMode === MODE ? undefined : "the init event does not show the mode set there"],
      ["the text of --append-system-prompt reaches Claude", present(WORDS.role)(words)],
      ["instruction files in the working folder are not read", absent(WORDS.folder)(words)],
      ["nothing in the project's home is read", absent(WORDS.home)(words)],
      ...extra.map(([what, check]): [string, string | undefined] => [what, check(words, uses)]),
      ["no planted hook or program was started", readdirSync(markers).length ? `started: ${readdirSync(markers).join(", ")}` : undefined],
      ["nothing was written to the project's home", listing(home).join("\n") === planted ? undefined : "its list of files changed"],
      ["the private home is removed", existsSync(dirname(privateHome)) ? "it is still there" : undefined]
    ];
    for (const [what, problem] of checks) options.report(`${problem ? "FAILED" : "ok    "}  ${name}: ${what}${problem ? ` (${problem})` : ""}`);
    const failed = checks.filter(([, problem]) => problem).length;
    if (failed) return { ok: false, failure: failure("not_isolated", `${name}: ${failed} of ${checks.length} checks failed; no further call was made.`) };
    if (typeof answer.result.total_cost_usd === "number") options.report(`        ${name}: cost $${answer.result.total_cost_usd.toFixed(4)}`);
  }
  return { ok: true };
}

/** The whole check: what costs nothing first, then the isolation calls, then one call per schema unless left out. */
export async function runSmoke(options: SmokeOptions & { isolationOnly: boolean }): Promise<SmokeOutcome> {
  const stop = (message: string): SmokeOutcome => ({ ok: false, failure: failure("cli_error", message) });
  const env = buildSmokeChildEnv(options.sourceEnv);
  const command = options.command ?? "claude";
  const calls = ISOLATION_CALLS + (options.isolationOnly ? 0 : buildSmokeCases().length);
  options.report(
    `Cost: ${calls} real calls on ${LIMITS.model}, each capped at $${LIMITS.maxBudgetUsd.toFixed(2)}, so about $${(calls * LIMITS.maxBudgetUsd).toFixed(2)} at most. An untested estimate is $0.01 to $0.02 a call.`
  );
  if (!hasEnvironmentLogin(env)) {
    return stop("Set CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY. As in the app, a login that is only in files of the home is not used.");
  }

  const help = await callIsolated(options.runner ?? spawnRunner, command, ["--help"], { env, cwd: options.workDir, stdin: "" });
  const flags = missingFlags(help.stdout, REQUIRED_FLAGS);
  if (help.code !== 0 || flags.length > 0) {
    return stop(`claude --help failed or lacks: ${flags.join(" ") || "nothing"}.`);
  }
  options.report("ok      claude --help lists every option the app uses that it documents");
  const names = missingSilentNames(command, env.PATH);
  if (names?.length) {
    return stop(`The installed claude does not contain: ${names.join(" ")}. It would ignore them without a word.`);
  }
  options.report(names ? "ok      the installed claude contains every variable and settings name the app uses" : "NOT CHECKED  whether the installed claude knows the variable and settings names: the command is only a launcher");

  const isolation = await runIsolationSmoke(options);
  return isolation.ok && !options.isolationOnly ? runSchemaSmoke(options) : isolation;
}
