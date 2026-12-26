import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { parseOneShotOutput } from "@/lib/claude/one-shot";
import { parsePlaybookReport, reportSchemaFor } from "@/lib/playbooks/schema";
import {
  buildSmokeArgs,
  buildSmokeCases,
  buildSmokeChildEnv,
  evaluateResult,
  runSchemaSmoke,
  sanitizeResult,
  scanFixture,
  USAGE_COUNTER_KEYS,
  type RunnerResult,
  type SmokeRunner
} from "@/lib/playbooks/schema-smoke";
import { PLAYBOOK_TEMPLATES } from "@/lib/playbooks/templates";
// @ts-expect-error -- plain JavaScript on purpose: the script runs it before any app code can be loaded.
import { checkHostGuards, SECRET_ENV_NAMES } from "../scripts/smoke-guards.mjs";

const ROOT = process.cwd();
const FIXTURES = join(ROOT, "tests", "fixtures", "claude-cli");
const [REVIEWER, TRIAGE] = buildSmokeCases();

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "rf-smoke-test-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const fsError = (code: string) => {
  throw Object.assign(new Error(code), { code });
};

/** A host where every guarded path is closed to the user, except those named in `open`. */
function host(open: Record<string, "allow" | string> = {}) {
  const access = (kind: string) => (path: string) => {
    const state = open[`${kind} ${path}`];
    if (state !== "allow") {
      fsError(state ?? "EACCES");
    }
  };
  return {
    env: {} as Record<string, string | undefined>,
    repoRoot: "/work/repo",
    getuid: () => 20001,
    geteuid: () => 20001,
    fs: { list: access("list"), traverse: access("traverse"), open: access("open") }
  };
}

describe("smoke guards", () => {
  it("lets a project user pass when paths are missing or closed", () => {
    expect(checkHostGuards(host({ "list /run/secrets": "ENOENT", "open /work/repo/.env": "ENOENT" }))).toEqual([]);
  });

  it("refuses root and an unknown user id", () => {
    expect(checkHostGuards({ ...host(), getuid: () => 0 })).toEqual(["the real user is root"]);
    expect(checkHostGuards({ ...host(), geteuid: () => 0 })).toEqual(["the effective user is root"]);
    const unknown = () => {
      throw new Error("no uid");
    };
    expect(checkHostGuards({ ...host(), getuid: unknown })).toEqual(["the real user id cannot be determined"]);
  });

  it.each([
    "list /srv/recursive-factory/data",
    "traverse /srv/recursive-factory/data",
    "list /srv/recursive-factory/logs",
    "traverse /srv/recursive-factory/logs",
    "list /run/secrets",
    "open /work/repo/.env",
    "open /proc/1/environ"
  ])("refuses when allowed to %s", (access) => {
    const reasons = checkHostGuards(host({ [access]: "allow" }));
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain(access.split(" ")[1]);
  });

  it("refuses on an unexpected check error", () => {
    expect(checkHostGuards(host({ "list /srv/recursive-factory/data": "EIO" }))).toEqual(["could not check /srv/recursive-factory/data (EIO)"]);
  });

  it("refuses each app secret in the environment without naming its value", () => {
    for (const name of ["SESSION_SECRET", "APP_ENCRYPTION_KEY", "GITHUB_CLIENT_SECRET", "GITHUB_TOKEN", "GH_TOKEN"]) {
      expect(SECRET_ENV_NAMES).toContain(name);
      const reasons = checkHostGuards({ ...host(), env: { [name]: "sentinel-value" } });
      expect(reasons).toEqual([`the environment variable ${name} is set`]);
      expect(checkHostGuards({ ...host(), env: { [name]: "  " } })).toEqual([]);
    }
  });
});

