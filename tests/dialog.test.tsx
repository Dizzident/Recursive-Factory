// @vitest-environment jsdom
/** The shared blocking pop-up: its name, where focus is and what Escape does. jsdom only, no real browser. */
import { act, StrictMode, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const push = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

import { Dialog } from "@/components/dialog";

let container: HTMLDivElement;
let outside: HTMLButtonElement;
let root: Root;

const render = (node: ReactNode) => act(async () => root.render(node));
const dialog = () => container.querySelector<HTMLDivElement>('[role="dialog"]')!;
const byId = (id: string) => document.getElementById(id) as HTMLButtonElement;
const focus = (element: HTMLElement) => act(async () => element.focus());

async function press(key: string, init: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  await act(async () => {
    (document.activeElement ?? document.body).dispatchEvent(event);
  });
  return event;
}

function Sample({ disabled = false, second = true, ...props }: { disabled?: boolean; second?: boolean; escapeDisabled?: boolean; focusKey?: string }) {
  return (
    <Dialog labelledBy="title" className="layer" closeHref="/back" {...props}>
      <h2 id="title">Sample</h2>
      <input type="hidden" />
      <button id="hidden-one" hidden>Hidden</button>
      <button id="first">First</button>
      {second ? <button id="second" disabled={disabled}>Second</button> : null}
      <button id="last">Last</button>
      <button id="off" disabled>Off</button>
    </Dialog>
  );
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  push.mockReset();
  outside = document.body.appendChild(document.createElement("button"));
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  outside.remove();
  vi.unstubAllGlobals();
});

describe("shared dialog", () => {
  it("is a modal dialog named by its heading, and takes focus itself", async () => {
    await render(<Sample />);
    expect(dialog().getAttribute("aria-modal")).toBe("true");
    expect(byId(dialog().getAttribute("aria-labelledby")!).textContent).toBe("Sample");
    expect(dialog().tabIndex).toBe(-1);
    expect(dialog().className).toContain("layer");
    expect(document.activeElement).toBe(dialog());
  });

  it("keeps focus that a control inside already took", async () => {
    outside.focus();
    await render(
      <Dialog labelledBy="title" className="" closeHref="/back">
        <input id="name" autoFocus />
      </Dialog>
    );
    expect(document.activeElement).toBe(byId("name"));
    await render(null);
    expect(document.activeElement).toBe(outside);
  });

  it("wraps Tab and Shift+Tab over the visible, enabled controls", async () => {
    await render(<Sample />);
    expect((await press("Tab", { shiftKey: true })).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(byId("last"));
    await press("Tab");
    expect(document.activeElement).toBe(byId("first"));
    await press("Tab", { shiftKey: true });
    expect(document.activeElement).toBe(byId("last"));
    // In the middle the browser moves focus itself.
    await focus(byId("second"));
    expect((await press("Tab")).defaultPrevented).toBe(false);
  });

  it("pulls focus back when it leaves", async () => {
    await render(<Sample />);
    await focus(outside);
    expect(document.activeElement).toBe(dialog());
  });

  it("pulls focus back when the focused control is disabled or removed", async () => {
    await render(<Sample />);
    await focus(byId("second"));
    await render(<Sample disabled />);
    expect(document.activeElement).toBe(dialog());
    await render(<Sample />);
    await focus(byId("second"));
    await render(<Sample second={false} />);
    expect(document.activeElement).toBe(dialog());
  });

  it("takes focus back when what it is about changes", async () => {
    await render(<Sample focusKey="a" />);
    await focus(byId("first"));
    await render(<Sample focusKey="a" />);
    expect(document.activeElement).toBe(byId("first"));
    await render(<Sample focusKey="b" />);
    expect(document.activeElement).toBe(dialog());
  });

  it("gives focus back to the opener, but not to one that has gone", async () => {
    outside.focus();
    await render(<Sample />);
    await render(null);
    expect(document.activeElement).toBe(outside);

    await render(<Sample />);
    const focusSpy = vi.spyOn(outside, "focus");
    outside.remove();
    await render(null);
    expect(focusSpy).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(document.body);
  });

  it("keeps the control focused when React runs effects twice", async () => {
    outside.focus();
    await render(
      <StrictMode>
        <Dialog labelledBy="title" className="" closeHref="/back">
          <input id="name" autoFocus />
        </Dialog>
      </StrictMode>
    );
    expect(document.activeElement).toBe(byId("name"));
  });

  it("goes to closeHref on Escape, also with focus on the body", async () => {
    await render(<Sample />);
    await press("Escape");
    expect(push).toHaveBeenCalledExactlyOnceWith("/back");
    dialog().blur();
    expect(document.activeElement).toBe(document.body);
    await press("Escape");
    expect(push).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["a held key", { repeat: true }],
    ["text composition", { isComposing: true }],
    ["text composition reported as key 229", { keyCode: 229 }]
  ])("ignores Escape from %s", async (_name, init) => {
    await render(<Sample />);
    await press("Escape", init);
    expect(push).not.toHaveBeenCalled();
  });

  it("ignores an Escape something else handled", async () => {
    await render(<Sample />);
    const handle = (event: Event) => event.preventDefault();
    byId("first").addEventListener("keydown", handle);
    await focus(byId("first"));
    await press("Escape");
    expect(push).not.toHaveBeenCalled();
  });

  it("ignores Escape while it is disabled, and stops listening once closed", async () => {
    await render(<Sample escapeDisabled />);
    await press("Escape");
    expect(push).not.toHaveBeenCalled();
    await render(null);
    await press("Escape");
    expect(push).not.toHaveBeenCalled();
  });
});
