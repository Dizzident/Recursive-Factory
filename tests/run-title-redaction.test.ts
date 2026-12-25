/** A run title is redacted before it is cut, so a cut never leaves part of a secret behind. */
import { describe, expect, it } from "vitest";

import { titleOfBatch } from "@/lib/autonomy/dispatcher";
import { createSession } from "@/lib/mock-db";
import type { ImprovementTask } from "@/lib/types";
import { ensureDeliveryRun } from "@/lib/workflows/delivery";
import { PROJECT } from "./autonomy-helpers";

/** A GitHub-token shape; the cut below leaves too little of it to be recognised afterwards. */
const TOKEN = `ghp_${"a1B2".repeat(9)}`;
const straddling = (cut: number) => `${"x".repeat(cut - 11)} ${TOKEN} and more`;
const task = (description: string) => ({ description }) as ImprovementTask;

describe("run titles", () => {
  it.each([
    ["a batch of several tasks", 60, (text: string) => titleOfBatch([task(text), task("other")])],
    ["a single task", 80, (text: string) => titleOfBatch([task(text)])],
    [
      "a session a person started",
      80,
      (text: string) => ensureDeliveryRun(createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: `# ${text}\nmore` })).title
    ]
  ])("keeps no part of a secret in the title of %s", (_name, cut, title) => {
    const result = title(straddling(cut));
    expect(result).toContain("xxxx");
    expect(result).not.toContain("ghp_");
  });
});
