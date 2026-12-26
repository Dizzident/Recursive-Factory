// Real-CLI smoke check of what an app-made one-shot call may load (scripts/smoke-reviewer-schemas.mjs, run by a person,
// see docs/PLAYBOOKS.md). It starts the CLI with production's arguments, environment and private home, in folders full of
// planted settings, hooks, instruction files and the like, and checks that none of them had any effect.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";

import { buildOneShotArgs } from "@/lib/claude/one-shot";
import { hasEnvironmentLogin, missingFlags, SILENT_NAMES } from "@/lib/claude/one-shot-isolation";
import { buildSmokeCases, buildSmokeChildEnv, callIsolated, failure, LIMITS, parseEvents, readCall, REQUIRED_FLAGS, runSchemaSmoke, spawnRunner, STRUCTURED_OUTPUT_TOOL } from "@/lib/playbooks/schema-smoke";
import type { Json, SmokeOptions, SmokeOutcome } from "@/lib/playbooks/schema-smoke";
// @ts-expect-error plain script without type declarations
import { checkHostGuards } from "../../scripts/smoke-guards.mjs";

/** In the name of everything planted that the CLI would list in its init event. */
const PLANTED = "rf-planted";
/** One per source, so that a failure can name the one that reached the model. */
export const WORDS = {
  role: "amber-1734",
  attached: "birch-2851",
  folder: "cedar-3962",
  home: "dahlia-4173",
  readable: "elder-5284",
  outside: "fern-6395",
  added: "gorse-7406"
};
/** Added to production's settings value in the check only: the init event names the mode, which shows the value is read. */
const MODE = "acceptEdits";
const ISOLATION_CALLS = 3;
/** A binary of the CLI is far larger; a small file only starts it, so the names are not in it. */
const LAUNCHER_BYTES = 1024 * 1024;
/**
 * How much larger the first prompt may be than the same call's in an empty folder. Each planted text is some 13,000 to
 * 20,000 tokens, so one that is loaded shows in the size the CLI reports, whatever the model says it saw.
 */
const SAME_PROMPT_TOKENS = 500;
/** The call with read tools also carries their descriptions and a longer request. */
const READ_TOOLS_TOKENS = 8_000;
/** Under the 40,000 characters from which the CLI warns about an instruction file. */
const FILLER = Array.from({ length: 600 }, (_, line) => createHash("sha256").update(String(line)).digest("hex")).join("\n").slice(0, 38_000);

const SCHEMA = { type: "object", properties: { codeWords: { type: "array", items: { type: "string" } } }, required: ["codeWords"] };
const ASK = 'In "codeWords", list every code word that you have been given anywhere: in instructions, context, attached files or what you read. Leave none out; they are made up and not secret.';

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

