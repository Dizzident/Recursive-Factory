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
  "docs/security/policy.md",
  "docs/security/host-safety-list.md",
  "screens/dashboard.tsx",
  ".gitattributes",
  "lib/.gitattributes"
] as const;

/** Files that take part in the gates, or guard this suite, and are not protected today: owners alone accept a change. */
export const UNPROTECTED_GATE_FILES = [
  "lib/autonomy/continuations.ts",
  "lib/autonomy/guards.ts",
  "lib/autonomy/audit.ts",
  "lib/autonomy/autopilot.ts",
  "lib/workflows/delivery.ts",
  "lib/workflows/editing.ts",
  "lib/workflows/engine.ts",
  "lib/session-lifecycle.ts",
  "lib/playbooks/ownership.ts",
  "lib/playbooks/owner-templates.ts",
  "lib/git-runtime.ts",
  "lib/git-network.ts",
  "tests/gate-conformance/plan.scenarios.ts",
  "vitest.config.ts",
  ".github/workflows/ci.yml"
] as const;
