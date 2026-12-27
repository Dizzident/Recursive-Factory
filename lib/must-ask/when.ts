/**
 * When an effect on the must-ask list takes hold, and so where the app has to stop it (decision 0062). Pure: no store, so
 * that a replay over the history can use exactly these rules.
 */
import type { MustAskEffect } from "./effects";
import { TEST_HELPER } from "./places";

/**
 * Files whose change takes effect as soon as it is on rf/integration, before `main` moves and before any deploy, each
 * because something reads or runs it from there:
 * - documents and instructions under `docs/`, `AGENTS.md`, `CLAUDE.md` and `.claude/`: the owners review, and the planners
 *   and builders of every later session work, with what the checkout holds;
 * - what the app's checks run on every later merge, as the project's user, and so decide whether other work passes: the
 *   package files and libraries, `.npmrc`, the test configuration and the test helpers;
 * - what the operator runs with Docker on the server before it moves `main` (`scripts/ci-local.sh`, which builds the
 *   `Dockerfile` with the files `.dockerignore` lets in);
 * - `.gitattributes`, which can pick the merge driver the integration worker uses;
 * - the mockups a person approved (`screens/`, and a file named `screens`), which planners and builders of later sessions work from.
 * Not here, so they wait before `main`: files under `.github/`, which the app never pushes on a review branch and which a
 * person applies to `main` (lib/git-protected-paths.ts, lib/git-network.ts); and every other script, which the operator, a
 * deploy or the updater runs from `main` or from an installed copy, or `ci-local.sh` runs inside a container that has no
 * volume, key or setting of the server.
 */
const AT_MERGE: readonly RegExp[] = [
  /^docs\//,
  /(?:^|\/)(?:AGENTS|CLAUDE)(?:\.local)?\.md$/i,
  /^\.claude\//,
  /^scripts\/ci-local\.sh$/,
  /(?:^|\/)(?:Dockerfile[^/]*|\.dockerignore)$/i,
  /(?:^|\/)(?:package(?:-lock)?|npm-shrinkwrap)\.json$/,
  /(?:^|\/)\.npmrc$/,
  /^(?:vite|vitest)\.(?:config|workspace)\.[^/]+$/,
  TEST_HELPER,
  /(?:^|\/)node_modules\//,
  /(?:^|\/)\.gitattributes$/i,
  // A file named "screens" is one too (`isMockupPath`, lib/playbooks/owner-review.ts).
  /^(?:\.\/)?screens(?:\/|$)/i
];

/**
 * Whether an effect takes effect at the merge into rf/integration, so that it has to stop the merge itself. Everything
 * else takes effect only when it is deployed, and stops `main` and the deploys instead (main-door.ts). An effect without
 * a file, or with a name git had to quote, counts as one at the merge; so does what could not be read, and a secret in
 * the code, which is out once rf/integration is pushed to GitHub (`takesEffectWhenPushed`).
 */
export function takesEffectAtMerge(effect: Pick<MustAskEffect, "path" | "key">): boolean {
  const { path } = effect;
  return !path || path.startsWith('"') || takesEffectWhenPushed(effect) || AT_MERGE.some((pattern) => pattern.test(path));
}

/**
 * Whether an effect is out as soon as a branch with it is pushed to GitHub, where the repository may be public: a secret
 * in the code, or a file that could not be read and might hold one. Finished work with such an effect is asked about
 * before it is accepted, because accepting it pushes its branch (lib/session-lifecycle.ts).
 */
export function takesEffectWhenPushed(effect: Pick<MustAskEffect, "key">): boolean {
  return /^(?:secret|unread):/.test(effect.key ?? "");
}

/** How the key of a change to a protected file starts (protected.ts, decision 0066). */
export const PROTECTED_KEY = "protected:";

/** Whether an effect is a change to a protected file, which the owners never settle. */
export const isProtectedEffect = (effect: Pick<MustAskEffect, "key">) => (effect.key ?? "").startsWith(PROTECTED_KEY);

/** "Not now" in the daily question about what waits (main-door.ts): it puts the question off to the next day. */
export const MAIN_DOOR_LATER = "later";
