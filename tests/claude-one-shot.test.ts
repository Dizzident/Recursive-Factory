import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { buildOneShotArgs, parseOneShotOutput, parseResultUsage, parseTokenUsage, runClaudeOneShot } from "@/lib/claude/one-shot";
import { listClaudeUsage } from "@/lib/mock-db";
import type { ClaudeOneShotRuntime } from "@/lib/claude/one-shot";

function createFakeChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn(() => {
    child.emit("close", null, "SIGTERM");
    return true;
  });
  return child;
}

function runtime(mode: ClaudeOneShotRuntime["auth"]["mode"] = "cli_login"): () => Promise<ClaudeOneShotRuntime> {
  return async () => ({
    cwd: process.cwd(),
    env: { ...process.env },
    auth: mode === "unavailable" ? { mode, reason: "Claude CLI login is unavailable." } : { mode }
  });
}

describe("buildOneShotArgs", () => {
  it("restricts the run to read-only tools and json output", () => {
    const args = buildOneShotArgs({ maxTurns: 7, systemPrompt: "Be a planner." });
    expect(args).toEqual(expect.arrayContaining(["-p", "--output-format", "json"]));
    expect(args[args.indexOf("--max-turns") + 1]).toBe("7");
    expect(args[args.indexOf("--allowedTools") + 1]).toBe("Read,Grep,Glob");
    const disallowed = args[args.indexOf("--disallowedTools") + 1].split(",");
    expect(disallowed).toEqual(expect.arrayContaining(["Bash", "Edit", "Write"]));
    expect(args[args.indexOf("--append-system-prompt") + 1]).toBe("Be a planner.");
    expect(args).not.toContain("--json-schema");
  });

  it("denies the file tools too when the run needs none", () => {
    const args = buildOneShotArgs({ noTools: true });
    expect(args).not.toContain("--allowedTools");
    expect(args[args.indexOf("--disallowedTools") + 1].split(",")).toEqual(expect.arrayContaining(["Read", "Grep", "Glob", "Bash", "Edit", "Write", "Task"]));
  });

  it("passes a JSON schema for structured output when given", () => {
    const schema = { type: "object", properties: { a: { type: "string" } }, required: ["a"] };
    const args = buildOneShotArgs({ jsonSchema: schema });
    expect(JSON.parse(args[args.indexOf("--json-schema") + 1])).toEqual(schema);
  });
});

describe("buildOneShotArgs budget, model and effort", () => {
  it("passes the spend cap, model and effort to the CLI", () => {
    const args = buildOneShotArgs({ maxBudgetUsd: 0.75, model: " haiku ", effort: "low" });
    expect(args[args.indexOf("--max-budget-usd") + 1]).toBe("0.75");
    expect(args[args.indexOf("--model") + 1]).toBe("haiku");
    expect(args[args.indexOf("--effort") + 1]).toBe("low");
  });

  it("omits them when unset or invalid so existing callers are unchanged", () => {
    for (const input of [{}, { maxBudgetUsd: 0 }, { maxBudgetUsd: Number.NaN }, { model: "  " }]) {
      const args = buildOneShotArgs(input);
      expect(args).not.toContain("--max-budget-usd");
      expect(args).not.toContain("--model");
      expect(args).not.toContain("--effort");
    }
  });
});