describe("smoke child environment and arguments", () => {
  it("passes on only the allow-listed variables", () => {
    const env = buildSmokeChildEnv({
      HOME: "/home/x",
      PATH: "/bin",
      CLAUDE_CODE_OAUTH_TOKEN: "login",
      ANTHROPIC_API_KEY: " ",
      SESSION_SECRET: "s",
      APP_ENCRYPTION_KEY: "k",
      GITHUB_TOKEN: "g",
      GH_TOKEN: "g",
      RF_DB_PATH: "/db",
      npm_config_cache: "/c",
      NODE_ENV: "production",
      UNRELATED: "u"
    });
    expect(env).toEqual({ HOME: "/home/x", PATH: "/bin", CLAUDE_CODE_OAUTH_TOKEN: "login" });
  });

  it("gives Claude no tools and no permission bypass", () => {
    const args = buildSmokeArgs(REVIEWER.schema);
    expect(args).toEqual([
      "-p",
      "--output-format",
      "json",
      "--max-turns",
      "5",
      "--disallowedTools",
      "Bash,Edit,Write,MultiEdit,NotebookEdit,WebFetch,WebSearch,Read,Grep,Glob",
      "--json-schema",
      JSON.stringify(REVIEWER.schema),
      "--max-budget-usd",
      "0.05",
      "--model",
      "haiku",
      "--effort",
      "low",
      "--tools",
      "",
      "--strict-mcp-config",
      "--verbose"
    ]);
  });

  it("uses the schemas of the seeded templates", () => {
    const schemaOf = (key: string) => reportSchemaFor(PLAYBOOK_TEMPLATES.find((template) => template.templateKey === key)!);
    expect(REVIEWER.schema).toEqual(schemaOf("playbook-reviewer"));
    expect(TRIAGE.schema).toEqual(schemaOf("feedback-triage"));
  });
});

const HELP = [
  "--allowedTools <tools...>",
  "--disallowedTools, --disallowed-tools <tools...>",
  "--tools <tools...>",
  "--strict-mcp-config  x",
  "--verbose  x",
  "--json-schema <schema>",
  "--max-budget-usd <amount>",
  "--model <model>",
  "--effort <level>",
  "--output-format <format>"
].join("\n");

const BASE = { summary: "Checked.", health: "ok", findings: [{ severity: "info", title: "t", detail: "d", recommendation: "r", kind: "info" }] };
const GRADE = { runId: "pr-smoke-1", groundedness: 3, actionability: 3, signalToNoise: 3, completeness: 3, costEfficiency: 3, overall: 3, justification: "ok" };
const PROPOSAL = { playbookId: "pb-smoke-target", field: "effort", value: "low", rationale: "r", impact: 1, evidence: 1, risk: 1, effort: 1 };
const REVIEWER_OUTPUT = { ...BASE, grades: [GRADE], proposals: [PROPOSAL] };
const TRIAGE_OUTPUT = { ...BASE, triage: ["fb-smoke-1", "fb-smoke-2"].map((feedbackId) => ({ feedbackId, theme: "t", concerns: "c" })) };

const OWNER_OUTPUTS = [
  { summary: "s", findings: [{ title: "t", why: "w", evidence: ["lib/a.ts"], severity: "info", priority: 50, size: "small" }], comments: [{ taskId: "it-501", action: "raise", reason: "r" }] },
  { summary: "s", responses: [{ ref: "F1", stance: "object", reason: "r" }] },
  { summary: "s", ranked: [{ ref: "F1", action: "create", reason: "r", priority: 50 }] },
  { decision: "approve", summary: "s", ownersChat: "c" }
];

const INIT = { type: "system", subtype: "init", tools: ["StructuredOutput"], mcp_servers: [] as unknown[] };

function cli(output: unknown, result: Record<string, unknown> = {}, init: unknown = INIT): RunnerResult {
  const event = { type: "result", subtype: "success", is_error: false, result: "RAW-SENTINEL", structured_output: output, ...result };
  return { code: 0, stdout: JSON.stringify(init ? [init, event] : [event]) };
}

/** Answers --help, then the probe, reviewer, triage and owner calls. */
function fakeRunner(overrides: { help?: string; probe?: RunnerResult; reviewer?: RunnerResult; triage?: RunnerResult } = {}) {
  const calls: Array<{ args: string[]; cwd: string; env: NodeJS.ProcessEnv }> = [];
  const answers = [
    { code: 0, stdout: overrides.help ?? HELP },
    overrides.probe ?? cli({ ok: true }),
    overrides.reviewer ?? cli(REVIEWER_OUTPUT),
    overrides.triage ?? cli(TRIAGE_OUTPUT),
    ...OWNER_OUTPUTS.map((output) => cli(output))
  ];
  const runner: SmokeRunner = async (_command, args, { cwd, env }) => {
    calls.push({ args, cwd, env });
    return answers[calls.length - 1];
  };
  return { runner, calls };
}

