// @vitest-environment jsdom
/** The send, approve, deny and restart callbacks of useClaude act on the current state, not on what an earlier render saw. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useClaude, type UseClaudeReturn } from "@/app/hooks/use-claude";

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
let claude: UseClaudeReturn;
let sent: Array<{ runtimeSessionId: string; action: string; granted?: boolean }>;
let replies: Array<{ error?: string; error_description?: string }>;

function Probe() {
  claude = useClaude({ projectId: "p-1", appSessionId: "s-1", enabled: true });
  return null;
}

/** A frame naming the runtime session the page now talks to. */
async function runtime(runtimeSessionId: string) {
  const data = JSON.stringify({ runtimeSessionId, event: { type: "heartbeat", at: "2026-12-23T00:00:00.000Z" } });
  await act(async () => FakeEventSource.instances.at(-1)!.onmessage!({ data }));
}

const actions: Array<[string, () => Promise<void>]> = [
  ["send", () => claude.sendMessage("hello")],
  ["approve", () => claude.approvePermission("tool-1")],
  ["deny", () => claude.denyPermission("tool-1")]
];

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("EventSource", FakeEventSource);
  sent = [];
  replies = [];
  vi.stubGlobal("fetch", async (_url: string, init: { body: string }) => {
    sent.push(JSON.parse(init.body));
    const failure = replies.shift();
    return { ok: !failure, json: async () => failure ?? {} };
  });
  FakeEventSource.instances = [];
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await act(async () => root.render(<Probe />));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe.each(actions)("%s", (_name, action) => {
  it("uses the runtime session id of now, after it changes", async () => {
    await runtime("rt-1");
    await act(action);
    await runtime("rt-2");
    await act(action);
    expect(sent.map((body) => body.runtimeSessionId)).toEqual(["rt-1", "rt-2"]);
  });

  it("replaces an earlier error with a later one, and a restart clears it", async () => {
    await runtime("rt-1");
    replies.push({ error: "session_expired" }, { error_description: "Something else failed." });
    await act(action);
    expect(claude.error).toBe("Claude runtime session expired. Restart the runtime session.");
    await act(action);
    expect(claude.error).toBe("Something else failed.");
    await act(async () => claude.restartSession());
    expect(claude.error).toBeNull();
  });
});
