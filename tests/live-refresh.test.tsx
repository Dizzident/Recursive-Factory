// @vitest-environment jsdom
/** Open pages refetch only when the change numbers move, and what a person typed survives it. */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const router = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

import { LiveRefresh } from "@/components/live-refresh";
import type { ChangeVersion } from "@/lib/types";

let container: HTMLDivElement;
let root: Root;
let answer: ChangeVersion;
let visibility: DocumentVisibilityState;
const fetchMock = vi.fn(async () => new Response(JSON.stringify(answer)));

const render = (version: ChangeVersion, label = "before") =>
  act(async () => {
    root.render(
      <>
        <LiveRefresh version={version} intervalMs={1000} />
        <p>{label}</p>
        <form>
          <textarea name="note" />
        </form>
      </>
    );
  });
const tick = (ms = 1000) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));

beforeEach(() => {
  vi.useFakeTimers();
  visibility = "visible";
  answer = { changes: 3, projects: 2 };
  fetchMock.mockClear();
  router.refresh.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("LiveRefresh", () => {
  it("refreshes only when a number differs from what the page was rendered with", async () => {
    await render({ changes: 3, projects: 2 });
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(router.refresh).not.toHaveBeenCalled();
    answer = { changes: 4, projects: 2 };
    await tick();
    expect(router.refresh).toHaveBeenCalledTimes(1);
    await render(answer);
    await tick();
    expect(router.refresh).toHaveBeenCalledTimes(1);
    answer = { changes: 4, projects: 1 };
    await tick();
    expect(router.refresh).toHaveBeenCalledTimes(2);
  });

  it("does not poll a hidden tab, and checks as soon as it is visible again", async () => {
    visibility = "hidden";
    await render({ changes: 1, projects: 2 });
    await tick(5000);
    expect(fetchMock).not.toHaveBeenCalled();
    visibility = "visible";
    await act(async () => void document.dispatchEvent(new Event("visibilitychange")));
    expect(router.refresh).toHaveBeenCalledTimes(1);
  });

  it("never has two checks in flight, and ignores a refused one", async () => {
    let release!: (response: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((resolve) => (release = resolve)));
    await render({ changes: 1, projects: 2 });
    await tick(4000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => release(new Response("{}", { status: 401 })));
    expect(router.refresh).not.toHaveBeenCalled();
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("keeps typed text through a refresh that renders new data", async () => {
    // A refresh re-renders the server tree into the mounted page; this stands in for it.
    router.refresh.mockImplementation(() => void root.render(
      <>
        <LiveRefresh version={answer} intervalMs={1000} />
        <p>after</p>
        <form>
          <textarea name="note" />
        </form>
      </>
    ));
    await render({ changes: 1, projects: 2 });
    container.querySelector("textarea")!.value = "half written";
    await tick();
    expect(container.querySelector("p")!.textContent).toBe("after");
    expect(container.querySelector("textarea")!.value).toBe("half written");
  });
});
