/**
 * When the list of protected files cannot be loaded (decision 0066), the change counts as one the app could not read: the
 * merge and the door to main ask a person, and nothing passes as harmless.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The setup file loads the app's store, which loads the check before a push (lib/must-ask/publish.ts) and with it this
// list: drop the modules, so they are loaded again with the mock in place.
vi.hoisted(() => vi.resetModules());
vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));
vi.mock("@/lib/must-ask/protected", async (original) => ({ ...(await original<object>()), loadProtectedList: vi.fn(async () => Promise.reject(new Error("the list could not be loaded"))) }));

import { defaultCheckoutRunner } from "@/lib/autonomy/finished-work";
import { createSession } from "@/lib/mock-db";
import { openMustAsk } from "@/lib/must-ask/gate";
import { mayGoToMain, setGitHubMainForTests } from "@/lib/must-ask/main-door";
import { MAX_READ_BYTES } from "@/lib/must-ask/read";
import { PROJECT } from "./autonomy-helpers";
import { defaultBranch, freshProject, git, githubMainIsMainTip, handOver, mainTip, moveIntegration, repository, shared } from "./gate-conformance/repository";
import { removeTempDirs } from "./temp";

beforeEach(() => {
  githubMainIsMainTip();
  freshProject();
  repository({ "lib/a.ts": "export const a = 1;\n" });
});
afterEach(() => {
  setGitHubMainForTests(undefined);
  // Loaded again above, the helper keeps its own list of folders: the setup file's cleanup does not see them.
  removeTempDirs();
});

describe("the list of protected files cannot be loaded", () => {
  it("the merge and finished work count the change as unread, also one that does nothing on the list", async () => {
    handOver();
    const from = git(shared(), "rev-parse", defaultBranch());
    const to = moveIntegration({ "lib/a.ts": "export const a = 2;\n" });
    const session = createSession({ projectId: PROJECT, userId: "u-admin", initialPrompt: "Do it" });
    const run = (args: string[]) => defaultCheckoutRunner({ projectId: PROJECT, cwd: shared(), command: "git", args, timeoutMs: 20_000, maxStdoutBytes: MAX_READ_BYTES });
    const effects = await openMustAsk({ id: session.id, projectId: PROJECT }, run, { from, to });
    expect(effects.map(({ key }) => key)).toEqual(["unread:change"]);
  });

  it("the door to main lets nothing go", async () => {
    const to = moveIntegration({ "lib/a.ts": "export const a = 2;\n" });
    const verdict = await mayGoToMain({ projectId: PROJECT, commit: to, main: mainTip() }, { mode: "real" });
    expect(verdict.allowed).toBe(false);
    expect(verdict.reasons.join(" ")).toMatch(/could not read all of what the change since main does/);
  });
});