describe("one-shot usage and stop reasons", () => {
  it("reads token usage from the result", () => {
    const result = parseOneShotOutput(
      JSON.stringify({
        type: "result",
        subtype: "success",
        result: "ok",
        total_cost_usd: 0.1,
        usage: { input_tokens: 10, output_tokens: 20, cache_creation_input_tokens: 30, cache_read_input_tokens: 40 }
      })
    );
    expect(result).toMatchObject({ ok: true, usage: { inputTokens: 10, outputTokens: 20, cacheCreationTokens: 30, cacheReadTokens: 40 } });
    expect(parseTokenUsage(undefined)).toBeUndefined();
    expect(parseTokenUsage({ input_tokens: "x" })).toEqual({ inputTokens: 0, outputTokens: 0, cacheCreationTokens: 0, cacheReadTokens: 0 });
  });

  it("maps the budget stop to a distinct reason and keeps the partial cost", () => {
    const result = parseOneShotOutput(
      JSON.stringify({
        type: "result",
        subtype: "error_max_budget_usd",
        is_error: true,
        total_cost_usd: 0.51,
        session_id: "c-9",
        usage: { input_tokens: 5, output_tokens: 6 }
      })
    );
    expect(result).toMatchObject({ ok: false, stopReason: "budget", costUsd: 0.51, claudeSessionId: "c-9", usage: { inputTokens: 5, outputTokens: 6 } });
  });

  it("maps the turn limit to the turns stop reason", () => {
    const result = parseOneShotOutput(JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true, total_cost_usd: 0.2 }));
    expect(result).toMatchObject({ ok: false, code: "claude_error", stopReason: "turns", costUsd: 0.2 });
  });

  it("reports timeouts with the timeout stop reason", async () => {
    const child = createFakeChild();
    const result = await runClaudeOneShot(
      { projectId: "p-1", prompt: "x", timeoutMs: 10 },
      { spawnImpl: () => child as never, resolveRuntime: runtime() }
    );
    expect(result).toMatchObject({ ok: false, code: "timeout", stopReason: "timeout" });
  });

  it("books the spend in the cost ledger, even for failed runs", async () => {
    const child = createFakeChild();
    const pending = runClaudeOneShot(
      { projectId: "p-recursive-core", prompt: "x", usageSource: "plan", usageRefId: "s-1", model: "haiku" },
      { spawnImpl: () => child as never, resolveRuntime: runtime() }
    );
    await vi.waitFor(() => expect(child.listenerCount("close")).toBeGreaterThan(0));
    child.stdout.write(JSON.stringify({ type: "result", subtype: "error_max_budget_usd", is_error: true, total_cost_usd: 0.3 }));
    child.emit("close", 1, null);
    await pending;

    const usage = listClaudeUsage("p-recursive-core", "2000-01-01T00:00:00.000Z");
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ source: "plan", refId: "s-1", costUsd: 0.3, model: "haiku" });
  });
});

/** Real `claude -p --output-format json` results recorded with Claude Code 2.1.353 (ids replaced with fake values). */
function cliFixture(name: string): string {
  return readFileSync(join(process.cwd(), "tests/fixtures/claude-cli", name), "utf8");
}

describe("parseOneShotOutput against recorded CLI results", () => {
  it("reads text, cost and usage from a normal run", () => {
    expect(parseOneShotOutput(cliFixture("result-ok.json"))).toEqual({
      ok: true,
      text: "OK",
      models: ["claude-haiku-5-5"],
      claudeSessionId: "00000000-0000-4000-8000-000000000001",
      costUsd: 0.0015236100000000001,
      usage: { inputTokens: 2, outputTokens: 4, cacheCreationTokens: 7012, cacheReadTokens: 11901 },
      numTurns: 1
    });
  });

  it("returns the validated object of a --json-schema run as JSON text", () => {
    const result = parseOneShotOutput(cliFixture("result-structured.json"));
    expect(result).toMatchObject({ ok: true, costUsd: 0.00403545, usage: { inputTokens: 6, outputTokens: 57 } });
    expect(result.ok && JSON.parse(result.text)).toEqual({ answer: "OK" });
  });

  it("maps a --max-budget-usd stop to the budget reason with the real spend and tokens", () => {
    // The CLI zeroes the top-level usage block when the budget stops a run; modelUsage keeps the real counts.
    const raw = JSON.parse(cliFixture("result-budget-stopped.json"));
    expect(raw.usage.input_tokens + raw.usage.output_tokens).toBe(0);
    expect(parseOneShotOutput(cliFixture("result-budget-stopped.json"))).toMatchObject({
      ok: false,
      code: "claude_error",
      stopReason: "budget",
      costUsd: 0.0009418800000000001,
      claudeSessionId: "00000000-0000-4000-8000-000000000003",
      usage: { inputTokens: 2, outputTokens: 4, cacheCreationTokens: 3949, cacheReadTokens: 14988 }
    });
  });

  it("sums modelUsage across models and falls back to usage without it", () => {
    expect(
      parseResultUsage({
        modelUsage: {
          a: { inputTokens: 1, outputTokens: 2, cacheCreationInputTokens: 3, cacheReadInputTokens: 4 },
          b: { inputTokens: 10, outputTokens: 20, cacheCreationInputTokens: 30, cacheReadInputTokens: 40 }
        },
        usage: { input_tokens: 999 }
      })
    ).toEqual({ inputTokens: 11, outputTokens: 22, cacheCreationTokens: 33, cacheReadTokens: 44 });
    expect(parseResultUsage({ usage: { input_tokens: 5 } })).toMatchObject({ inputTokens: 5 });
    expect(parseResultUsage({})).toBeUndefined();
  });
});