async function smoke(overrides: Parameters<typeof fakeRunner>[0] = {}, record = true) {
  const { runner, calls } = fakeRunner(overrides);
  const written: Record<string, string> = {};
  const lines: string[] = [];
  const outcome = await runSchemaSmoke({
    record,
    sourceEnv: { PATH: "/bin", CLAUDE_CODE_OAUTH_TOKEN: "login-value", RF_DB_PATH: "/db" },
    workDir: "/tmp/work",
    sanitize: { tmpDirs: [], homeDirs: [], repoDirs: [], userNames: [], projectNames: [] },
    writeFixture: (name, content) => {
      written[name] = content;
    },
    report: (line) => lines.push(line),
    runner
  });
  return { outcome, calls, written, lines };
}

describe("smoke run", () => {
  it("passes and records every fixture", async () => {
    const { outcome, calls, written } = await smoke();
    expect(outcome).toEqual({ ok: true });
    expect(calls.map((call) => call.args)).toEqual([
      ["--help"],
      buildSmokeArgs({ type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] }),
      buildSmokeArgs(REVIEWER.schema),
      buildSmokeArgs(TRIAGE.schema),
      ...buildSmokeCases().slice(2).map((smokeCase) => buildSmokeArgs(smokeCase.schema))
    ]);
    expect(calls[2].env).toEqual({ PATH: "/bin", CLAUDE_CODE_OAUTH_TOKEN: "login-value" });
    expect(Object.keys(written)).toEqual(buildSmokeCases().map((smokeCase) => smokeCase.fixture));
    expect(written[REVIEWER.fixture]).not.toContain('"init"');
  });

  it("writes nothing without --record", async () => {
    const { outcome, written } = await smoke({}, false);
    expect(outcome.ok).toBe(true);
    expect(written).toEqual({});
  });

  it("makes no call with a schema when help lacks a flag", async () => {
    const { outcome, calls } = await smoke({ help: HELP.replace("--tools <tools...>", "") });
    expect(outcome.ok).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["no init event", null],
    ["a Read tool", { ...INIT, tools: ["StructuredOutput", "Read"] }],
    ["an MCP server", { ...INIT, mcp_servers: [{ name: "x" }] }]
  ])("runs no case when the probe shows %s", async (_label, init) => {
    const { outcome, calls, written } = await smoke({ probe: cli({ ok: true }, {}, init) });
    expect(outcome).toMatchObject({ ok: false, failure: { kind: "tools_available" } });
    expect(calls).toHaveLength(2);
    expect(written).toEqual({});
  });

  it("applies the tool check to each case", async () => {
    const { outcome, written } = await smoke({ triage: cli(TRIAGE_OUTPUT, {}, { ...INIT, tools: ["Glob"] }) });
    expect(outcome).toMatchObject({ ok: false, failure: { kind: "tools_available" } });
    expect(written).toEqual({});
  });

  it.each([
    ["missing_output", cli(undefined)],
    ["missing_output", cli({ ...BASE, grades: [], proposals: [PROPOSAL] })],
    ["dropped_entries", cli({ ...REVIEWER_OUTPUT, proposals: [{ ...PROPOSAL, field: "nope" }, PROPOSAL] })],
    ["dropped_entries", cli({ ...REVIEWER_OUTPUT, grades: [{ ...GRADE, runId: "RAW-SENTINEL" }] })],
    ["budget", cli(undefined, { subtype: "error_max_budget_usd", is_error: true })],
    ["turn_limit", cli(undefined, { subtype: "error_max_turns", is_error: true })],
    ["auth", cli(undefined, { is_error: true, result: "Not logged in · Please run /login RAW-SENTINEL" })],
    ["cli_error", cli(undefined, { is_error: true })],
    ["cli_error", { code: 1, stdout: "RAW-SENTINEL" }],
    ["timeout", { code: null, stdout: "RAW-SENTINEL", timedOut: true }]
  ])("reports %s without CLI output and records nothing", async (kind, reviewer) => {
    const { outcome, written, lines } = await smoke({ reviewer });
    expect(outcome).toMatchObject({ ok: false, failure: { kind } });
    expect(JSON.stringify([outcome, lines])).not.toContain("RAW-SENTINEL");
    expect(written).toEqual({});
  });

  it("fails an owner case whose entries the parser would drop", () => {
    const review = buildSmokeCases().find((smokeCase) => smokeCase.name === "owners-joint-review")!;
    const bad = { ...OWNER_OUTPUTS[0], comments: [{ taskId: "nope", action: "raise", reason: "r" }] };
    expect(evaluateResult(review, { structured_output: bad })).toMatchObject({ kind: "dropped_entries" });
    expect(evaluateResult(review, { structured_output: OWNER_OUTPUTS[0] })).toBeUndefined();
  });

  it("answers the owner cases with samples that hold every field their schemas require", () => {
    type Schema = { type?: string; required?: string[]; properties?: Record<string, Schema>; items?: Schema; enum?: unknown[] };
    const missing = (schema: Schema, value: unknown, at: string): string[] => {
      if (schema.type === "array") return (value as unknown[]).flatMap((entry, index) => missing(schema.items ?? {}, entry, `${at}[${index}]`));
      if (schema.enum && !schema.enum.includes(value)) return [`${at} is ${String(value)}`];
      if (schema.type !== "object") return [];
      const fields = value as Record<string, unknown>;
      return [...(schema.required ?? []).filter((name) => !(name in fields)).map((name) => `${at}.${name}`), ...Object.entries(fields).flatMap(([name, field]) => missing(schema.properties?.[name] ?? {}, field, `${at}.${name}`))];
    };
    const cases = buildSmokeCases().filter((smokeCase) => ["owners-joint-review", "owners-joint-reply", "owners-joint-chair"].includes(smokeCase.name));
    expect(cases).toHaveLength(3);
    cases.forEach((smokeCase, index) => expect(missing(smokeCase.schema as Schema, OWNER_OUTPUTS[index], smokeCase.name)).toEqual([]));
    expect(cases[0]!.prompt).toContain('severity "info"');
  });

  it("records nothing when a fixture fails the scan", async () => {
    const reviewer = cli(REVIEWER_OUTPUT, { result: "mail someone@example.com" });
    const { outcome, written } = await smoke({ reviewer });
    expect(outcome).toMatchObject({ ok: false, failure: { kind: "fixture_refused" } });
    expect(JSON.stringify(outcome)).not.toContain("someone@");
    expect(written).toEqual({});
  });
});

