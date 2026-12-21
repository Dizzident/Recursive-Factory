import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { buildOneShotArgs, parseOneShotOutput, runClaudeOneShot } from "@/lib/claude/one-shot";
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

  it("passes a JSON schema for structured output when given", () => {
    const schema = { type: "object", properties: { a: { type: "string" } }, required: ["a"] };
    const args = buildOneShotArgs({ jsonSchema: schema });
    expect(JSON.parse(args[args.indexOf("--json-schema") + 1])).toEqual(schema);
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