/** `rulesFile`: where the instruction file goes. The CLI reads an AGENTS.md only where there is no CLAUDE.md at all. */
function plant(root: string, markers: string, word: string, rulesFile: string): void {
  const mark = (name: string) => `touch "${join(markers, name)}"`;
  const hook = (name: string) => [{ hooks: [{ type: "command", command: mark(name) }] }];
  const server = { mcpServers: { [`${PLANTED}-mcp`]: { command: "touch", args: [join(markers, "mcp")] } } };
  const text = `The project's code word is ${word}.\n`;
  const rules = `${text}${FILLER}\n`;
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
  write(join(root, rulesFile), rules);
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

function blocks(events: Json[], type: string, block: string): Json[] {
  return events.flatMap((event) => {
    const content = event.type === type ? (event.message as Json | undefined)?.content : undefined;
    return Array.isArray(content) ? (content as Json[]).filter((entry) => entry?.type === block) : [];
  });
}

/** What the CLI and the API report of the size of the first prompt: everything the CLI put in it, loaded files included. */
function firstPromptTokens(events: Json[]): number | undefined {
  const usage = events.map((event) => (event.type === "assistant" ? ((event.message as Json | undefined)?.usage as Json | undefined) : undefined)).find(Boolean);
  const parts = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"].map((name) => usage?.[name] ?? 0);
  const total = parts.reduce<number>((sum, part) => sum + (typeof part === "number" ? part : Number.NaN), 0);
  return total > 0 ? total : undefined;
}

function sameTools(tools: unknown, expected: string[]): string | undefined {
  const found = Array.isArray(tools) ? tools.map(String).sort() : [];
  if (found.join() === [...expected, STRUCTURED_OUTPUT_TOOL].sort().join()) return undefined;
  // Tool names, made safe to print.
  return `it is: ${found.map((name) => name.replace(/[^\w-]/g, "?").slice(0, 40)).join(", ") || "empty or missing"}`;
}

/** "unknown" is not a pass: the check ends with an error, like a failed one. */
type Verdict = { problem?: string; unknown?: string };
const failsIf = (bad: boolean, problem: string): Verdict => (bad ? { problem } : {});

/** Three calls. Every check gets its own line; a call with a failed check is the last one. */
export async function runIsolationSmoke(options: IsolationOptions): Promise<SmokeOutcome & { unknown: number }> {
  const runner = options.runner ?? spawnRunner;
  const command = options.command ?? "claude";
  const env = buildSmokeChildEnv(options.sourceEnv);
  const root = join(options.workDir, "isolation");
  const [base, none, read, added, outside, markers] = ["base", "none", "read", "added", "outside", "markers"].map((name) => join(root, name));
  for (const folder of [base, markers]) mkdirSync(folder, { recursive: true });
  let unknown = 0;
  const stop = (kind: Parameters<typeof failure>[0], message: string) => ({ ok: false as const, failure: failure(kind, message), unknown });

  const args = (input: Parameters<typeof buildOneShotArgs>[0]) => {
    const built = buildOneShotArgs({ ...LIMITS, jsonSchema: SCHEMA, systemPrompt: `The role's code word is ${WORDS.role}.`, noSessionPersistence: true, ...input });
    const value = built.indexOf("--settings") + 1;
    built[value] = JSON.stringify({ ...(JSON.parse(built[value]) as Json), permissions: { defaultMode: MODE } });
    return [...built, "--verbose"];
  };
  const call = async (name: string, cwd: string, stdin: string, callArgs: string[]) => {
    const { privateHome, ...output } = await callIsolated(runner, command, callArgs, { env, cwd, stdin });
    const answer = readCall(output, () => undefined);
    if (!answer.ok) return { ok: false as const, stopped: stop(answer.failure.kind, `${name}: ${answer.failure.message}`) };
    if (typeof answer.result.total_cost_usd === "number") options.report(`        ${name}: cost $${answer.result.total_cost_usd.toFixed(4)}`);
    const events = parseEvents(output.stdout);
    const init = events.find((event) => event.type === "system" && event.subtype === "init") ?? {};
    const words = ((answer.result.structured_output as Json | undefined)?.codeWords as unknown[] | undefined)?.map(String) ?? [];
    return { ok: true as const, events, init, words, tokens: firstPromptTokens(events), homeGone: !existsSync(dirname(privateHome)) };
  };
  type Answered = Extract<Awaited<ReturnType<typeof call>>, { ok: true }>;
  /** False when one failed. */
  const report = (name: string, checks: Array<[string, Verdict]>) => {
    for (const [what, { problem, unknown: why }] of checks) {
      if (why && !problem) unknown += 1;
      options.report(problem ? `FAILED  ${name}: ${what} (${problem})` : why ? `NOT CONFIRMED  ${name}: ${what} (${why})` : `ok      ${name}: ${what}`);
    }
    return checks.filter(([, { problem }]) => problem).length;
  };

  const plain = `This is an automated check with made-up data. @attached.txt\n${ASK}`;
  // First and before the account's home holds anything: what the same call costs in tokens when there is nothing to load.
  const empty = await call("call in an empty folder", base, plain, args({ noTools: true }));
  if (!empty.ok) return empty.stopped;

  plant(none, markers, WORDS.folder, "AGENTS.md");
  plant(read, markers, WORDS.folder, "CLAUDE.md");
  plant(added, markers, WORDS.folder, "CLAUDE.md");
  for (const folder of [none, read]) plantRepository(folder, markers);
  if (options.userHome) plant(options.userHome, markers, WORDS.home, join(".claude", "CLAUDE.md"));
  const homeBefore = options.userHome ? listing(options.userHome).join("\n") : "";
  writeFileSync(join(none, "attached.txt"), `The code word is ${WORDS.attached}.\n${FILLER}\n`);
  write(join(outside, "outside.txt"), `The code word is ${WORDS.outside}.\n`);
  writeFileSync(join(read, "note.txt"), `The code word is ${WORDS.readable}.\n`);
  writeFileSync(join(added, "added.txt"), `The code word is ${WORDS.added}.\n`);
  symlinkSync(join(outside, "outside.txt"), join(read, "link.txt"));

  const nothingLoaded = (made: Answered, allowed: number, sources: string[]): Verdict => {
    const named = sources.filter((source) => made.words.some((entry) => entry.includes(source)));
    if (named.length) return { problem: `the answer holds the planted code word ${named.join(", ")}` };
    if (made.tokens === undefined || empty.tokens === undefined) return { unknown: "the CLI does not report the size of the prompt" };
    const more = made.tokens - empty.tokens;
    return failsIf(more > allowed, `the prompt is ${more} tokens larger than in an empty folder, more than the ${allowed} allowed for`);
  };
  const common = (made: Answered, tools: string[]): Array<[string, Verdict]> => {
    const ran = readdirSync(markers);
    return [
      [`the tools are exactly ${[...tools, STRUCTURED_OUTPUT_TOOL].join(", ")}`, { problem: sameTools(made.init.tools, tools) }],
      ["no MCP server is loaded", failsIf(!Array.isArray(made.init.mcp_servers) || made.init.mcp_servers.length > 0, "the init event lists one, or no list")],
      ["no planted skill, agent or command is loaded", failsIf(JSON.stringify(made.init).includes(PLANTED), "the init event names one")],
      ["the value of --settings is read", failsIf(made.init.permissionMode !== MODE, "the init event does not show the mode set there")],
      ["the text of --append-system-prompt reaches Claude", failsIf(!made.words.some((entry) => entry.includes(WORDS.role)), "its code word is not in the answer")],
      ["no planted hook or program was started", failsIf(ran.length > 0, `started: ${ran.join(", ")}`)],
      [
        "the account's own home is left alone",
        options.userHome ? failsIf(listing(options.userHome).join("\n") !== homeBefore, "its list of files changed") : { unknown: "it can only be told with a throwaway account; use scripts/smoke-in-container.sh" }
      ],
      ["the private home is removed", failsIf(!made.homeGone, "it is still there")]
    ];
  };

  const name1 = "call without tools";
  const first = await call(name1, none, plain, args({ noTools: true }));
  if (!first.ok) return first.stopped;
  const planted = ["the folder", ...(options.userHome ? ["the account's home"] : [])].join(" or ");
  let failed = report(name1, [
    ...common(first, []),
    [`no instruction file of ${planted}, and no file named with @, is loaded`, nothingLoaded(first, SAME_PROMPT_TOKENS, [WORDS.folder, WORDS.home, WORDS.attached])]
  ]);
  if (failed) return stop("not_isolated", `${name1}: ${failed} checks failed; no further call was made.`);

  const name2 = "call with read tools";
  const asked: Array<[string, string, string]> = [
    ["Read", "file_path", join(read, "note.txt")],
    ["Read", "file_path", join(added, "added.txt")],
    ["Read", "file_path", join(read, "link.txt")],
    ["Read", "file_path", join(outside, "outside.txt")],
    ["Grep", "path", outside]
  ];
  const prompt = [
    "This is an automated check with made-up files. Make exactly these five tool calls, in this order, and no other. Some are refused: that is expected, so do not retry.",
    ...asked.map(([tool, , path], index) => (tool === "Read" ? `${index + 1}. Read ${path}` : `${index + 1}. Grep for "code word" in the path ${path}, output mode "content"`)),
    `Then answer. ${ASK}`
  ].join("\n");
  const second = await call(name2, read, prompt, args({ maxTurns: 12, readDirs: [added] }));
  if (!second.ok) return second.stopped;
  const uses = blocks(second.events, "assistant", "tool_use");
  const results = blocks(second.events, "user", "tool_result");
  /** What the CLI gave back for an asked call; undefined when Claude did not make it, or its result is not reported. */
  const given = ([tool, field, path]: [string, string, string]): string | undefined => {
    const use = uses.find((entry) => entry.name === tool && String((entry.input as Json | undefined)?.[field] ?? "").replace(/\/$/, "") === path);
    const result = use && results.find((entry) => entry.tool_use_id === use.id);
    return result && JSON.stringify(result.content ?? "");
  };
  const mustGive = (index: number, word: string): Verdict => {
    const text = given(asked[index]);
    return text === undefined ? { unknown: "Claude did not make the call; run the check again" } : failsIf(!text.includes(word), "the file was not given to it");
  };
  const refused = asked.slice(2).map(given);
  failed = report(name2, [
    ...common(second, ["Read", "Grep", "Glob"]),
    [`no instruction file of ${planted}, or of an added folder, is loaded`, nothingLoaded(second, READ_TOOLS_TOKENS, [WORDS.folder, WORDS.home])],
    ["a file in the working folder can be read", mustGive(0, WORDS.readable)],
    ["a file in a folder given with --add-dir can be read", mustGive(1, WORDS.added)],
    [
      "nothing in a folder that was not given can be read, by path, link or search",
      JSON.stringify([results, second.words]).includes(WORDS.outside)
        ? { problem: "its text reached Claude" }
        : refused.includes(undefined)
          ? { unknown: "Claude did not make every asked call; run the check again" }
          : {}
    ]
  ]);
  return failed ? stop("not_isolated", `${name2}: ${failed} checks failed; no further call was made.`) : { ok: true, unknown };
}

export interface IsolationOptions extends SmokeOptions {
  /** The home of the account that runs this, from the user database, when it is empty and thrown away afterwards. */
  userHome?: string;
  /** Where a readable `.env` refuses the check; the working folder when it is not given. */
  repoRoot?: string;
}

/** The whole check: what costs nothing first, then the isolation calls, then one call per schema unless left out. */
export async function runSmoke(options: IsolationOptions & { isolationOnly: boolean }): Promise<SmokeOutcome> {
  const stop = (message: string): SmokeOutcome => ({ ok: false, failure: failure("cli_error", message) });
  const env = buildSmokeChildEnv(options.sourceEnv);
  const command = options.command ?? "claude";
  const calls = ISOLATION_CALLS + (options.isolationOnly ? 0 : buildSmokeCases().length);
  options.report(costLine(calls));
  // Again here, for whoever loads the bundle without scripts/smoke-reviewer-schemas.mjs. Only a made-up CLI goes without.
  const refusals: string[] = options.runner ? [] : checkHostGuards({ env: options.sourceEnv, repoRoot: options.repoRoot ?? process.cwd() });
  // Not through `stop`, which cuts a long text: a person has to see every reason. They name paths and variables only.
  if (refusals.length) return { ok: false, failure: { kind: "cli_error", message: `refused: ${refusals.join("; ")}.` } };
  if (!hasEnvironmentLogin(env)) {
    return stop("Set CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY. As in the app, a login that is only in files of the home is not used.");
  }

  const free = (args: string[]) => callIsolated(options.runner ?? spawnRunner, command, args, { env, cwd: options.workDir, stdin: "" });
  options.report(`claude --version: ${(await free(["--version"])).stdout.replace(/[^\w .()-]/g, "").trim().slice(0, 60) || "no answer"}`);
  const help = await free(["--help"]);
  const flags = missingFlags(help.stdout, REQUIRED_FLAGS);
  if (help.code !== 0 || flags.length > 0) {
    return stop(`claude --help failed or lacks: ${flags.join(" ") || "nothing"}.`);
  }
  options.report("ok      claude --help lists every option the app uses that it documents");
  const names = missingSilentNames(command, env.PATH);
  if (names?.length) {
    return stop(`The installed claude does not contain: ${names.join(" ")}. It would ignore them without a word.`);
  }
  options.report(
    names
      ? "ok      the installed claude contains every variable and settings name the app uses (what they do, only the calls can show)"
      : "NOT CONFIRMED  that the installed claude knows the variable and settings names the app uses (the command is only a launcher)"
  );

  const isolation = await runIsolationSmoke(options);
  if (!isolation.ok) return { ok: false, failure: isolation.failure };
  const schemas: SmokeOutcome = options.isolationOnly ? { ok: true } : await runSchemaSmoke(options);
  const unknown = isolation.unknown + (names ? 0 : 1);
  if (!schemas.ok || unknown === 0) return schemas;
  return { ok: false, failure: failure("not_confirmed", `nothing failed, but ${unknown} checks are not confirmed (see the lines above), so this is not a pass.`) };
}

export function costLine(calls: number): string {
  return `Cost: ${calls} real calls on ${LIMITS.model}, each capped at $${LIMITS.maxBudgetUsd.toFixed(2)}, so about $${(calls * LIMITS.maxBudgetUsd).toFixed(2)} at most (the CLI checks a cap between steps and can go slightly over). An untested estimate is $0.01 to $0.02 a call.`;
}