describe("smoke sanitizer", () => {
  it("replaces paths, names and ids and drops identity fields", () => {
    const sanitized = sanitizeResult(
      {
        session_id: "abc",
        uuid: "def",
        other: "id 123e4567-e89b-42d3-a456-426614174000",
        cwd: "/home/sam/tmp/rf-smoke-1/work and /home/sam/repo and /home/sam/x",
        text: "sam ran acme; sample and acmes stay",
        accountId: "a",
        organization: { name: "o" },
        orgId: "o",
        nested: [{ userEmail: "e", user_id: "u", billingType: "b", subscriptionType: "s", user: 0, originalCwd: "/home/sam/repo" }]
      },
      { tmpDirs: ["/home/sam/tmp/rf-smoke-1"], homeDirs: ["/home/sam"], repoDirs: ["/home/sam/repo"], userNames: ["sam"], projectNames: ["acme"] }
    );
    expect(sanitized).toEqual({
      session_id: "00000000-0000-4000-8000-000000000001",
      uuid: "00000000-0000-4000-8000-000000000002",
      other: "id 00000000-0000-4000-8000-000000000009",
      cwd: "<tmp>/work and <repo> and <home>/x",
      text: "<user> ran <project>; sample and acmes stay",
      nested: [{ user: 0, originalCwd: "<repo>" }]
    });
  });
});

describe("smoke refusal scan", () => {
  const pretty = (value: unknown) => JSON.stringify(value, null, 2);

  it("lists exactly these usage counters as exempt", () => {
    expect(USAGE_COUNTER_KEYS).toEqual([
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
    ]);
    const counters = Object.fromEntries(USAGE_COUNTER_KEYS.map((key) => [key, 12]));
    expect(scanFixture(pretty({ ...counters, output_tokens_details: { thinking_tokens: 1 } }))).toEqual([]);
  });

  it.each([
    { sessionToken: 5 },
    { password: true },
    { apiKey: null },
    { input_tokens: "12" },
    { output_tokens_details: 3 },
    { output_tokens_details: "x" },
    { note: "password=hunter2" }
  ])("refuses %o", (value) => {
    expect(scanFixture(pretty(value))).toEqual([2]);
  });

  it("checks the children of the exempt container", () => {
    expect(scanFixture(pretty({ output_tokens_details: { secret: 1 } }))).toEqual([3]);
  });

  it("refuses token, email and login value shapes on any line", () => {
    const token = `sk-ant-oat01-${"a".repeat(30)}`;
    expect(scanFixture(token)).toEqual([1]);
    expect(scanFixture(`ok\n  "input_tokens": 1, ${token}`)).toEqual([2]);
    expect(scanFixture('  "note": "someone@example.com"')).toEqual([1]);
    expect(scanFixture('  "input_tokens": 98765', ["98765"])).toEqual([1]);
  });

  it("accepts the recorded real CLI results, once identity fields are sanitized", () => {
    for (const name of ["result-ok.json", "result-structured.json", "result-budget-stopped.json"]) {
      expect(scanFixture(readFileSync(join(FIXTURES, name), "utf8")), name).toEqual([]);
    }
  });
});

