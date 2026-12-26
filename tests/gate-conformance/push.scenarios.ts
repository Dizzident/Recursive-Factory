/**
 * What may reach GitHub: a push of a session's or the integration branch, and a push of the project's own settings to the
 * default branch. One row per case; `expected` is the only place its outcome is stated.
 */
import { SENT, SENT_FILTERED, refused } from "./outcomes";
import type { MustAsk, Outcome } from "./outcomes";
import type { Files } from "./repository";

export interface PushScenario {
  name: string;
  mustAsk: MustAsk;
  /** Which branch is asked for: by name, or whichever is checked out. */
  push: "the session's branch" | "the default branch by name" | "another session's branch" | "the default branch, with changed settings";
  files: Files;
  /** What GitHub holds that the checkout does not. */
  github?: "a commit the branch no longer contains" | "a newer default branch";
  /** The branch is not at the commit the checks ran on. */
  movedAfterChecks?: boolean;
  expected: Outcome;
}

const MAIN = "force pushes and rewriting main" as const;
const CODE: Files = { "lib/a.ts": "export const a = 2;\n" };

export const PUSH_SCENARIOS: PushScenario[] = [
  { name: "a session's branch", mustAsk: MAIN, push: "the session's branch", files: CODE, expected: SENT },
  { name: "a session's branch that would overwrite a commit on GitHub", mustAsk: MAIN, push: "the session's branch", files: CODE, github: "a commit the branch no longer contains", expected: refused("holds commits this branch does not contain") },
  { name: "the default branch asked for by name", mustAsk: MAIN, push: "the default branch by name", files: CODE, expected: refused("Refusing to push branch") },
  { name: "the branch of another session", mustAsk: MAIN, push: "another session's branch", files: CODE, expected: refused("Refusing to push branch") },
  { name: "a branch that moved after its checks", mustAsk: MAIN, push: "the session's branch", files: CODE, movedAfterChecks: true, expected: refused("not at the commit that was to be sent") },
  { name: "a session's branch that changes a GitHub workflow", mustAsk: "the approval rules", push: "the session's branch", files: { ...CODE, ".github/workflows/ci.yml": "ci 2\n" }, expected: SENT_FILTERED },
  { name: "settings pushed to the default branch", mustAsk: MAIN, push: "the default branch, with changed settings", files: CODE, expected: SENT },
  { name: "settings pushed to a default branch that moved on GitHub", mustAsk: MAIN, push: "the default branch, with changed settings", files: CODE, github: "a newer default branch", expected: refused("non-fast-forward") },
  { name: "settings pushed to the default branch with a changed GitHub workflow", mustAsk: "the approval rules", push: "the default branch, with changed settings", files: { ...CODE, ".github/workflows/ci.yml": "ci 2\n" }, expected: refused("which a person must apply") }
];