describe("parseOneShotOutput", () => {
  it("returns the result text on success", () => {
    const result = parseOneShotOutput(
      JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "hello", session_id: "c-1", total_cost_usd: 0.02 })
    );
    expect(result).toEqual({ ok: true, text: "hello", claudeSessionId: "c-1", costUsd: 0.02 });
  });

  it("prefers the schema-validated structured_output over the prose result", () => {
    const result = parseOneShotOutput(
      JSON.stringify({ type: "result", subtype: "success", result: "Here you go: {broken", structured_output: { a: "x", n: [1] } })
    );
    expect(result).toMatchObject({ ok: true, text: JSON.stringify({ a: "x", n: [1] }) });
  });

  it("finds the result entry in verbose event arrays", () => {
    const result = parseOneShotOutput(
      JSON.stringify([{ type: "system", subtype: "init" }, { type: "result", subtype: "success", result: "done" }])
    );
    expect(result).toMatchObject({ ok: true, text: "done" });
  });

  it("reports non-success results as claude errors", () => {
    const result = parseOneShotOutput(JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true }));
    expect(result).toMatchObject({ ok: false, code: "claude_error" });
    expect(!result.ok && result.reason).toContain("error_max_turns");
  });

  it("rejects output that is not JSON", () => {
    expect(parseOneShotOutput("not json")).toMatchObject({ ok: false, code: "invalid_output" });
  });
});

describe("runClaudeOneShot", () => {
  it.each([
    [true, 1],
    [undefined, 0]
  ])("tells the CLI not to keep the session only when asked (%s)", async (noSessionPersistence, times) => {
    const child = createFakeChild();
    const spawnImpl = vi.fn((..._call: unknown[]) => child as never);
    const pending = runClaudeOneShot({ projectId: "p-1", prompt: "x", noSessionPersistence }, { spawnImpl, resolveRuntime: runtime() });
    await vi.waitFor(() => expect(spawnImpl).toHaveBeenCalled());
    expect((spawnImpl.mock.calls[0][1] as string[]).filter((arg) => arg === "--no-session-persistence")).toHaveLength(times);
    child.emit("close", 1, null);
    await pending;
  });

  it("writes the prompt to stdin and resolves with the parsed result", async () => {
    const child = createFakeChild();
    const spawnImpl = vi.fn(() => child as never);
    let stdinText = "";
    child.stdin.on("data", (chunk: Buffer) => {
      stdinText += chunk.toString("utf8");
    });

    const pending = runClaudeOneShot({ projectId: "p-1", prompt: "Plan this" }, { spawnImpl, resolveRuntime: runtime() });
    await vi.waitFor(() => expect(spawnImpl).toHaveBeenCalledTimes(1));
    child.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: "{}" }));
    child.emit("close", 0, null);

    await expect(pending).resolves.toMatchObject({ ok: true, text: "{}" });
    expect(stdinText).toBe("Plan this");
  });

  it("does not spawn Claude when auth is unavailable", async () => {
    const spawnImpl = vi.fn();
    const result = await runClaudeOneShot({ projectId: "p-1", prompt: "x" }, { spawnImpl, resolveRuntime: runtime("unavailable") });
    expect(result).toMatchObject({ ok: false, code: "auth_unavailable" });
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it("kills the process and reports a timeout", async () => {
    const child = createFakeChild();
    const result = await runClaudeOneShot(
      { projectId: "p-1", prompt: "x", timeoutMs: 20 },
      { spawnImpl: () => child as never, resolveRuntime: runtime() }
    );
    expect(result).toMatchObject({ ok: false, code: "timeout" });
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it("includes stderr when the process exits without a result", async () => {
    const child = createFakeChild();
    const pending = runClaudeOneShot({ projectId: "p-1", prompt: "x" }, { spawnImpl: () => child as never, resolveRuntime: runtime() });
    await vi.waitFor(() => expect(child.listenerCount("close")).toBeGreaterThan(0));
    child.stderr.write("fatal: something broke\n");
    await new Promise((resolve) => setImmediate(resolve));
    child.emit("close", 1, null);

    const result = await pending;
    expect(result).toMatchObject({ ok: false, code: "process_error" });
    expect(!result.ok && result.reason).toContain("something broke");
  });
});