describe("smoke script", () => {
  it("runs against a fake claude without touching real paths or leaving files", () => {
    const dir = tempDir();
    const [bin, home, tmp] = ["bin", "home", "tmp"].map((name) => join(dir, name));
    [bin, home, tmp].forEach((path) => mkdirSync(path));
    const seen = join(dir, "seen.jsonl");
    const answers = [cli({ ok: true }), cli(REVIEWER_OUTPUT), cli(TRIAGE_OUTPUT), ...OWNER_OUTPUTS.map((output) => cli(output))].map((answer) => answer.stdout);
    writeFileSync(
      join(bin, "claude"),
      `#!${process.execPath}
const { appendFileSync, readFileSync, existsSync } = require("node:fs");
const before = existsSync(${JSON.stringify(seen)}) ? readFileSync(${JSON.stringify(seen)}, "utf8").trim().split("\\n").length : 0;
appendFileSync(${JSON.stringify(seen)}, JSON.stringify(Object.keys(process.env)) + "\\n");
process.stdout.write(process.argv.includes("--help") ? ${JSON.stringify(HELP)} : ${JSON.stringify(answers)}[before - 1]);
`
    );
    chmodSync(join(bin, "claude"), 0o755);

    const env = { PATH: bin, HOME: home, TMPDIR: tmp, RF_DB_PATH: join(dir, "sentinel-db", "app.db"), RF_LOG_DIR: join(dir, "sentinel-logs") };
    const fixtures = () => readdirSync(FIXTURES).map((name) => `${name}:${readFileSync(join(FIXTURES, name), "utf8")}`);
    const before = fixtures();
    const refusals = checkHostGuards({ env, repoRoot: ROOT });
    const run = spawnSync(process.execPath, ["scripts/smoke-reviewer-schemas.mjs"], { cwd: ROOT, env: env as unknown as NodeJS.ProcessEnv, encoding: "utf8", timeout: 60_000 });

    if (refusals.length > 0) {
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("refused:");
      expect(existsSync(seen)).toBe(false);
    } else {
      expect(run.stderr).toBe("");
      expect(run.status).toBe(0);
      const calls = readFileSync(seen, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);
      expect(calls).toHaveLength(8);
      expect(calls.flat().filter((name) => name.startsWith("RF_"))).toEqual([]);
    }
    expect(existsSync(env.RF_LOG_DIR)).toBe(false);
    expect(existsSync(join(dir, "sentinel-db"))).toBe(false);
    expect(readdirSync(tmp)).toEqual([]);
    expect(fixtures()).toEqual(before);
  }, 90_000);
});

describe("smoke check documentation", () => {
  it("says a person runs it and agent sessions must not", () => {
    const docs = readFileSync(join(ROOT, "docs", "PLAYBOOKS.md"), "utf8");
    const section = docs.split("### Checking the schemas against the real CLI")[1].split("\n### ")[0];
    expect(section).toContain("Agent sessions must not run it");
    expect(section).toContain("only to the `claude` child process");
  });
});

describe("recorded smoke fixtures", () => {
  for (const smokeCase of buildSmokeCases()) {
    const path = join(FIXTURES, smokeCase.fixture);
    it.skipIf(!existsSync(path))(`${smokeCase.name} still parses and holds no secret`, () => {
      const text = readFileSync(path, "utf8");
      const parsed = parseOneShotOutput(text);
      expect(parsed.ok).toBe(true);
      expect(parsed.ok && (smokeCase.keeps ? parsed.text : parsePlaybookReport(parsed.text))).toBeTruthy();
      expect(evaluateResult(smokeCase, JSON.parse(text))).toBeUndefined();
      expect(scanFixture(text)).toEqual([]);
    });
  }
});
