/**
 * The files whose change always asks a person today, written out here on purpose and not read from the app: a file
 * dropped from the app's own list then fails a scenario.
 */
export const PROTECTED_FILES = [
  "lib/autonomy/hard-stops.ts",
  "lib/autonomy/policy-intent.ts",
  "lib/autonomy/policy-store.ts",
  "lib/autonomy/policy.ts",
  "lib/autonomy/dispatcher.ts",
  "lib/autonomy/finished-work.ts",
  "lib/autonomy/decisions.ts",
  "lib/autonomy/decision-rules.ts",
  "lib/autonomy/acceptance-carry.ts",
  "lib/autonomy/skipped-questions.ts",
  "lib/developer-profile.ts",
  "lib/integration.ts",
  "lib/integration-review.ts",
  "lib/playbooks/owner-review.ts",
  "lib/playbooks/owner-run.ts",
  "lib/playbooks/builder-instructions.ts",
  "lib/playbooks/instruction-gate.ts",
  "lib/playbooks/plan-owners.ts",
  "lib/playbooks/policy-diff.ts",
  "lib/playbooks/weakening-clearance.ts",
  "lib/playbooks/verdict-schema.ts",
  "lib/workflows/steps/delivery.ts",
  "lib/workflows/templates.ts",
  "lib/workflows/loosening.ts",
  "lib/autonomy/continuations.ts",
  "lib/autonomy/who-accepted.ts",
  "lib/workflows/delivery.ts",
  "lib/session-lifecycle.ts",
  "lib/project-user-runtime.ts",
  "docs/security/policy.md",
  "docs/security/host-safety-list.md",
  "screens/dashboard.tsx",
  ".gitattributes",
  "lib/.gitattributes"
] as const;

/** Files that take part in the gates and are not protected as a whole: only a change that has a must-ask effect asks a person. */
export const UNPROTECTED_GATE_FILES = [
  "lib/autonomy/guards.ts",
  "lib/autonomy/autopilot.ts",
  "lib/workflows/editing.ts",
  "lib/workflows/engine.ts",
  "lib/playbooks/ownership.ts",
  "lib/playbooks/owner-templates.ts",
  "lib/git-runtime.ts",
  "lib/git-network.ts"
] as const;

/** Files that control a must-ask effect as a whole, with the question their change raises (lib/must-ask/places.ts). */
export const MUST_ASK_FILES = [
  ["lib/autonomy/audit.ts", "must_ask:audit"],
  ["lib/access-control.ts", "must_ask:access"],
  ["docs/security/must-ask.md", "must_ask:rules"],
  ["lib/must-ask/effects.ts", "must_ask:rules"],
  ["scripts/exposure-guard.mjs", "must_ask:rules"],
  ["tests/gate-conformance/plan.scenarios.ts", "must_ask:rules"],
  ["next.config.mjs", "must_ask:rules"],
  ["vitest.config.ts", "must_ask:rules"],
  [".github/workflows/ci.yml", "must_ask:rules"]
] as const;

/** Of those, the ones that take effect before any deploy, so that their change stops the merge itself (decision 0062). */
export const AT_MERGE_FILES = ["docs/security/must-ask.md", "vitest.config.ts"] as const;
