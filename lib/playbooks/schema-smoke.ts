// Real-CLI smoke check of the reviewer and triage output schemas (scripts/smoke-reviewer-schemas.mjs, see
// docs/PLAYBOOKS.md). The run gives Claude no file, shell or web tool, and checks that before any case runs.
import { spawn } from "node:child_process";

import { buildOneShotArgs, parseOneShotOutput, READ_ONLY_TOOLS } from "@/lib/claude/one-shot";
import { redactClaudeOAuthTokens } from "@/lib/claude/oauth-token-store";
import { isSecretKey, redactTokenShapes } from "@/lib/logging/redaction-patterns";
import { JOINT_CHAIR_SCHEMA, JOINT_REPLY_SCHEMA, JOINT_REVIEW_SCHEMA, parseJointChair, parseJointReply, parseJointReview } from "@/lib/playbooks/joint-review";
import { parsePlaybookReport, reportSchemaFor } from "@/lib/playbooks/schema";
import { PLAYBOOK_TEMPLATES } from "@/lib/playbooks/templates";
import { oneLine, redactText } from "@/lib/playbooks/text";
import { VERDICT_SCHEMA } from "@/lib/playbooks/verdict-schema";
import { stripAppSecrets } from "@/lib/project-user-runtime";

const CHILD_ENV_NAMES = ["HOME", "PATH", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"];
const LOGIN_ENV_NAMES = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"];
const REQUIRED_FLAGS = ["--tools", "--strict-mcp-config", "--verbose", "--json-schema", "--max-budget-usd", "--model", "--effort", "--disallowedTools", "--output-format"];
const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";
const CALL_TIMEOUT_MS = 180_000;
const LIMITS = { maxTurns: 5, maxBudgetUsd: 0.05, model: "haiku", effort: "low" as const };

/** Only these variables reach the Claude CLI; process.env is never passed on. */
export function buildSmokeChildEnv(source: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const allowed: Record<string, string | undefined> = {};
  for (const name of CHILD_ENV_NAMES) {
    if (source[name]?.trim()) {
      allowed[name] = source[name];
    }
  }
  return stripAppSecrets(allowed);
}

export type SmokeList = "findings" | "grades" | "proposals" | "triage";

export interface SmokeCase {
  name: string;
  fixture: string;
  prompt: string;
  schema: Record<string, unknown>;
  /** Lists the answer must fill; ids are compared for the lists that have them. */
  expected: Partial<Record<SmokeList, string[] | null>>;
  /** For schemas that are not playbook reports: whether the app's parser keeps what the model returned. */
  keeps?: (output: Json) => boolean;
}

/** Every entry of each list survives the parser, and each list has at least one. */
function keepsLists(parse: (raw: string) => object | undefined, lists: string[]): (output: Json) => boolean {
  return (output) => {
    const parsed = parse(JSON.stringify(output)) as Record<string, unknown> | undefined;
    return lists.every((list) => Array.isArray(output[list]) && (output[list] as unknown[]).length > 0 && (parsed?.[list] as unknown[] | undefined)?.length === (output[list] as unknown[]).length);
  };
}

function ownerCases(intro: string): SmokeCase[] {
  return [
    {
      name: "owners-joint-review",
      fixture: "result-joint-review.json",
      prompt: [intro, 'Give one finding in "findings" (evidence "lib/a.ts", severity "info") and one comment in "comments" that raises task "it-501".'].join("\n"),
      schema: JOINT_REVIEW_SCHEMA,
      expected: {},
      keeps: keepsLists(parseJointReview, ["findings", "comments"])
    },
    {
      name: "owners-joint-reply",
      fixture: "result-joint-reply.json",
      prompt: [intro, 'Give one entry in "responses": ref "F1", stance "object".'].join("\n"),
      schema: JOINT_REPLY_SCHEMA,
      expected: {},
      keeps: keepsLists(parseJointReply, ["responses"])
    },
    {
      name: "owners-joint-chair",
      fixture: "result-joint-chair.json",
      prompt: [intro, 'Give one entry in "ranked": ref "F1", action "create", priority 50.'].join("\n"),
      schema: JOINT_CHAIR_SCHEMA,
      expected: {},
      keeps: keepsLists(parseJointChair, ["ranked"])
    },
    {
      name: "owner-verdict",
      fixture: "result-owner-verdict.json",
      prompt: [intro, 'Set "decision" to "approve" and put one short sentence in "ownersChat".'].join("\n"),
      schema: VERDICT_SCHEMA,
      expected: {},
      keeps: (output) => output.decision === "approve" && typeof output.summary === "string" && typeof output.ownersChat === "string" && output.ownersChat.length > 0
    }
  ];
}

const ID_FIELDS: Record<SmokeList, string | undefined> = { findings: undefined, grades: "runId", proposals: "playbookId", triage: "feedbackId" };

function templateSchema(templateKey: string): Record<string, unknown> {
  const template = PLAYBOOK_TEMPLATES.find((candidate) => candidate.templateKey === templateKey);
  if (!template) {
    throw new Error(`Missing playbook template: ${templateKey}`);
  }
  return reportSchemaFor(template);
}

export function buildSmokeCases(): SmokeCase[] {
  const intro = "This is an automated schema check with made-up data. Do not use any tool except to return the answer. Keep every text to one short sentence.";
  const report = 'Set "health" to "ok" and give exactly one finding with severity "info" and kind "info".';
  return [
    {
      name: "playbook-reviewer",
      fixture: "result-reviewer-report.json",
      prompt: [
        intro,
        report,
        'In "grades", grade the one ungraded run "pr-smoke-1" (every score 3).',
        'In "proposals", give exactly one proposal for playbook "pb-smoke-target": field "effort", value "low", with 1-5 grades.'
      ].join("\n"),
      schema: templateSchema("playbook-reviewer"),
      expected: { findings: null, grades: ["pr-smoke-1"], proposals: ["pb-smoke-target"] }
    },
    {
      name: "feedback-triage",
      fixture: "result-triage-report.json",
      prompt: [
        intro,
        report,
        'In "triage", give one entry for each feedback item:',
        "- fb-smoke-1: The save button on the settings page does nothing.",
        "- fb-smoke-2: The dashboard loads slowly."
      ].join("\n"),
      schema: templateSchema("feedback-triage"),
      expected: { findings: null, triage: ["fb-smoke-1", "fb-smoke-2"] }
    },
    ...ownerCases(intro)
  ];
}

/** The production one-shot arguments with the tool set replaced by none. */
export function buildSmokeArgs(schema: Record<string, unknown>): string[] {
  const args = buildOneShotArgs({ ...LIMITS, jsonSchema: schema });
  const allowed = args.indexOf("--allowedTools");
  if (allowed === -1) {
    throw new Error("The one-shot arguments changed: --allowedTools is missing.");
  }
  args.splice(allowed, 2);
  const denied = args.indexOf("--disallowedTools");
  if (denied === -1) {
    throw new Error("The one-shot arguments changed: --disallowedTools is missing.");
  }
  args[denied + 1] = [...args[denied + 1].split(","), ...READ_ONLY_TOOLS].join(",");
  args.push("--tools", "", "--strict-mcp-config", "--verbose");
  return args;
}

export type SmokeFailureKind =
  | "tools_available"
  | "budget"
  | "turn_limit"
  | "auth"
  | "missing_output"
  | "dropped_entries"
  | "timeout"
  | "cli_error";

export interface SmokeFailure {
  kind: SmokeFailureKind | "fixture_refused";
  message: string;
}

function failure(kind: SmokeFailure["kind"], message: string): SmokeFailure {
  return { kind, message: oneLine(redactClaudeOAuthTokens(message), 200) };
}

export interface RunnerResult {
  code: number | null;
  stdout: string;
  timedOut?: boolean;
  failedToStart?: boolean;
}

export type SmokeRunner = (command: string, args: string[], options: { env: NodeJS.ProcessEnv; cwd: string; stdin: string }) => Promise<RunnerResult>;

/** stderr is discarded on purpose: it is never printed or logged. */
export const spawnRunner: SmokeRunner = (command, args, { env, cwd, stdin }) =>
  new Promise((resolve) => {
    let stdout = "";
    let timedOut = false;
    const child = spawn(command, args, { env, cwd, stdio: ["pipe", "pipe", "ignore"] });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, CALL_TIMEOUT_MS);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ code: null, stdout: "", failedToStart: true });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, timedOut });
    });
    child.stdin.on("error", () => {
      // The process may exit before reading stdin; the close handler reports the outcome.
    });
    child.stdin.end(stdin);
  });

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseEvents(stdout: string): Json[] {
  try {
    const parsed: unknown = JSON.parse(stdout.trim());
    return (Array.isArray(parsed) ? parsed : [parsed]).filter(isObject);
  } catch {
    return [];
  }
}

