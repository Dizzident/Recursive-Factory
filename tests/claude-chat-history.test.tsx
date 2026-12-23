// @vitest-environment jsdom
/** A very long conversation opens on its latest events, with a control that loads earlier ones. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ClaudeChat } from "@/app/components/claude-chat";
import type { ClaudeSseFrame } from "@/lib/claude/types";

class FakeEventSource {
  static CONNECTING = 0;
  static instances: FakeEventSource[] = [];
  readyState = 1;
  closed = false;
  onmessage: ((message: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  close() {
    this.closed = true;
  }
}

let container: HTMLDivElement;
let root: Root;

const latest = () => FakeEventSource.instances[FakeEventSource.instances.length - 1]!;
const tail = () => new URL(latest().url).searchParams.get("tail");
const button = () => [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === "Load earlier messages");

async function receive(frame: Partial<ClaudeSseFrame>) {
  const data = JSON.stringify({ runtimeSessionId: "rt-1", appSessionId: "s-1", projectId: "p-1", ...frame });
  await act(async () => latest().onmessage!({ data }));
}

const history = (startOffset: number) =>
  receive({
    event: { type: "heartbeat", at: "2026-12-22T00:00:00.000Z" },
    history: { startOffset, claudeSessionId: "claude-abc", totalCostUsd: 1.5, authMode: "api key" }
  });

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

describe("earlier messages", () => {
  it("asks for the latest events, fills the header from the history frame and widens the window on request", async () => {
    expect(tail()).toBe("1000");
    expect(button()).toBeUndefined();
    await history(4000);
    expect(container.textContent).toContain("claude-abc");
    expect(container.textContent).toContain("1.500000");
    expect(container.textContent).toContain("api_key");
    await receive({ event: { type: "assistant_text", text: "recent answer" }, offset: 4000 });

    const first = latest();
    await act(async () => button()!.click());
    expect(first.closed).toBe(true);
    expect(tail()).toBe("2000");
    expect(container.textContent).not.toContain("recent answer");

    await history(0);
    await receive({ event: { type: "assistant_text", text: "the first answer" }, offset: 0 });
    expect(container.textContent).toContain("the first answer");
    expect(button()).toBeUndefined();
  });
});

it("names the message box for screen readers", () => {
  expect(container.querySelector("textarea")!.getAttribute("aria-label")).toBe("Message to the agent");
});
