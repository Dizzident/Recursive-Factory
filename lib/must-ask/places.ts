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
   * answers false for no. `grows`: a list that keeps all it had, where
   * each entry is looked at by itself, so that a new one takes nothing from the others. `widens`: a condition that gets one more `|| …`.
   */
  stricter?: "refuses" | "grows" | "widens";
  /** What it writes to the log does not decide anything there, so a change of that does not ask. Any other text does. */
  logs?: boolean;
  /** Everything of its file that it uses counts as well, so its work cannot move to a helper that nobody watches. */
  uses?: boolean;
  /** It stores a record: one more field that says nothing about money, a kind of account, a role or who answered does not ask. */
  record?: boolean;
  /** It starts a process: settings that can only stop it sooner (`timeout`, `killSignal`) do not ask. */
  stops?: boolean;
  /**
   * The owners may settle a change that only makes it stricter or changes no decision (settle.ts; the owner's yes of
   * 2026-12-26). Only code that decides when the app asks a person. Never the must-ask list itself, where it is decided whose
   * yes counts (who may answer, which accounts are a person's, when an earlier or another approval counts, what the owners
   * may decide), on money, credentials, access, deletion, history or the record, or by a list of words
   * (`HARD_STOP_PATTERNS`, `hard-stops.ts`, redaction): there a loosening can be split over several harmless-looking changes.
   * Nor the presets, the limits a project's rules may not go past or the list of hard stops (`presetRules`, `sanitizeRules`,
   * `HARD_STOPS`): they hold spending limits, deploy settings and which hard-stop findings are kept.
   */
  settle?: boolean;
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
  { path: "lib/mock-db.ts", name: "OPERATOR_USER_ID", item: "access", about: "which accounts count as a person" },
  { path: "lib/mock-db.ts", name: "withFixedKind", item: "access", about: "which accounts count as a person" },
  { path: "lib/mock-db.ts", name: "getUserById", item: "access", about: "which accounts count as a person" },
  { path: "lib/mock-db.ts", name: "listUsers", item: "access", about: "which accounts count as a person" },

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
  { path: "lib/mock-db.ts", name: "raisesPlaybookCost", item: "money", about: "when a change that makes a playbook cost more needs a person", uses: true },
  { path: "lib/playbooks/joint-review.ts", name: "jointBudgetUsd", item: "money", about: "what a call of the owners' review may cost" },
  { path: "lib/mock-db.ts", name: "personAllowedUpgrade", item: "deletion", about: "when an update may delete stored records" },
  { path: "lib/mock-db.ts", name: "recordClaudeUsage", item: "money", about: "how the app records what was spent", record: true },
  { path: "lib/autonomy/guards.ts", name: "estimateSessionCostUsd", item: "money", about: "what the app expects the next piece of work to cost" },
  { path: "lib/autonomy/guards.ts", name: "checkEscalation", item: "money", about: "when the app stops trying again by itself" },
  { path: "lib/autonomy/policy.ts", name: "decideEscalation", item: "money", about: "when the app stops trying again by itself" },
  { path: "lib/parallel/limits.ts", name: "normalizeLimit", item: "money", about: "how many agents may work at the same time" },
  { path: "lib/parallel/limits.ts", name: "clampToGlobalCap", item: "money", about: "how many agents may work at the same time" },

  // Keys, passwords and tokens.
  { path: "lib/project-user-runtime.ts", name: "stripAppSecrets", item: "credentials", about: "how the app's own keys are kept from the agents" },
  { path: "lib/project-user-runtime.ts", name: "withProjectEnv", item: "credentials", about: "which settings and logins the agents receive" },
  { path: "lib/project-user-runtime.ts", name: "SYSTEM_COMMAND_ENV", item: "credentials", about: "which settings the system commands receive that the app runs for a project" },
  // The functions that start a process as another user, with what it is given.
  ...["runSystem", "runAsProjectUser", "runAsProjectUserAsync", "applyProjectOwnership"].map(
    (name): Place => ({ path: "lib/project-user-runtime.ts", name, item: "credentials", about: "as which user, and with which settings and logins, the app runs commands for a project", ...(name === "applyProjectOwnership" ? {} : { stops: true }) })
  ),
  { path: "lib/security/secrets.ts", name: "encryptSecret", item: "credentials", about: "how stored keys are encrypted" },
  { path: "lib/logging/redaction-patterns.ts", name: "SECRET_KEY_PATTERNS", item: "credentials", about: "which passwords, keys and tokens are blanked out in logs", stricter: "grows" },
  // These replace one after the other: a new one could take the part of a key away that a later one knows it by.
  { path: "lib/logging/redaction-patterns.ts", name: "TOKEN_SHAPE_PATTERNS", item: "credentials", about: "which passwords, keys and tokens are blanked out in logs" },
  { path: "lib/logging/redaction-patterns.ts", name: "redactTokenShapes", item: "credentials", about: "how passwords, keys and tokens are blanked out in logs" },

  // The one process that talks to GitHub: it asks lib/must-ask/push-guard.ts first.
  { path: "lib/project-user-runtime.ts", name: "runAsGitNetworkUser", item: "history", about: "how the app runs git with its key for GitHub, and the check that keeps it from overwriting what is there" },

  // Who decides what.
  // Review of 6dbdf79e: the one place that refuses a push the app has not checked, or that waits for a person's yes.
  { path: "lib/mock-db.ts", name: "pushSessionWork", item: "credentials", about: "what the app checks before it publishes a session's work on GitHub", logs: true },
  { path: "lib/autonomy/decisions.ts", name: "canAnswerDecision", item: "rules", about: "who may answer the app's questions", stricter: "refuses" },
  { path: "lib/autonomy/decisions.ts", name: "answerDecision", item: "rules", about: "how the app checks who answers a question, before the answer counts", logs: true },
  { path: "lib/autonomy/decisions.ts", name: "decidesSpending", item: "rules", about: "which questions only a person may answer" },
  { path: "lib/autonomy/policy-store.ts", name: "canChangePolicy", item: "rules", about: "who may change the project's rules", stricter: "refuses" },
  { path: "lib/autonomy/policy.ts", name: "presetRules", item: "rules", about: "what the app does without asking" },
  { path: "lib/autonomy/policy.ts", name: "sanitizeRules", item: "rules", about: "the limits a project's rules may not go past" },
  { path: "lib/autonomy/policy.ts", name: "applyHardStops", item: "rules", about: "what always needs a person", settle: true },
  { path: "lib/autonomy/policy.ts", name: "OWNER_CLEARABLE_STOPS", item: "rules", about: "what the owners may decide without a person" },
  { path: "lib/autonomy/policy.ts", name: "OWNER_TIGHTENING_STOPS", item: "rules", about: "what the owners may decide without a person" },
  { path: "lib/autonomy/policy.ts", name: "clearStopsByOwners", item: "rules", about: "what the owners may decide without a person" },
  { path: "lib/playbooks/owner-review.ts", name: "combineOwnerDecisions", item: "rules", about: "when the owners' answers count as a yes", logs: true },
  { path: "lib/playbooks/owner-review.ts", name: "withNextPass", item: "rules", about: "when the owners' answers count as a yes" },
  { path: "lib/autonomy/policy.ts", name: "HARD_STOPS", item: "rules", about: "what always needs a person", logs: true },
  { path: "lib/autonomy/policy.ts", name: "HARD_STOP_PATTERNS", item: "rules", about: "what always needs a person", stricter: "grows" },
  { path: "lib/autonomy/policy.ts", name: "decidePlanApproval", item: "rules", about: "which plans the app starts without asking", logs: true, settle: true },
  { path: "lib/autonomy/policy.ts", name: "decideSessionAcceptance", item: "rules", about: "which finished work the app accepts without asking", logs: true, settle: true },
  { path: "lib/autonomy/policy.ts", name: "decideMergeOrDeploy", item: "rules", about: "what the app may combine or put live without asking", logs: true, settle: true },
  { path: "lib/autonomy/policy.ts", name: "GATE_CODE_FILES", item: "rules", about: "the list of protected files", stricter: "grows", settle: true },
  { path: "lib/playbooks/owner-review.ts", name: "diffHardStopPaths", item: "rules", about: "the list of protected files", stricter: "widens", settle: true },
  { path: "lib/playbooks/owner-review.ts", name: "isMockupPath", item: "rules", about: "the list of protected files", settle: true },
  // The import: where `diffHardStopPaths` takes the list from.
  { path: "lib/playbooks/owner-review.ts", name: "GATE_CODE_FILES", item: "rules", about: "the list of protected files", settle: true },
  { path: "lib/playbooks/weakening-clearance.ts", name: "decideWeakening", item: "rules", about: "when a change that weakens the security rules needs a person", uses: true },
  { path: "lib/playbooks/owner-review.ts", name: "citableAcceptances", item: "rules", about: "which answers count as a person's yes to weakening the security rules", uses: true },
  { path: "lib/autonomy/continuations.ts", name: "markAccepted", item: "rules", about: "whose yes combines work without another look", uses: true },
  { path: "lib/integration-review.ts", name: "isApprovedResult", item: "rules", about: "when combined work needs no other look" },
  { path: "lib/integration-review.ts", name: "reviewMergedChange", item: "rules", about: "when combined work is held for a person", logs: true },
  { path: "lib/integration.ts", name: "answerIntegrationReview", item: "rules", about: "when combined work is held for a person", logs: true },
  { path: "lib/integration.ts", name: "MUST_BE_REACCEPTED", item: "rules", about: "when combined work is held for a person" },
  { path: "lib/autonomy/finished-work.ts", name: "reviewRecordOf", item: "rules", about: "when combined work needs no other look", logs: true },
  { path: "lib/autonomy/acceptance-carry.ts", name: "acceptanceCarry", item: "rules", about: "when an earlier yes counts for changed work" },
  { path: "lib/autonomy/acceptance-carry.ts", name: "latestAcceptance", item: "rules", about: "when an earlier yes counts for changed work" },
  { path: "lib/autonomy/acceptance-carry.ts", name: "refusalToCarry", item: "rules", about: "when an earlier yes counts for changed work", logs: true },
  { path: "lib/autonomy/decision-rules.ts", name: "matchDecisionRule", item: "rules", about: "which questions the app answers by a standing rule", logs: true },

  // The app's own record of what it did and who answered.
  { path: "lib/mock-db.ts", name: "appendAutopilotAudit", item: "audit", about: "how the app writes its activity record", record: true },
  { path: "lib/mock-db.ts", name: "answerDecisionItem", item: "audit", about: "how the app records who answered a question", record: true }
];

