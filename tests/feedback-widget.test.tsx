// @vitest-environment jsdom
/** The "Report a problem" box and the "How is this going?" prompt, in a jsdom browser with its real localStorage. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const actions = vi.hoisted(() => ({
  submitFeedbackAction: vi.fn(),
  claimFeedbackPromptAction: vi.fn()
}));
vi.mock("@/app/(workspace)/feedback/actions", () => actions);

import { FeedbackWidget } from "@/components/feedback-widget";

let container: HTMLDivElement;
let root: Root;

async function render(promptKey?: string, options: { sampleRate?: number; cooldownMinutes?: number; subjectId?: string } = {}) {
  const { sampleRate = 1, cooldownMinutes = 0, subjectId = "dashboard" } = options;
  await act(async () => {
    root.render(
      <FeedbackWidget key={subjectId} subjectType="page" subjectId={subjectId} pagePath="/dashboard" promptKey={promptKey} sampleRate={sampleRate} cooldownMinutes={cooldownMinutes} />
    );
  });
}

async function click(label: string) {
  const button = [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  expect(button, `button "${label}"`).toBeDefined();
  await act(async () => button!.click());
}

const box = () => container.querySelector("textarea");

async function type(text: string) {
  // React tracks a controlled field's value, so set it through the native setter before the input event.
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(box(), text);
    box()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(console, "debug").mockImplementation(() => {});
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  actions.submitFeedbackAction.mockReset().mockResolvedValue({ ok: true });
  actions.claimFeedbackPromptAction.mockReset().mockResolvedValue({ show: true });
  window.localStorage.clear();
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  await render();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("report a problem form", () => {
  it("is empty when reopened after a successful send", async () => {
    await click("Report a problem");
    await type("The first report");
    await click("Send");

    expect(actions.submitFeedbackAction).toHaveBeenCalledWith(expect.objectContaining({ comment: "The first report" }));
    expect(box()).toBeNull();
    await click("Report a problem");
    expect(box()!.value).toBe("");
  });

  it("keeps the text when the server refuses the report", async () => {
    actions.submitFeedbackAction.mockResolvedValue({ ok: false });
    await click("Report a problem");
    await type("Still unsent");
    await click("Send");

    expect(box()!.value).toBe("Still unsent");
    expect(container.textContent).toContain("Could not send the feedback.");
  });

  it("keeps the text when sending throws", async () => {
    actions.submitFeedbackAction.mockRejectedValue(new Error("offline"));
    await click("Report a problem");
    await type("Still unsent");
    await click("Send");

    expect(box()!.value).toBe("Still unsent");
    expect(container.textContent).toContain("Could not send the feedback.");
  });

  it.each([
    ["is sent", () => Promise.resolve({ ok: true })],
    ["is refused", () => Promise.resolve({ ok: false })],
    ["fails to send", () => Promise.reject(new Error("offline"))]
  ])("never writes the report text to the client log when it %s", async (_name, outcome) => {
    actions.submitFeedbackAction.mockImplementation(outcome);
    await click("Report a problem");
    await type("private-report-text");
    await click("Send");

    const logged = [console.debug, console.info, console.warn, console.error].flatMap((method) => vi.mocked(method).mock.calls);
    expect(logged.length).toBeGreaterThan(0);
    expect(JSON.stringify(logged)).not.toContain("private-report-text");
  });

  it("keeps an unsent draft when the one-click Good is sent", async () => {
    await click("Report a problem");
    await type("A draft for later");
    await click("Cancel");
    await render("completed");
    await click("Good");

    expect(actions.submitFeedbackAction).toHaveBeenCalledWith(expect.objectContaining({ rating: "good", comment: "" }));
    await click("Report a problem");
    expect(box()!.value).toBe("A draft for later");
  });
});

describe("the feedback box as a dialog", () => {
  const dialog = () => container.querySelector<HTMLElement>('[role="dialog"]');
  const title = () => document.getElementById(dialog()!.getAttribute("aria-labelledby")!)?.textContent;

  async function escape(from: Element, init: KeyboardEventInit = {}) {
    await act(async () => {
      from.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init }));
    });
  }

  it("is named by its visible title and does not claim to block the page", async () => {
    await render("completed");
    expect(title()).toBe("How is this going?");
    await click("Tell us more");
    expect(title()).toBe("What went wrong?");
    expect(dialog()!.hasAttribute("aria-modal")).toBe(false);
  });

  it("closes on Escape from inside, keeping the unsent comment", async () => {
    await click("Report a problem");
    await type("Half written");
    await escape(box()!);
    expect(dialog()).toBeNull();
    expect(actions.submitFeedbackAction).not.toHaveBeenCalled();
    await click("Report a problem");
    expect(box()!.value).toBe("Half written");
  });

  it.each([
    ["a held key", { repeat: true }],
    ["text composition", { isComposing: true }],
    ["text composition reported as key 229", { keyCode: 229 }]
  ])("stays open on Escape from %s", async (_name, init) => {
    await click("Report a problem");
    await escape(box()!, init);
    expect(dialog()).not.toBeNull();
  });

  it("ignores Escape pressed outside it", async () => {
    await click("Report a problem");
    await escape(document.body);
    await escape(container.querySelector("button")!);
    expect(dialog()).not.toBeNull();
  });
});

describe("the check-in prompt", () => {
  const dialog = () => container.querySelector<HTMLElement>('[role="dialog"]');
  const asked = () => dialog()?.textContent?.includes("How is this going?") ?? false;
  const stored = () => JSON.parse(window.localStorage.getItem("rf.feedback.prompt") ?? "null") as { lastShownAt?: string; shownItems: string[] } | null;

  /** Leaves the page and comes back, as a reload does: the widget starts from what the browser kept. */
  async function reopen(promptKey: string, options: Parameters<typeof render>[1] = {}) {
    await act(async () => root.unmount());
    root = createRoot(container);
    await render(promptKey, options);
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("appears for a finished item and claims it on the server", async () => {
    await render("completed");
    expect(asked()).toBe(true);
    expect(actions.claimFeedbackPromptAction).toHaveBeenCalledWith("page", "dashboard", "page:dashboard:completed");
  });

  it("does not appear without a finished item, and stores nothing", () => {
    expect(dialog()).toBeNull();
    expect(actions.claimFeedbackPromptAction).not.toHaveBeenCalled();
    expect(stored()).toBeNull();
  });

  it("does not appear at a sample rate of 0, and the item is not rolled again", async () => {
    await render("completed", { sampleRate: 0 });
    expect(dialog()).toBeNull();
    await reopen("completed");
    expect(dialog()).toBeNull();
    expect(actions.claimFeedbackPromptAction).not.toHaveBeenCalled();
  });

  it("is dismissed by ✕ without sending anything", async () => {
    await render("completed");
    await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Dismiss"]')!.click());
    expect(dialog()).toBeNull();
    expect(actions.submitFeedbackAction).not.toHaveBeenCalled();
  });

  it.each(["Bad", "Tell us more"])("opens the What went wrong? box from %s", async (label) => {
    await render("completed");
    await click(label);
    expect(dialog()!.textContent).toContain("What went wrong?");
    expect(box()).not.toBeNull();
    expect(actions.submitFeedbackAction).not.toHaveBeenCalled();
  });

  it("remembers in localStorage that it asked, when it asks", async () => {
    await render("completed");
    expect(stored()).toEqual({ lastShownAt: expect.any(String), shownItems: ["page:dashboard:completed"] });
  });

  it("never asks about the same item twice, even after a reload", async () => {
    await render("completed");
    expect(asked()).toBe(true);
    await reopen("completed");
    expect(dialog()).toBeNull();
    expect(actions.claimFeedbackPromptAction).toHaveBeenCalledTimes(1);
  });

  it("holds back another item inside the cooldown and asks after it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-01T10:00:00.000Z"));
    await render("completed", { cooldownMinutes: 60 });
    expect(asked()).toBe(true);

    vi.setSystemTime(new Date("2026-03-01T10:59:00.000Z"));
    await reopen("completed", { cooldownMinutes: 60, subjectId: "projects" });
    expect(dialog()).toBeNull();

    vi.setSystemTime(new Date("2026-03-01T11:00:00.000Z"));
    await reopen("completed", { cooldownMinutes: 60, subjectId: "projects" });
    expect(asked()).toBe(true);
    expect(actions.claimFeedbackPromptAction).toHaveBeenCalledTimes(2);
  });

  it("shows nothing when the server says not to ask", async () => {
    actions.claimFeedbackPromptAction.mockResolvedValue({ show: false });
    await render("completed");
    expect(actions.claimFeedbackPromptAction).toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it.each([
    ["every call", ["getItem", "setItem"]],
    ["writing", ["setItem"]]
  ] as const)("shows nothing when the browser storage throws on %s", async (_name, methods) => {
    for (const method of methods) {
      vi.spyOn(Storage.prototype, method).mockImplementation(() => {
        throw new Error("private mode");
      });
    }
    await render("completed");
    expect(dialog()).toBeNull();
    expect(actions.claimFeedbackPromptAction).not.toHaveBeenCalled();
  });
});