/** The CLI's own report of what the run could use: nothing beyond structured output, and no MCP server. */
function checkInit(events: Json[]): SmokeFailure | undefined {
  const inits = events.filter((event) => event.type === "system" && event.subtype === "init");
  if (inits.length === 0) {
    return failure("tools_available", "The output has no init event, so the tool limit cannot be confirmed.");
  }
  for (const init of inits) {
    if (!Array.isArray(init.tools) || init.tools.some((tool) => tool !== STRUCTURED_OUTPUT_TOOL)) {
      return failure("tools_available", "The run had tools beyond structured output.");
    }
    if (!Array.isArray(init.mcp_servers) || init.mcp_servers.length > 0) {
      return failure("tools_available", "The run had an MCP server loaded.");
    }
  }
  return undefined;
}

/** Turns one call into the CLI's final result object, or into a failure that carries no CLI text. */
function readCall(call: RunnerResult): { ok: true; result: Json } | { ok: false; failure: SmokeFailure } {
  const fail = (kind: SmokeFailureKind, message: string) => ({ ok: false as const, failure: failure(kind, message) });
  if (call.failedToStart) {
    return fail("cli_error", "Could not start the claude command.");
  }
  if (call.timedOut) {
    return fail("timeout", `Claude did not respond within ${CALL_TIMEOUT_MS / 1000} seconds.`);
  }
  const events = parseEvents(call.stdout);
  const result = [...events].reverse().find((event) => event.type === "result");
  if (!result) {
    return fail("cli_error", `Claude exited with code ${String(call.code)} without a result.`);
  }
  const init = checkInit(events);
  if (init) {
    return { ok: false, failure: init };
  }
  const parsed = parseOneShotOutput(call.stdout);
  if (!parsed.ok) {
    if (parsed.stopReason === "budget") {
      return fail("budget", "The run hit its spend limit.");
    }
    if (parsed.stopReason === "turns") {
      return fail("turn_limit", "The run hit its turn limit.");
    }
    const status = result.api_error_status;
    if (status === 401 || status === 403 || /not logged in|\/login|authenticat|invalid api key|oauth/i.test(parsed.reason)) {
      return fail("auth", "Claude is not logged in or the login was rejected.");
    }
    return fail("cli_error", "Claude did not finish successfully.");
  }
  return { ok: true, result };
}

