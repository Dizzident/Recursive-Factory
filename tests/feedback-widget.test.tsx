// @vitest-environment jsdom
/** The "Report a problem" box: emptied after a successful send, kept when the report did not arrive. */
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

async function render(promptKey?: string) {
  await act(async () => {
    root.render(
      <FeedbackWidget subjectType="page" subjectId="dashboard" pagePath="/dashboard" promptKey={promptKey} sampleRate={1} cooldownMinutes={0} />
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
