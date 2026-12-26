import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";

import { describe, expect, it, vi } from "vitest";

import { ClaudeSessionManager } from "@/lib/claude/claude-session";
import type { ClaudeEvent } from "@/lib/claude/types";

function createFakeChild() {
  const emitter = new EventEmitter() as EventEmitter & {
    stdin: PassThrough;
    stdout: PassThrough;
    stderr: PassThrough;
    kill: ReturnType<typeof vi.fn>;
    killed: boolean;
  };

  emitter.stdin = new PassThrough();
  emitter.stdout = new PassThrough();
  emitter.stderr = new PassThrough();
  emitter.killed = false;
  emitter.kill = vi.fn(() => {
    emitter.killed = true;
    emitter.emit("exit", 0, null);
    return true;
  });

  return emitter;
}

describe("ClaudeSessionManager", () => {
  it("passes the permission mode and keeps escalations on the permission prompt tool", () => {
    const argsFor = (permissionMode?: "auto" | "manual") => {
      const spawnImpl = vi.fn((..._args: unknown[]) => createFakeChild() as never);
      new ClaudeSessionManager({ cwd: process.cwd(), env: { ...process.env }, permissionMode }, { mode: "api_key" }, spawnImpl).start("Go");
      return spawnImpl.mock.calls[0][1] as string[];
    };

    const auto = argsFor("auto");
    expect(auto[auto.indexOf("--permission-mode") + 1]).toBe("auto");
    expect(auto[auto.indexOf("--permission-prompt-tool") + 1]).toBe("stdio");
    expect(argsFor("manual")[argsFor("manual").indexOf("--permission-mode") + 1]).toBe("manual");
    expect(argsFor()).not.toContain("--permission-mode");
  });

  it("always denies rm, sudo and the paid smoke check: a custom list only adds rules", () => {
    const deniedFor = (disallowedTools?: string[]) => {
      const spawnImpl = vi.fn((..._args: unknown[]) => createFakeChild() as never);
      new ClaudeSessionManager({ cwd: process.cwd(), env: { ...process.env }, disallowedTools }, { mode: "api_key" }, spawnImpl).start("Go");
      const args = spawnImpl.mock.calls[0][1] as string[];
      return args[args.indexOf("--disallowedTools") + 1]!.split(",");
    };

    const defaults = ["Bash(rm *)", "Bash(sudo *)", "Bash(npm run smoke:reviewer-schemas *)", "Bash(node *smoke-reviewer-schemas.mjs*)", "Bash(node *isolation-smoke.js*)", "Bash(bash *smoke-in-container.sh*)"];
    expect(deniedFor(undefined)).toEqual(defaults);
    expect(deniedFor([])).toEqual(defaults);
    expect(deniedFor(["Bash(curl *)", "Bash(rm *)"])).toEqual([...defaults, "Bash(curl *)"]);
  });

  it("spawns with exactly the env it was given, never the app's own environment", () => {
    vi.stubEnv("SESSION_SECRET", "app-secret");
    try {
      const spawnImpl = vi.fn((..._args: unknown[]) => createFakeChild() as never);
      new ClaudeSessionManager({ cwd: process.cwd(), env: { PATH: "/usr/bin", HOME: "/h" } as unknown as NodeJS.ProcessEnv }, { mode: "api_key" }, spawnImpl).start("Go");
      const options = spawnImpl.mock.calls[0][2] as { env: NodeJS.ProcessEnv };
      expect(options.env).toEqual({ PATH: "/usr/bin", HOME: "/h" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("parses chunked stream-json lines and emits normalized events", () => {
    const fakeChild = createFakeChild();
    const spawnImpl = vi.fn(() => fakeChild as never);

    const manager = new ClaudeSessionManager(
      {
        cwd: process.cwd(),
        env: { ...process.env }
      },
      { mode: "api_key" },
      spawnImpl
    );

    const events: ClaudeEvent[] = [];
    manager.on("event", (event: ClaudeEvent) => {
      events.push(event);
    });

    manager.start("List files");

    fakeChild.stdout.write('{"type":"system","subtype":"init","session_id":"claude-1"}\n');
    fakeChild.stdout.write('{"type":"assistant","message":{"content":[{"type":"text","text":"Hello"}');
    fakeChild.stdout.write(',{"type":"tool_use","id":"toolu_1","name":"Bash","input":{"command":"ls"}}]}}\n');
    fakeChild.stdout.write('{"type":"assistant","delta":{"text":" world"}}\n');
    fakeChild.stdout.write('{"type":"permission_request","tool_use_id":"toolu_1","tool_name":"Bash","input":{"command":"ls"}}\n');
    fakeChild.stdout.write('{"type":"result","subtype":"success","session_id":"claude-1","total_cost_usd":0.123}\n');

    expect(spawnImpl).toHaveBeenCalledTimes(1);
    expect(events.some((event) => event.type === "assistant_text" && event.text === "Hello")).toBe(true);
    expect(events.some((event) => event.type === "assistant_text" && event.text === " world")).toBe(true);
    expect(events.some((event) => event.type === "tool_use" && event.toolUseId === "toolu_1")).toBe(true);
    expect(events.some((event) => event.type === "permission_request" && event.toolUseId === "toolu_1")).toBe(true);
    expect(events.some((event) => event.type === "result" && event.subtype === "success")).toBe(true);
  });

  it("writes user and permission messages to stdin", () => {
    const fakeChild = createFakeChild();
    const spawnImpl = vi.fn(() => fakeChild as never);

    const manager = new ClaudeSessionManager(
      {
        cwd: process.cwd(),
        env: { ...process.env }
      },
      { mode: "cli_login" },
      spawnImpl
    );

    const writes: string[] = [];
    fakeChild.stdin.on("data", (chunk) => {
      writes.push(String(chunk));
    });

    manager.start("first prompt");
    manager.sendMessage("follow up");
    manager.respondToPermission("toolu_abc", true);

    const allWrites = writes.join("");
    expect(allWrites).toContain('"type":"user"');
    expect(allWrites).toContain('"text":"follow up"');
    expect(allWrites).toContain('"type":"permission_response"');
    expect(allWrites).toContain('"tool_use_id":"toolu_abc"');
  });
});