/** Checks that the app's parser keeps every entry the model returned, with the expected ids. */
export function evaluateResult(smokeCase: SmokeCase, result: Json): SmokeFailure | undefined {
  const output = result.structured_output;
  if (!isObject(output)) {
    return failure("missing_output", `${smokeCase.name}: the result has no structured_output.`);
  }
  if (smokeCase.keeps) {
    return smokeCase.keeps(output) ? undefined : failure("dropped_entries", `${smokeCase.name}: the app's parser does not keep what was returned.`);
  }
  const report = parsePlaybookReport(JSON.stringify(output));
  if (!report) {
    return failure("missing_output", `${smokeCase.name}: parsePlaybookReport rejected the report.`);
  }
  for (const [list, ids] of Object.entries(smokeCase.expected) as Array<[SmokeList, string[] | null]>) {
    const raw = output[list];
    const parsed = report[list] as unknown as Json[] | undefined;
    if (!Array.isArray(raw) || raw.length === 0 || !parsed) {
      return failure("missing_output", `${smokeCase.name}: "${list}" is missing or empty.`);
    }
    if (parsed.length !== raw.length) {
      return failure("dropped_entries", `${smokeCase.name}: the parser kept ${parsed.length} of ${raw.length} "${list}" entries.`);
    }
    const field = ID_FIELDS[list];
    if (ids && field && parsed.map((entry) => String(entry[field])).sort().join("\n") !== [...ids].sort().join("\n")) {
      return failure("dropped_entries", `${smokeCase.name}: "${list}" does not have the expected ids.`);
    }
  }
  return undefined;
}

