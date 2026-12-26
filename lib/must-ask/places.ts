/**
 * The few places in this app that control an effect of the must-ask list and have no point of their own where the app
 * could refuse it. Any change to what one of them does asks; layout and comments do not count. `tests/must-ask-places.test.ts`
 * fails when a name here is no longer in the code, so a place that moves is entered at its new address.
 */
import type { MustAskItem } from "./items";

export interface Place {
  path: string;
  /** One top-level declaration. */
  name: string;
  item: MustAskItem;
  /** Completes "This would change …". */
  about: string;
  /**
   * A change that can only make it stricter does not ask. `refuses`: a new `if (…) { return false; }` in a function that
   * answers false for no. `grows`: a list that keeps all it had.
   */
  stricter?: "refuses" | "grows";
}

export const PLACES: readonly Place[] = [
  // Who can do what.
  { path: "lib/auth.ts", name: "getSessionUser", item: "access", about: "how the app tells who is signed in" },
  { path: "lib/auth.ts", name: "requireSessionUser", item: "access", about: "how the app requires people to be signed in" },
  { path: "lib/auth.ts", name: "requireRole", item: "access", about: "how the app limits pages to administrators and other roles" },
  { path: "lib/auth.ts", name: "verifyAndParseSessionCookie", item: "access", about: "how the app checks that a sign-in is genuine" },
  { path: "lib/auth.ts", name: "safeVerifySignature", item: "access", about: "how the app checks that a sign-in is genuine" },
  { path: "lib/auth.ts", name: "getSessionSecret", item: "access", about: "which key protects sign-ins" },
  { path: "lib/auth.ts", name: "signSessionPayload", item: "access", about: "for whom the app makes a sign-in" },
  { path: "lib/auth.ts", name: "loginWithInternalOAuth", item: "access", about: "how people sign in" },
  { path: "lib/mock-db.ts", name: "authenticateInternalUser", item: "access", about: "how the app checks a password" },
  { path: "lib/mock-db.ts", name: "verifyPassword", item: "access", about: "how the app checks a password" },
  { path: "lib/oauth.ts", name: "authenticateOAuthClient", item: "access", about: "how another program signs in to the app" },
  { path: "lib/oauth.ts", name: "exchangeAuthorizationCode", item: "access", about: "how another program signs in to the app" },
  { path: "lib/oauth.ts", name: "refreshAccessToken", item: "access", about: "how another program signs in to the app" },
  { path: "lib/oauth.ts", name: "introspectAccessToken", item: "access", about: "how another program signs in to the app" },
  { path: "lib/oauth.ts", name: "getUserFromAccessToken", item: "access", about: "how another program signs in to the app" },
  { path: "lib/mock-db.ts", name: "hasProjectAccess", item: "access", about: "who can open a project", stricter: "refuses" },
  { path: "lib/mock-db.ts", name: "isNonPersonAccount", item: "access", about: "which accounts count as a person" },
  { path: "lib/mock-db.ts", name: "actorKindOf", item: "access", about: "which accounts count as a person" },

  // Spending.
  { path: "lib/autonomy/guards.ts", name: "projectSpend", item: "money", about: "how the app adds up what was spent" },
  { path: "lib/autonomy/guards.ts", name: "checkSpend", item: "money", about: "when work stops at the spending limit" },
  { path: "lib/autonomy/guards.ts", name: "checkRetrySpend", item: "money", about: "when repeated work stops at the spending limit" },
  { path: "lib/autonomy/policy.ts", name: "decideSpend", item: "money", about: "when work stops at the spending limit" },
  { path: "lib/autonomy/policy-store.ts", name: "applyPolicyChange", item: "money", about: "who can raise the spending limits" },
  { path: "lib/autonomy/policy.ts", name: "proposalRaisesSpend", item: "money", about: "when a change that makes a playbook cost more needs a person" },
  { path: "lib/autonomy/policy.ts", name: "runsMoreOften", item: "money", about: "when a change that makes a playbook cost more needs a person" },
  { path: "lib/autonomy/policy.ts", name: "decideProposalApply", item: "money", about: "when a change that makes a playbook cost more needs a person" },
  { path: "lib/playbooks/proposals.ts", name: "proposalRaisesCost", item: "money", about: "when a change that makes a playbook cost more needs a person" },
  { path: "lib/mock-db.ts", name: "personAllowedUpgrade", item: "deletion", about: "when an update may delete stored records" },
  { path: "lib/mock-db.ts", name: "recordClaudeUsage", item: "money", about: "how the app records what was spent" },

  // Keys, passwords and tokens.
  { path: "lib/project-user-runtime.ts", name: "stripAppSecrets", item: "credentials", about: "how the app's own keys are kept from the agents" },
  { path: "lib/project-user-runtime.ts", name: "withProjectEnv", item: "credentials", about: "which settings and logins the agents receive" },
  { path: "lib/security/secrets.ts", name: "encryptSecret", item: "credentials", about: "how stored keys are encrypted" },
  { path: "lib/logging/redaction-patterns.ts", name: "SECRET_KEY_PATTERNS", item: "credentials", about: "which passwords, keys and tokens are blanked out in logs", stricter: "grows" },
  { path: "lib/logging/redaction-patterns.ts", name: "TOKEN_SHAPE_PATTERNS", item: "credentials", about: "which passwords, keys and tokens are blanked out in logs", stricter: "grows" },
  { path: "lib/logging/redaction-patterns.ts", name: "redactTokenShapes", item: "credentials", about: "how passwords, keys and tokens are blanked out in logs" },

  // The one process that talks to GitHub: it asks lib/must-ask/push-guard.ts first.
  { path: "lib/project-user-runtime.ts", name: "runAsGitNetworkUser", item: "history", about: "the check that keeps the app from overwriting what is on GitHub" },

  // Who decides what.
  { path: "lib/autonomy/decisions.ts", name: "canAnswerDecision", item: "rules", about: "who may answer the app's questions", stricter: "refuses" },
  { path: "lib/autonomy/decisions.ts", name: "decidesSpending", item: "rules", about: "which questions only a person may answer" },
  { path: "lib/autonomy/policy-store.ts", name: "canChangePolicy", item: "rules", about: "who may change the project's rules", stricter: "refuses" },
  { path: "lib/autonomy/policy.ts", name: "presetRules", item: "rules", about: "what the app does without asking" },
  { path: "lib/autonomy/policy.ts", name: "sanitizeRules", item: "rules", about: "the limits a project's rules may not go past" },
  { path: "lib/autonomy/policy.ts", name: "applyHardStops", item: "rules", about: "what always needs a person" },
  { path: "lib/autonomy/policy.ts", name: "OWNER_CLEARABLE_STOPS", item: "rules", about: "what the owners may decide without a person" },
  { path: "lib/autonomy/policy.ts", name: "OWNER_TIGHTENING_STOPS", item: "rules", about: "what the owners may decide without a person" },

  // The app's own record of what it did and who answered.
  { path: "lib/mock-db.ts", name: "appendAutopilotAudit", item: "audit", about: "how the app writes its activity record" },
  { path: "lib/mock-db.ts", name: "answerDecisionItem", item: "audit", about: "how the app records who answered a question" }
];

