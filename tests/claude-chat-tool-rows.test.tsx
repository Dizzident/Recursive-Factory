// @vitest-environment jsdom
/** The live log's tool rows: the tool's name in the summary, and its output inside the call it answers. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ClaudeChat } from "@/app/components/claude-chat";
import type { ClaudeEvent } from "@/lib/claude/types";

class FakeEventSource {
  static CONNECTING = 0;
  static instances: FakeEventSource[] = [];
  readyState = 1;
  onmessage: ((message: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  close() {}
}

let container: HTMLDivElement;
let root: Root;

async function receive(event: ClaudeEvent, final?: boolean) {
  const data = JSON.stringify({ runtimeSessionId: "rt-1", appSessionId: "s-1", projectId: "p-1", event, final });
  await act(async () => FakeEventSource.instances.at(-1)!.onmessage!({ data }));
}

const call = (toolUseId: string, name: string, input: Record<string, unknown>) => receive({ type: "tool_use", toolUseId, name, input });
const answer = (toolUseId: string | undefined, content?: unknown) => receive({ type: "tool_result", toolUseId, content });
const rows = () => [...container.querySelectorAll("details")];
const summaries = () => rows().map((row) => row.querySelector("summary")!.textContent);

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  FakeEventSource.instances = [];
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root.render(<ClaudeChat projectId="p-1" appSessionId="s-1" />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("tool rows", () => {
  it("names only the tool in the summary", async () => {
    await call("t1", "Bash", { command: `curl -H "Authorization: Bearer abcdefgh12345678" ${"x".repeat(5000)}` });
    await call("t2", "Edit", { file_path: "/repo/lib/secret-plan.ts" });
    await answer("t1", "ok");
    await answer("t2", "ok");
    expect(summaries()).toEqual(["Bash", "Edit"]);
  });

  it("shows each output inside its own call, whatever order they arrive in", async () => {
    await call("t1", "Bash", { command: "first" });
    await call("t2", "Read", { file_path: "second" });
    await answer("t2", "output of the second");
    await answer("t1", [{ type: "text", text: "output of the first" }]);
    expect(rows()).toHaveLength(2);
    expect(rows()[0]!.textContent).toContain("output of the first");
    expect(rows()[0]!.textContent).not.toContain("output of the second");
    expect(rows()[1]!.textContent).toContain("Outputoutput of the second");
    expect(container.textContent).not.toContain("using Result");
  });

  it("heads a result without a shown call, and a second result for one call, Output", async () => {
    await answer("earlier", "orphaned");
    await answer(undefined, "no id");
    await call("t1", "Bash", {});
    await answer("t1", "one");
    await answer("t1", "two");
    expect(summaries()).toEqual(["Output", "Output", "Bash", "Output"]);
    expect(rows()[2]!.textContent).not.toContain("two");
    expect(rows()[3]!.textContent).toContain("two");
  });

  it.each([["", undefined], ["an empty list", []], ["an empty string", ""]])("says an empty output is empty %s", async (_name, content) => {
    await call("t1", "Bash", {});
    await answer("t1", content);
    expect(rows()[0]!.textContent).toContain("Empty output.");
    expect(rows()[0]!.textContent).not.toContain("undefined");
    expect(summaries()).toEqual(["Bash"]);
  });

  const ends: Array<[string, ClaudeEvent, boolean?]> = [
    ["the turn's result", { type: "result" }],
    ["an exit in the middle of a replay", { type: "exit", code: 0, signal: null }],
    ["the last exit", { type: "exit", code: 1, signal: null }, true],
    ["a fatal error", { type: "error", message: "boom", fatal: true }],
    ...(["stopped", "paused", "host_restarted", "resumed"] as const).map(
      (code): [string, ClaudeEvent] => [`a ${code} notice`, { type: "notice", code, message: code }]
    )
  ];

  it.each(ends)("waits for output until %s, then says none was recorded", async (_name, event, final) => {
    await call("t1", "Bash", {});
    expect(summaries()).toEqual(["Bash · waiting for output"]);
    expect(rows()[0]!.textContent).toContain("Waiting for output.");
    await receive(event, final);
    expect(summaries()).toEqual(["Bash · no output recorded"]);
    expect(rows()[0]!.textContent).toContain("No output recorded.");
  });

  it("keeps waiting while the turn may still run, and takes output that arrives late", async () => {
    await call("t1", "Bash", {});
    await receive({ type: "notice", code: "interrupted", message: "The current turn was interrupted." });
    await receive({ type: "error", message: "warning", fatal: false });
    await receive({ type: "error", message: "away", code: "agent_host_unreachable" });
    expect(summaries()).toEqual(["Bash · waiting for output"]);
    await receive({ type: "result" });
    await answer("t1", "late");
    expect(summaries()).toEqual(["Bash"]);
    expect(rows()[0]!.textContent).toContain("late");
  });
});