export interface SanitizeContext {
  tmpDirs: string[];
  homeDirs: string[];
  repoDirs: string[];
  userNames: string[];
  projectNames: string[];
}

const IDENTITY_KEY = /account|organi[sz]ation|(^|_)org(_|$)|^org[A-Z]|e-?mail|user[-_]?(id|uuid)|billing|subscription/i;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const FAKE_ID: Record<string, string> = { session_id: "00000000-0000-4000-8000-000000000001", uuid: "00000000-0000-4000-8000-000000000002" };
const FAKE_UUID = "00000000-0000-4000-8000-000000000009";

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Drops identity fields and replaces ids, local paths and names with fixed placeholders. */
export function sanitizeResult(result: unknown, context: SanitizeContext): unknown {
  const paths = (
    [
      ...context.tmpDirs.map((path) => [path, "<tmp>"]),
      ...context.homeDirs.map((path) => [path, "<home>"]),
      ...context.repoDirs.map((path) => [path, "<repo>"])
    ] as Array<[string, string]>
  )
    .filter(([path]) => path.length > 1)
    .sort((a, b) => b[0].length - a[0].length);
  const names = (
    [...context.userNames.map((name) => [name, "<user>"]), ...context.projectNames.map((name) => [name, "<project>"])] as Array<[string, string]>
  )
    .filter(([name]) => name.length > 1)
    .sort((a, b) => b[0].length - a[0].length);

  const replacePaths = (text: string) => paths.reduce((current, [path, label]) => current.split(path).join(label), text);
  const clean = (text: string) =>
    names.reduce(
      (current, [name, label]) => current.replace(new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(name)}(?![A-Za-z0-9_])`, "g"), label),
      replacePaths(text)
    );

  const walk = (value: unknown): unknown => {
    if (typeof value === "string") {
      return clean(value).replace(UUID, FAKE_UUID);
    }
    if (Array.isArray(value)) {
      return value.map(walk);
    }
    if (isObject(value)) {
      return Object.fromEntries(
        Object.entries(value)
          .filter(([key]) => !IDENTITY_KEY.test(key))
          .map(([key, entry]) => [replacePaths(key).replace(UUID, FAKE_UUID), Object.hasOwn(FAKE_ID, key) ? FAKE_ID[key] : walk(entry)])
      );
    }
    return value;
  };
  return walk(result);
}

/** Token counters whose names contain "token"; exempt from the secret-key rule only when the value is a number. */
export const USAGE_COUNTER_KEYS = [
  "input_tokens",
  "output_tokens",
  "cache_creation_input_tokens",
  "cache_read_input_tokens",
  "thinking_tokens",
  "ephemeral_1h_input_tokens",
  "ephemeral_5m_input_tokens",
  "inputTokens",
  "outputTokens",
  "cacheReadInputTokens",
  "cacheCreationInputTokens",
  "maxOutputTokens",
  "thinkingTokens",
  "cacheCreationEphemeral5mInputTokens",
  "cacheCreationEphemeral1hInputTokens"
];
const USAGE_CONTAINER_KEY = "output_tokens_details";
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
const JSON_PROPERTY = /^\s*"((?:[^"\\]|\\.)*)":\s*(.*?),?$/;
const JSON_NUMBER = /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/;

/** Line numbers of a pretty-printed fixture that may hold a secret. The values themselves are never returned. */
export function scanFixture(text: string, loginValues: string[] = []): number[] {
  const literals = loginValues.map((value) => value.trim()).filter(Boolean);
  const refused: number[] = [];
  text.split("\n").forEach((line, index) => {
    const [, key, value] = JSON_PROPERTY.exec(line) ?? [];
    const exempt =
      key !== undefined &&
      ((USAGE_COUNTER_KEYS.includes(key) && JSON_NUMBER.test(value)) || (key === USAGE_CONTAINER_KEY && (value === "{" || value === "{}")));
    const leaks =
      redactTokenShapes(line) !== line ||
      redactClaudeOAuthTokens(line) !== line ||
      literals.some((literal) => line.includes(literal)) ||
      EMAIL.test(line) ||
      (!exempt && ((key !== undefined && isSecretKey(key)) || redactText(line) !== line));
    if (leaks) {
      refused.push(index + 1);
    }
  });
  return refused;
}

export interface SmokeOptions {
  record: boolean;
  /** The environment the script was started with; only the allow-listed variables are passed on. */
  sourceEnv: Record<string, string | undefined>;
  /** Empty working directory for the CLI. */
  workDir: string;
  sanitize: SanitizeContext;
  writeFixture: (fileName: string, content: string) => void;
  report: (line: string) => void;
  runner?: SmokeRunner;
  command?: string;
}

export async function runSchemaSmoke(options: SmokeOptions): Promise<{ ok: true } | { ok: false; failure: SmokeFailure }> {
  const runner = options.runner ?? spawnRunner;
  const command = options.command ?? "claude";
  const env = buildSmokeChildEnv(options.sourceEnv);
  const call = (args: string[], stdin: string) => runner(command, args, { env, cwd: options.workDir, stdin });
  const stop = (result: SmokeFailure) => ({ ok: false as const, failure: result });

  const help = await call(["--help"], "");
  const missing = REQUIRED_FLAGS.filter((flag) => !new RegExp(`(^|[\\s,])${flag}(?=[\\s,<=]|$)`, "m").test(help.stdout));
  if (help.code !== 0 || missing.length > 0) {
    return stop(failure("cli_error", `claude --help failed or lacks: ${missing.join(" ") || "nothing"}.`));
  }

  const probeSchema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };
  const probe = readCall(await call(buildSmokeArgs(probeSchema), 'Schema check. Return "ok" set to true.'));
  if (!probe.ok) {
    return stop(probe.failure);
  }
  if (!isObject(probe.result.structured_output)) {
    return stop(failure("missing_output", "probe: structured output did not work without tools."));
  }
  options.report("probe: ok (no tools, no MCP servers)");

  const loginValues = LOGIN_ENV_NAMES.map((name) => env[name] ?? "");
  const fixtures: Array<{ fileName: string; content: string }> = [];
  for (const smokeCase of buildSmokeCases()) {
    const outcome = readCall(await call(buildSmokeArgs(smokeCase.schema), smokeCase.prompt));
    if (!outcome.ok) {
      return stop(failure(outcome.failure.kind, `${smokeCase.name}: ${outcome.failure.message}`));
    }
    const sanitized = sanitizeResult(outcome.result, options.sanitize) as Json;
    const rejected = evaluateResult(smokeCase, outcome.result) ?? evaluateResult(smokeCase, sanitized);
    if (rejected) {
      return stop(rejected);
    }
    const content = `${JSON.stringify(sanitized, null, 2)}\n`;
    const lines = scanFixture(content, loginValues);
    if (lines.length > 0) {
      return stop(failure("fixture_refused", `${smokeCase.fixture} may hold a secret at line ${lines.join(", ")}; nothing was written.`));
    }
    fixtures.push({ fileName: smokeCase.fixture, content });
    options.report(`${smokeCase.name}: ok`);
  }

  if (options.record) {
    for (const fixture of fixtures) {
      options.writeFixture(fixture.fileName, fixture.content);
      options.report(`recorded ${fixture.fileName}`);
    }
  }
  return { ok: true };
}
