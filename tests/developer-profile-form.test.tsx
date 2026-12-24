// @vitest-environment jsdom
/** The profile form keeps what was chosen after a submit: React 19 resets a form that has a function action. */
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DeveloperProfileForm } from "@/components/developer-profile-form";
import type { ProfileFormState } from "@/lib/developer-profile";

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const options = <T extends string>(...values: T[]) => values.map((value) => ({ value, label: value }));
const chosen = () => Array.from(container.querySelectorAll("select"), (select) => select.value);

describe("the developer profile form", () => {
  it.each<[string, ProfileFormState]>([
    ["a save that works", { status: "saved", version: 2, loosened: [] }],
    ["a refused save", { status: "error", tone: "danger", messages: ["Nothing was saved."] }]
  ])("keeps the dropdowns on the chosen values after %s", async (_name, answer) => {
    const action = vi.fn(async (_previous: ProfileFormState, _data: FormData) => answer);
    await act(async () =>
      root.render(
        <DeveloperProfileForm
          action={action}
          projectId="p"
          version={1}
          content={{ languages: [{ name: "TypeScript", patterns: ["*.ts"], rules: [{ text: "Tidy", mode: "enforce", check: "lint" }] }], unmatched: "enforce" }}
          defaultUnmatched="enforce"
          ruleModes={options("report", "enforce")}
          unmatchedModes={options("note", "report", "enforce")}
          checks={options("typecheck", "test", "lint")}
        />
      )
    );
    expect(chosen()).toEqual(["enforce", "lint", "enforce"]);
    await act(async () => container.querySelector("form")!.requestSubmit());
    expect(action).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain(answer.status === "saved" ? "Saved as version 2." : "Nothing was saved.");
    expect(chosen()).toEqual(["enforce", "lint", "enforce"]);
  });
});