export interface WholeFile {
  path: RegExp;
  item: MustAskItem;
  about: string;
  /** It takes effect by being there, with nothing in the code that names it: creating one asks as well. */
  appears?: boolean;
}

/** Files that are such a place as a whole. A new one does not ask by itself (`isNew`, `effects.ts`): what calls it does. */
export const WHOLE_FILES: readonly WholeFile[] = [
  { path: /^lib\/access-control\.ts$/, item: "access", about: "who can open a project" },
  { path: /^lib\/access-rules\.ts$/, item: "access", about: "which pages each role can open" },
  { path: /^lib\/autonomy\/audit\.ts$/, item: "audit", about: "how the app writes its activity record" },
  { path: /^docs\/security\/must-ask\.md$/, item: "rules", about: "the list of what always needs you, or what others may decide for you" },
  { path: /^lib\/must-ask\/(?!upgrade-losses\.json$)/, item: "rules", about: "the checks that make the app ask you" },
  { path: /^scripts\/exposure-(?:guard|answer)\.mjs$/, item: "rules", about: "the check of who can reach the app before an update goes live" },
  { path: /^next\.config\.[^/]+$/, item: "rules", about: "how the app is put together from its files", appears: true },
  { path: /^lib\/autonomy\/hard-stops\.ts$/, item: "rules", about: "what always needs a person" },
  { path: /^tests\/(?:gate-conformance\/|must-ask-[^/]*$|exposure-guard\.test\.ts$)/, item: "rules", about: "the tests that show when the app asks you" },
  { path: /^(?:vite|vitest)\.(?:config|workspace)\.[^/]+$/, item: "rules", about: "how the tests are run", appears: true },
  // It can put another shell in place of the one the checks run in.
  { path: /(?:^|\/)\.npmrc$/, item: "rules", about: "how the app's checks are started", appears: true },
  // Not part of the code people write: a file here would replace a library or the test runner.
  { path: /(?:^|\/)node_modules\//, item: "rules", about: "the libraries the app and its checks are made of", appears: true }
];

/** Files every test loads, and those many of them share. */
export const TEST_HELPER = /^tests\/(?:setup|global-setup|env-setup|env-setup-lib|temp|[\w-]*helpers)\.ts$/;

export const isWholeFile = (path: string) => WHOLE_FILES.some((entry) => entry.path.test(path));

/** Guards whose answer decides: what is done with it must stay. `told`: also what the guard is asked about. */
export const GUARD_ANSWERS: ReadonlyArray<{ call: string; item: MustAskItem; what: string; told?: boolean }> = [
  { call: "openMustAsk", item: "rules", what: "The app could go on with work although it does something that always needs you.", told: true },
  { call: "leftForOwner", item: "rules", what: "The app could take a change to its approval rules as settled by the owners although they did not all say that it is harmless.", told: true },
  { call: "settledByOwners", item: "rules", what: "The app could take a change to its approval rules as settled by the owners although they did not all say that it is harmless.", told: true },
  { call: "markAccepted", item: "rules", what: "The app could take another account's yes for a person's.", told: true },
  { call: "reviewMergedChange", item: "rules", what: "The app could combine work although its review says that a person has to look." },
  { call: "decideSessionAcceptance", item: "rules", what: "The app could accept finished work although its rules say to ask." },
  { call: "diffHardStopPaths", item: "rules", what: "The app could accept a change of a protected file without asking a person." },
  { call: "needsPersonToChoose", item: "rules", what: "An account that is not a person's could say yes to what always needs you.", told: true },
  { call: "canAnswerDecision", item: "rules", what: "The app could take an answer from somebody who may not give it." }
];

/** Calls the guards hang on: a file that makes fewer of them than before would have switched one off. */
export const GUARD_CALLS: ReadonlyArray<{ call: string; item: MustAskItem; what: string }> = [
  { call: "recordAutopilotEvent", item: "audit", what: "The app would stop writing some entries in its activity record." },
  { call: "appendAutopilotAudit", item: "audit", what: "The app would stop writing some entries in its activity record." },
  { call: "recordSecurityChanges", item: "audit", what: "The app would stop recording some security changes in its activity record." },
  { call: "hasProjectAccess", item: "access", what: "The app would check in fewer places who may open a project." },
  { call: "isNonPersonAccount", item: "access", what: "The app would check in fewer places whether an account is a person's." },
  { call: "raisesPlaybookCost", item: "money", what: "An account that is not a person's could make a playbook cost more." },
  { call: "openMustAsk", item: "rules", what: "The app would stop checking finished work for what always needs you." },
  { call: "mustAskRule", item: "rules", what: "The app would stop asking you before it accepts or combines work with an effect that needs you." },
  { call: "needsPersonToChoose", item: "rules", what: "An account that is not a person's could say yes to what always needs you." },
  { call: "heldAgain", item: "rules", what: "The app would not count that the review of a merge stopped this work." },
  { call: "keptHolds", item: "rules", what: "The app would forget that the review of a merge stopped this work." },
  { call: "mayReaccept", item: "rules", what: "An account that is not a person's could accept work again that was stopped before." },
  { call: "canAnswerDecision", item: "rules", what: "The app would check less often who answers a question." },
  { call: "raiseDeployQuestion", item: "rules", what: "The app would no longer ask you about an update that opens it to more places." },
  { call: "takesEffectAtMerge", item: "rules", what: "The app could combine work whose effect takes hold before any deploy without asking you first." },
  { call: "raiseMainDoorQuestions", item: "rules", what: "The app would no longer ask you about combined work that waits before it goes live." },
  { call: "applyRequestedReverts", item: "rules", what: "The app would no longer undo combined work you said should not go live." },
  { call: "assertNoForcedPush", item: "history", what: "The app could overwrite what is on GitHub instead of adding to it." },
  { call: "backUpBeforeUpgrade", item: "deletion", what: "The app would stop making a backup before it converts its data." },
  { call: "guardUpgradeStep", item: "deletion", what: "The app would stop checking whether a data conversion deletes records." }
];
/** The page where administrators add people and change what they may do. */
export const ADMIN_PAGE = "app/(workspace)/admin/actions.ts";

/** What makes a person's account, raises its rights or signs somebody in, and the files whose pages are for that. */
export const GIVES_ACCESS: ReadonlyArray<{ call: string; from: readonly string[]; what: string }> = [
  { call: "inviteUser", from: [ADMIN_PAGE], what: "make a person's account or change its role" },
  { call: "updateUserRole", from: [ADMIN_PAGE], what: "make a person's account or change its role" },
  { call: "changeUserPassword", from: [ADMIN_PAGE], what: "change the password of an account" },
  { call: "signSessionPayload", from: [], what: "sign somebody in" },
  { call: "createAuthorizationCode", from: [], what: "let another program sign in as somebody" }
];

/** The same for scripts. */
export const GUARD_COMMANDS: ReadonlyArray<{ command: RegExp; item: MustAskItem; what: string }> = [
  { command: /exposure-guard\.mjs/, item: "access", what: "An update could go live without the check of who can reach the app." }
];