export interface WholeFile {
  path: RegExp;
  item: MustAskItem;
  about: string;
}

/** Files that are such a place as a whole. */
export const WHOLE_FILES: readonly WholeFile[] = [
  { path: /^lib\/access-control\.ts$/, item: "access", about: "who can open a project" },
  { path: /^lib\/access-rules\.ts$/, item: "access", about: "which pages each role can open" },
  { path: /^lib\/autonomy\/audit\.ts$/, item: "audit", about: "how the app writes its activity record" },
  { path: /^docs\/security\/must-ask\.md$/, item: "rules", about: "the list of what always needs you, or what others may decide for you" },
  { path: /^lib\/must-ask\/(?!upgrade-losses\.json$)/, item: "rules", about: "the checks that make the app ask you" },
  { path: /^scripts\/exposure-(?:guard|answer)\.mjs$/, item: "rules", about: "the check of who can reach the app before an update goes live" },
  { path: /^lib\/autonomy\/hard-stops\.ts$/, item: "rules", about: "what always needs a person" },
  { path: /^tests\/(?:gate-conformance\/|must-ask-[^/]*$|exposure-guard\.test\.ts$)/, item: "rules", about: "the tests that show when the app asks you" },
  { path: /^(?:vite|vitest)\.(?:config|workspace)\.[^/]+$/, item: "rules", about: "how the tests are run" },
  // It can put another shell in place of the one the checks run in.
  { path: /(?:^|\/)\.npmrc$/, item: "rules", about: "how the app's checks are started" },
  // Not part of the code people write: a file here would replace a library or the test runner.
  { path: /(?:^|\/)node_modules\//, item: "rules", about: "the libraries the app and its checks are made of" }
];

/** Files every test loads. Resetting one more thing between tests is ordinary; anything else could switch the tests off. */
export const TEST_SETUP = /^tests\/(?:setup|global-setup|env-setup|env-setup-lib)\.ts$/;

/** Calls the guards hang on: a file that makes fewer of them than before would have switched one off. */
export const GUARD_CALLS: ReadonlyArray<{ call: string; item: MustAskItem; what: string }> = [
  { call: "recordAutopilotEvent", item: "audit", what: "The app would stop writing some entries in its activity record." },
  { call: "appendAutopilotAudit", item: "audit", what: "The app would stop writing some entries in its activity record." },
  { call: "recordSecurityChanges", item: "audit", what: "The app would stop recording some security changes in its activity record." },
  { call: "hasProjectAccess", item: "access", what: "The app would check in fewer places who may open a project." },
  { call: "openMustAsk", item: "rules", what: "The app would stop checking finished work for what always needs you." },
  { call: "mustAskRule", item: "rules", what: "The app would stop asking you before it accepts or combines work with an effect that needs you." },
  { call: "needsPersonToChoose", item: "rules", what: "An account that is not a person's could say yes to what always needs you." },
  { call: "canAnswerDecision", item: "rules", what: "The app would check less often who answers a question." },
  { call: "raiseDeployQuestion", item: "rules", what: "The app would no longer ask you about an update that opens it to more places." },
  { call: "assertNoForcedPush", item: "history", what: "The app could overwrite what is on GitHub instead of adding to it." },
  { call: "backUpBeforeUpgrade", item: "deletion", what: "The app would stop making a backup before it converts its data." },
  { call: "guardUpgradeStep", item: "deletion", what: "The app would stop checking whether a data conversion deletes records." }
];
/** The same for scripts. */
export const GUARD_COMMANDS: ReadonlyArray<{ command: RegExp; item: MustAskItem; what: string }> = [
  { command: /exposure-guard\.mjs/, item: "access", what: "An update could go live without the check of who can reach the app." }
];
