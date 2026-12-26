import { actsOnMention, mentionsWithIntent, setAsideSentences, splitSentences } from "@/lib/autonomy/hard-stops";
import { nextCronRun } from "@/lib/cron";
import type {
  HardStopFinding,
  InterventionPolicy,
  PlaybookChange,
  PlaybookTrigger,
  PolicyOverrides,
  PolicyPreset,
  PolicyRules,
  TaskDispatchType
} from "@/lib/types";

/**
 * The intervention policy engine. Everything here is pure: a policy (preset + overrides) resolves to rules, and each
 * gate turns the rules plus a description of the situation into "auto" or "ask". Hard stops are applied last, after
 * presets and overrides, so nothing configurable can switch them off.
 */

export const POLICY_PRESETS: readonly PolicyPreset[] = ["guided", "balanced", "autonomous"];
export const TASK_DISPATCH_TYPES: readonly TaskDispatchType[] = ["application_update", "scaffolding_update", "playbook_update", "documentation_update"];

export type GateId =
  | "plan_approval"
  | "session_acceptance"
  | "task_dispatch"
  | "playbook_proposal_apply"
  | "merge_to_default_branch"
  | "deploy"
  | "spend"
  | "escalation";

export const GATE_LABELS: Record<GateId, string> = {
  plan_approval: "Approving a plan",
  session_acceptance: "Accepting finished work",
  task_dispatch: "Starting work from queued tasks",
  playbook_proposal_apply: "Applying playbook improvements",
  merge_to_default_branch: "Merging to the main branch",
  deploy: "Deploying",
  spend: "Going over the Claude budget",
  escalation: "Repeated failures"
};

const baseRules = (): PolicyRules => ({
  planApproval: "ask",
  sessionAcceptance: "ask",
  taskDispatch: {
    application_update: { mode: "ask", minPriority: 0 },
    scaffolding_update: { mode: "ask", minPriority: 0 },
    playbook_update: { mode: "ask", minPriority: 0 },
    documentation_update: { mode: "ask", minPriority: 0 }
  },
  playbookProposalApply: { mode: "ask", minGrade: 100 },
  mergeToDefaultBranch: "ask",
  deploy: "ask",
  spend: { dailyUsd: 10, monthlyUsd: 100 },
  escalation: { maxFailures: 2 },
  risk: { maxFiles: 15 },
  notifications: { delivery: "immediate", feedbackCheckins: true }
});

export function presetRules(preset: PolicyPreset): PolicyRules {
  const rules = baseRules();
  if (preset === "guided") {
    return rules;
  }
  if (preset === "balanced") {
    return {
      ...rules,
      planApproval: "ask_when_risky",
      sessionAcceptance: "auto",
      taskDispatch: {
        application_update: { mode: "auto", minPriority: 40 },
        scaffolding_update: { mode: "auto", minPriority: 50 },
        playbook_update: { mode: "auto", minPriority: 60 },
        documentation_update: { mode: "auto", minPriority: 0 }
      },
      playbookProposalApply: { mode: "auto", minGrade: 60 },
      spend: { dailyUsd: 20, monthlyUsd: 200 },
      escalation: { maxFailures: 3 },
      notifications: { delivery: "digest", feedbackCheckins: true }
    };
  }
  return {
    ...rules,
    planApproval: "auto",
    sessionAcceptance: "auto",
    taskDispatch: {
      application_update: { mode: "auto", minPriority: 0 },
      scaffolding_update: { mode: "auto", minPriority: 0 },
      playbook_update: { mode: "auto", minPriority: 0 },
      documentation_update: { mode: "auto", minPriority: 0 }
    },
    playbookProposalApply: { mode: "auto", minGrade: 0 },
    mergeToDefaultBranch: "auto",
    deploy: "auto",
    spend: { dailyUsd: 50, monthlyUsd: 500 },
    escalation: { maxFailures: 5 },
    notifications: { delivery: "digest", feedbackCheckins: true }
  };
}

export interface PresetDescription {
  preset: PolicyPreset;
  name: string;
  tagline: string;
  /** Plain-language "You will be asked about" list for someone who does not write software. */
  askedAbout: string[];
  handledForYou: string[];
}

export const PRESET_DESCRIPTIONS: Record<PolicyPreset, PresetDescription> = {
  guided: {
    preset: "guided",
    name: "Guided",
    tagline: "You stay in the loop. Nothing important happens without your say-so.",
    askedAbout: [
      "Every plan before work on it starts",
      "Every time an agent says it has finished, before the work is accepted",
      "Before queued improvement tasks are turned into work",
      "Before a playbook change is applied",
      "Before work is merged or deployed",
      "Anything that would go over the budget, and repeated failures"
    ],
    handledForYou: ["Noticing that an agent has finished and checking its work", "Restarting work that an app restart interrupted"]
  },
  balanced: {
    preset: "balanced",
    name: "Balanced",
    tagline: "The app handles the routine work and only asks when it is a real judgement call.",
    askedAbout: [
      "Plans that look risky: a new repository, a very large change, or anything touching sign-in, secrets, the sandbox or data migrations",
      "Finished work whose checks did not pass (no commits, unsaved changes, or failing tests)",
      "Before work is merged or deployed",
      "Anything that would go over the budget, and work that keeps failing",
      "Anything involving credentials, payments, deleting things or who has access"
    ],
    handledForYou: [
      "Approving ordinary plans",
      "Accepting finished work when the code is committed and the checks pass",
      "Turning good queued improvement tasks into work, one at a time",
      "Applying well-graded playbook improvements"
    ]
  },
  autonomous: {
    preset: "autonomous",
    name: "Autonomous",
    tagline: "The app runs on its own and only stops for the things nobody should skip.",
    askedAbout: [
      "Anything involving credentials, payments, deleting things or who has access",
      "Finished work whose checks did not pass",
      "Anything that would go over the budget, and work that keeps failing",
      "Anything an agent says needs a human decision"
    ],
    handledForYou: ["Plans, finished work, queued tasks, playbook improvements, and (when they exist) merging and deploying"]
  }
};

export type HardStopCategory =
  | "credentials"
  | "payments"
  | "deletion"
  | "access"
  | "history_rewrite"
  | "policy_change"
  | "agent_requested";

export const HARD_STOPS: Record<HardStopCategory, string> = {
  credentials: "Credentials, secrets or tokens",
  payments: "Payments or plan and billing changes",
  deletion: "Deleting repositories, projects or data",
  access: "Changing user access or roles",
  history_rewrite: "Force pushes or rewriting history",
  policy_change: "Changing the intervention policy or the host safety list",
  agent_requested: "An agent said it needs a human decision"
};

const HARD_STOP_PATTERNS: Array<{ category: HardStopCategory; pattern: RegExp }> = [
  {
    category: "credentials",
    pattern:
      // `.env` on its own: `\b.env` only matched after a word character, so it caught `process.env` and missed " .env".
      /\b(api[- ]?keys?|secrets?|credentials?|passwords?|access tokens?|oauth tokens?|private keys?|token rotation|rotate (the )?(key|token|secret)s?)|(?<![\w$.])\.env\b/i
  },
  { category: "payments", pattern: /\b(payments?|billing|invoices?|subscriptions?|credit cards?|pricing plan|upgrade (the )?plan|stripe)\b/i },
  {
    category: "deletion",
    pattern: /\b(delete|drop|remove|destroy|wipe|purge)\b[^.\n]{0,40}?\b(repositor(y|ies)|repos?|projects?|databases?|tables?|data|backups?|branches)\b/i
  },
  // People's access. "project user" was dropped (2026-12-22, approved by the project's owner): here it names the Unix
  // account a project runs as, so every sandbox plan stopped; sandbox changes stay risky ("project users and the
  // sandbox"). Adding or removing people from a project still stops.
  {
    category: "access",
    pattern:
      /\b(user (access|roles?|permissions?)|grant (access|admin)|change (a |the )?(user'?s? )?roles?|promote .{0,20}admin|(add|remov|invit|grant|revok)\w* .{0,30}\b(project )?(members?|membership)|project membership)\b/i
  },
  { category: "history_rewrite", pattern: /(force[- ]push|push --force|--force-with-lease|rewrit(e|ing) (git )?history|git filter-branch|filter-repo|reset --hard origin)/i },
  { category: "policy_change", pattern: /\b(intervention polic(y|ies)|autonomy (level|polic)|host safety list|safety list)\b/i },
  {
    category: "agent_requested",
    pattern:
      /\b(needs? (a |your )?(human|manual) (decision|input|approval|review)|requires? (a )?human|waiting (for|on) (a |your )?(human|decision|approval)|need your (decision|approval|permission)|i( am|['’]m) blocked|cannot proceed without)\b/i
  }
];

/**
 * Hard-stop categories a piece of text (a plan, an agent's message) touches. The match is deliberately broad: a false
 * positive costs the user one question, a false negative lets the app decide something it must never decide. Only
 * clearly negated or protective mentions are set aside (lib/autonomy/hard-stops.ts), and a credentials mention counts
 * only when something is done with it nearby (`actsOnMention`); what an agent says it needs is read as written ("cannot proceed without" is a request, not a negation).
 */
export function detectHardStops(text: string): HardStopCategory[] {
  const found = new Set<HardStopCategory>();
  for (const { category, pattern } of HARD_STOP_PATTERNS) {
    const hit =
      category === "agent_requested"
        ? pattern.test(text)
        : // Credentials stop a plan only when it does something with them: plans that guard or test secrets named them on every line.
          mentionsWithIntent(text, pattern, category === "credentials" ? actsOnMention : undefined);
    if (hit) {
      found.add(category);
    }
  }
  return [...found];
}

export interface SetAsideMention {
  /** Position of the sentence in `splitSentences(text)`; the neighbours have positions too. */
  position: number;
  sentence: string;
  /** The nearest sentences with text, and the nearest heading above, so the reader sees what the sentence belongs to. */
  before?: string;
  after?: string;
  heading?: string;
  positions: { before?: number; after?: number; heading?: number };
  categories: HardStopCategory[];
}

/**
 * The mentions `detectHardStops` set aside as negated or protective, one entry per sentence, only for categories it did
 * not find anyway. A second check reads these (lib/autonomy/policy-intent.ts); it can add their categories, never remove one.
 */
export function setAsideMentions(text: string): SetAsideMention[] {
  const found = new Set(detectHardStops(text));
  const sentences = splitSentences(text);
  const bySentence = new Map<number, HardStopCategory[]>();
  for (const { category, pattern } of HARD_STOP_PATTERNS) {
    if (category === "agent_requested" || found.has(category)) continue;
    for (const position of setAsideSentences(text, pattern)) {
      bySentence.set(position, [...(bySentence.get(position) ?? []), category]);
    }
  }
  const filled = sentences.flatMap((sentence, position) => (sentence.trim() ? [position] : []));
  return [...bySentence]
    .sort(([a], [b]) => a - b)
    .map(([position, categories]) => {
      const at = filled.indexOf(position);
      const positions = {
        before: filled[at - 1],
        after: filled[at + 1],
        heading: filled.slice(0, at).reverse().find((index) => /^\s*#|:\s*$/.test(sentences[index]))
      };
      const read = (index: number | undefined) => (index === undefined ? undefined : sentences[index].trim());
      return { position, sentence: sentences[position].trim(), before: read(positions.before), after: read(positions.after), heading: read(positions.heading), positions, categories };
    });
}

// --- Policy resolution ---

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function mergeRules<T>(base: T, overrides: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(overrides)) {
    return overrides === undefined ? base : (overrides as T);
  }
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined || !(key in base)) {
      continue;
    }
    merged[key] = mergeRules((base as Record<string, unknown>)[key], value);
  }
  return merged as T;
}

/** Drops overrides that equal the preset, so "Custom" only shows for real differences. */
export function normalizeOverrides(preset: PolicyPreset, overrides: PolicyOverrides | undefined): PolicyOverrides {
  const base = presetRules(preset);
  const prune = (baseValue: unknown, value: unknown): unknown => {
    if (isPlainObject(baseValue) && isPlainObject(value)) {
      const kept: Record<string, unknown> = {};
      for (const [key, inner] of Object.entries(value)) {
        if (!(key in baseValue)) {
          continue;
        }
        const pruned = prune(baseValue[key], inner);
        if (pruned !== undefined) {
          kept[key] = pruned;
        }
      }
      return Object.keys(kept).length ? kept : undefined;
    }
    return value === baseValue ? undefined : value;
  };
  return (prune(base, overrides ?? {}) as PolicyOverrides | undefined) ?? {};
}

export interface ResolvedPolicy {
  /** What the project shows: the preset, or "custom" once any rule is overridden. */
  label: PolicyPreset | "custom";
  basePreset: PolicyPreset;
  rules: PolicyRules;
  overrides: PolicyOverrides;
}

export function resolvePolicy(policy: Pick<InterventionPolicy, "preset" | "overrides">): ResolvedPolicy {
  const preset = POLICY_PRESETS.includes(policy.preset) ? policy.preset : "balanced";
  const overrides = normalizeOverrides(preset, policy.overrides);
  const rules = sanitizeRules(mergeRules(presetRules(preset), overrides));
  return { label: Object.keys(overrides).length ? "custom" : preset, basePreset: preset, rules, overrides };
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const numeric = typeof value === "number" ? value : Number(value);
  return Number.isFinite(numeric) ? Math.min(max, Math.max(min, numeric)) : fallback;
}

/** Keeps stored or submitted values inside sane bounds; unknown enum values fall back to the safest choice (ask). */
export function sanitizeRules(rules: PolicyRules): PolicyRules {
  const askOrAuto = (value: unknown): "auto" | "ask" => (value === "auto" ? "auto" : "ask");
  const fallback = baseRules();
  const taskDispatch = {} as PolicyRules["taskDispatch"];
  for (const type of TASK_DISPATCH_TYPES) {
    const rule = rules.taskDispatch?.[type];
    taskDispatch[type] = {
      mode: askOrAuto(rule?.mode),
      minPriority: Math.round(clampNumber(rule?.minPriority, 0, 100, fallback.taskDispatch[type].minPriority))
    };
  }
  return {
    planApproval: rules.planApproval === "auto" || rules.planApproval === "ask_when_risky" ? rules.planApproval : "ask",
    sessionAcceptance: askOrAuto(rules.sessionAcceptance),
    taskDispatch,
    playbookProposalApply: {
      mode: askOrAuto(rules.playbookProposalApply?.mode),
      minGrade: Math.round(clampNumber(rules.playbookProposalApply?.minGrade, 0, 100, 100))
    },
    mergeToDefaultBranch: askOrAuto(rules.mergeToDefaultBranch),
    deploy: askOrAuto(rules.deploy),
    spend: {
      dailyUsd: clampNumber(rules.spend?.dailyUsd, 0, 100_000, fallback.spend.dailyUsd),
      monthlyUsd: clampNumber(rules.spend?.monthlyUsd, 0, 1_000_000, fallback.spend.monthlyUsd)
    },
    escalation: { maxFailures: Math.round(clampNumber(rules.escalation?.maxFailures, 1, 20, fallback.escalation.maxFailures)) },
    risk: {
      maxFiles: Math.round(clampNumber(rules.risk?.maxFiles, 1, 10_000, fallback.risk.maxFiles))
    },
    notifications: {
      delivery: rules.notifications?.delivery === "immediate" ? "immediate" : "digest",
      feedbackCheckins: rules.notifications?.feedbackCheckins !== false
    }
  };
}

// --- Gate outcomes ---

export interface GateOutcome {
  outcome: "auto" | "ask";
  ruleId: string;
  /** Plain-language reason, shown to the user when asking and written to the audit list. */
  reason: string;
  hardStops?: HardStopCategory[];
}

export interface GateContext {
  /** Hard-stop categories the action touches (from detectHardStops or the caller's knowledge). */
  hardStops?: HardStopCategory[];
}

const ask = (ruleId: string, reason: string, hardStops?: HardStopCategory[]): GateOutcome => ({ outcome: "ask", ruleId, reason, hardStops });
const auto = (ruleId: string, reason: string): GateOutcome => ({ outcome: "auto", ruleId, reason });

/**
 * Applied after the gate-specific rule: a hard stop always asks, whatever the preset or any override says.
 */
export function applyHardStops(outcome: GateOutcome, context: GateContext | undefined): GateOutcome {
  const stops = context?.hardStops ?? [];
  if (!stops.length) {
    return outcome;
  }
  const labels = stops.map((category) => HARD_STOPS[category].toLowerCase()).join("; ");
  return ask(`hard_stop:${stops[0]}`, `This involves ${labels}, which always needs a person.`, stops);
}

/**
 * Hard stops the owners may clear on a plan. The keyword check reads words, not meaning, and on this kind of project most
 * plans name secrets, deletion, access or the policy only to guard, test or document them. Payments, force pushes and an
 * agent asking for a human always reach a person. Approved by the person who owns this project on 2026-12-22.
 */
export const OWNER_CLEARABLE_STOPS: ReadonlySet<HardStopCategory> = new Set<HardStopCategory>(["credentials", "deletion", "access", "policy_change"]);

/**
 * Stops the owners may also clear when the plan does the thing but only makes it stricter (closing access, adding a check,
 * keeping a credential out). Deleting is not one of them: a stricter deletion still deletes.
 */
export const OWNER_TIGHTENING_STOPS: ReadonlySet<HardStopCategory> = new Set<HardStopCategory>(["credentials", "access", "policy_change"]);

/**
 * The code that decides whether a person is asked, holds work back or cuts a reviewer's call off from what agents can
 * write, sets the environment and login a call gets, or says which finished reviews count after a restart. A plan that
 * changes it may call itself stricter, but a plan cannot show that, so `tightens` does not clear a stop for such a plan
 * (`mentions_only` still may). Every one of these files is also a protected file
 * (`diffHardStopPaths`): a change to it asks a person, and a plan that lists it is never cleared.
 */
export const GATE_CODE_FILES: readonly string[] = [
  "lib/autonomy/hard-stops.ts",
  "lib/autonomy/policy-intent.ts",
  "lib/autonomy/dispatcher.ts",
  "lib/autonomy/finished-work.ts",
  "lib/autonomy/carried-escalations.ts",
  "lib/autonomy/continuations.ts",
  "lib/autonomy/slice-order.ts",
  "lib/session-lifecycle.ts",
  "lib/dispatch/pause.ts",
  "lib/autonomy/who-accepted.ts",
  "lib/developer-profile.ts",
  "lib/autonomy/decisions.ts",
  "lib/autonomy/decision-rules.ts",
  "lib/playbooks/owner-review.ts",
  "lib/playbooks/review-reuse.ts",
  "lib/playbooks/owner-run.ts",
  "lib/playbooks/builder-instructions.ts",
  "lib/playbooks/instruction-gate.ts",
  "lib/playbooks/plan-owners.ts",
  "lib/playbooks/policy-diff.ts",
  "lib/playbooks/weakening-clearance.ts",
  "lib/playbooks/verdict-schema.ts",
  "lib/playbooks/filing-cap.ts",
  "lib/claude/one-shot.ts",
  "lib/claude/one-shot-isolation.ts",
  "lib/claude/one-shot-login.ts",
  "lib/claude/project-instructions.ts",
  "lib/claude/oauth-token-store.ts",
  "lib/claude/auth-terminal-store.ts",
  "lib/project-user-runtime.ts",
  "lib/autonomy/acceptance-carry.ts",
  "lib/autonomy/skipped-questions.ts",
  "lib/autonomy/policy.ts",
  "lib/delegate/must-ask.ts",
  "lib/delegate/eligibility.ts",
  "lib/delegate/isolation.ts",
  "lib/delegate/trial.ts",
  "lib/delegate/shadow.ts",
  "lib/delegate/agreement.ts",
  "lib/integration.ts",
  "lib/workflows/delivery.ts",
  "lib/workflows/steps/delivery.ts",
  // The app's records (decision 0060): what refuses an agent's change to them, what the entry quotes, and the loosening lists.
  "lib/records/app-written.ts",
  "lib/records/format.ts",
  "lib/records/entry.ts",
  "lib/records/write.ts",
  "lib/records/indexes.ts",
  "lib/records/plan-status.ts",
  "lib/records/loosenings.ts"
];

export function changesGateCode(paths: readonly string[]): boolean {
  const normalized = paths.map((path) => path.trim().replace(/^\.?\/+/, ""));
  return normalized.some((path) => GATE_CODE_FILES.includes(path) || GATE_CODE_FILES.some((file) => path.endsWith(`/${file}`)));
}

/** True when a text has a visible character: whitespace and zero-width characters alone do not count as a reason. */
export function hasVisibleText(text: string): boolean {
  return text.replace(/[\s\u00AD\u180E\u200B-\u200F\u2028-\u202F\u2060-\u206F\uFEFF]/g, "").length > 0;
}

export interface OwnerStopFinding extends HardStopFinding {
  /** The finding came from a Security owner. */
  bySecurity: boolean;
}

export interface StopClearance {
  cleared: HardStopCategory[];
  /** Stops still for a person, each with why. */
  remaining: Array<{ category: HardStopCategory; why: string }>;
}

/**
 * Which of a plan's hard stops the owners' findings on its final version clear. A stop is cleared only when it may be
 * cleared, a Security owner found that the plan only mentions it (or, for credentials, access and the policy, that it only
 * makes it stricter), and no owner found that the plan does it otherwise. The caller also needs every owner's approval and
 * no other blocker; a planned change to a protected file is never cleared.
 */
export function clearStopsByOwners(stops: readonly HardStopCategory[], findings: readonly OwnerStopFinding[], options: { changesGateCode?: boolean } = {}): StopClearance {
  const cleared: HardStopCategory[] = [];
  const remaining: StopClearance["remaining"] = [];
  for (const category of stops) {
    const about = findings.filter((finding) => finding.category === category);
    if (!OWNER_CLEARABLE_STOPS.has(category)) remaining.push({ category, why: "always needs a person" });
    else if (about.some((finding) => finding.finding === "acts")) remaining.push({ category, why: "an owner found that the plan does it" });
    else if (about.some((finding) => finding.finding === "tightens") && !OWNER_TIGHTENING_STOPS.has(category)) remaining.push({ category, why: "the plan does it, and a stricter version of it still needs a person" });
    else if (options.changesGateCode && !about.some((finding) => finding.bySecurity && finding.finding === "mentions_only" && hasVisibleText(finding.reason))) remaining.push({ category, why: "the plan changes the code that decides when a person is asked, so only a person can confirm it is stricter" });
    else if (!about.some((finding) => finding.bySecurity && hasVisibleText(finding.reason) && (finding.finding === "mentions_only" || finding.finding === "tightens"))) remaining.push({ category, why: "the Security owner did not confirm that the plan only mentions it or only makes it stricter" });
    else cleared.push(category);
  }
  return { cleared, remaining };
}

export interface PlanRiskInput {
  /** Number of new repositories the plan proposes. */
  newRepositories: number;
  filesToModify: number;
  /** Plan steps, assumptions and anything else describing the work. */
  text: string;
}

export interface PlanRisk {
  risky: boolean;
  reasons: string[];
}

const SENSITIVE_AREAS: Array<{ label: string; pattern: RegExp }> = [
  { label: "sign-in and authorization", pattern: /\b(auth|authentication|authorization|login|log-in|session cookie|oauth|passwords?|access[- ]control|permissions?|sign[- ]?in|sign[- ]?up)\b/i },
  { label: "secrets and encryption", pattern: /\b(secrets?|encrypt\w*|decrypt\w*|crypto\w*|api[- ]?keys?|tokens?|credentials?|app_encryption_key)\b/i },
  { label: "the git runtime", pattern: /(git-runtime|git runtime|\bgit-network\b|\bgit network\b|push(es|ing)? (to )?(github|origin)|submodules?|git config|git hooks?)/i },
  { label: "project users and the sandbox", pattern: /(project[- ]user|project-user-runtime|sandbox|unix (user|identity)|\buid\b|isolation)/i },
  { label: "data migrations", pattern: /\b(migrations?|schema (version|change|bump)|data[- ]upgrades?|alter table|backfill)\b/i }
];

/** A plan is risky when it creates a repository, is large, or touches a security-sensitive area. */
export function assessPlanRisk(input: PlanRiskInput, limits: PolicyRules["risk"]): PlanRisk {
  const reasons: string[] = [];
  if (input.newRepositories > 0) {
    reasons.push(`it creates ${input.newRepositories} new repositor${input.newRepositories === 1 ? "y" : "ies"}`);
  }
  if (input.filesToModify >= limits.maxFiles) {
    reasons.push(`it changes about ${input.filesToModify} files (the limit is ${limits.maxFiles})`);
  }
  for (const area of SENSITIVE_AREAS) {
    if (mentionsWithIntent(input.text, area.pattern)) {
      reasons.push(`it touches ${area.label}`);
    }
  }
  return { risky: reasons.length > 0, reasons };
}

export function decidePlanApproval(rules: PolicyRules, risk: PlanRisk, context?: GateContext): GateOutcome {
  let outcome: GateOutcome;
  if (rules.planApproval === "auto") {
    outcome = auto("plan_approval", "Your policy approves plans automatically.");
  } else if (rules.planApproval === "ask") {
    outcome = ask("plan_approval", "Your policy asks you to approve every plan.");
  } else if (risk.risky) {
    outcome = ask("plan_approval", `This plan looks risky: ${risk.reasons.join("; ")}.`);
  } else {
    outcome = auto("plan_approval", "The plan is routine, so it was approved automatically.");
  }
  return applyHardStops(outcome, context);
}

export interface AcceptanceChecks {
  /** Commits on the session's branch ahead of the default branch. */
  commitsAhead: number;
  clean: boolean;
  /** Not "passed" means we cannot vouch for the work. */
  typecheck: "passed" | "failed" | "unavailable";
  tests: "passed" | "failed" | "unavailable";
  /** "skipped" when the project has no lint script. Missing on results stored before lint was run (it-593). */
  lint?: "passed" | "failed" | "skipped";
  onDefaultBranch?: boolean;
}

export function describeAcceptanceProblems(checks: AcceptanceChecks): string[] {
  const problems: string[] = [];
  if (checks.commitsAhead <= 0) {
    problems.push(checks.onDefaultBranch ? "the work was not put on its own branch" : "there are no saved changes (commits) yet");
  }
  if (!checks.clean) {
    problems.push("some changes are not saved (the working copy is not clean)");
  }
  // Nothing to verify until the work is saved on a branch.
  if (checks.commitsAhead > 0 && checks.clean) {
    if (checks.typecheck === "failed") problems.push("the type check failed");
    if (checks.typecheck === "unavailable") problems.push("the type check could not be run");
    if (checks.tests === "failed") problems.push("the tests failed");
    if (checks.tests === "unavailable") problems.push("the tests could not be run");
    if (checks.lint === "failed") problems.push("the lint check failed");
  }
  return problems;
}

export function decideSessionAcceptance(rules: PolicyRules, checks: AcceptanceChecks, context?: GateContext): GateOutcome {
  const problems = describeAcceptanceProblems(checks);
  let outcome: GateOutcome;
  if (rules.sessionAcceptance === "ask") {
    outcome = ask("session_acceptance", "Your policy asks you to accept finished work yourself.");
  } else if (problems.length) {
    outcome = ask("session_acceptance", `The app cannot accept this work on its own: ${problems.join("; ")}.`);
  } else {
    outcome = auto("session_acceptance", `The work is committed and the type check${checks.lint === "passed" ? ", lint check" : ""} and tests pass.`);
  }
  return applyHardStops(outcome, context);
}

export function decideTaskDispatch(
  rules: PolicyRules,
  input: { type: TaskDispatchType; priority: number; ownerApproved?: boolean },
  context?: GateContext
): GateOutcome {
  const rule = rules.taskDispatch[input.type];
  let outcome: GateOutcome;
  if (input.ownerApproved && input.type !== "playbook_update") {
    // The playbook that owns the area approved the task; the user is asked only when a hard stop applies.
    outcome = auto("task_dispatch", "The playbook that owns this area approved the task.");
  } else if (rule.mode === "ask") {
    outcome = ask("task_dispatch", "Your policy asks you before this kind of task is turned into work.");
  } else if (input.priority < rule.minPriority) {
    outcome = ask("task_dispatch", `The task's priority (${input.priority}) is below your automatic threshold (${rule.minPriority}).`);
  } else {
    outcome = auto("task_dispatch", "Your policy turns tasks like this into work automatically.");
  }
  return applyHardStops(outcome, context);
}

function runsInWeek(trigger: PlaybookTrigger): number {
  if (trigger.kind !== "cron" || !trigger.cron) {
    return 0;
  }
  const start = new Date("2026-01-05T00:00:00Z");
  const end = start.getTime() + 7 * 24 * 60 * 60 * 1000;
  let count = 0;
  let cursor = new Date(start.getTime() - 60_000);
  try {
    while (count < 20_000) {
      cursor = nextCronRun(trigger.cron, cursor);
      if (cursor.getTime() >= end) {
        break;
      }
      count += 1;
    }
  } catch {
    return Number.POSITIVE_INFINITY;
  }
  return count;
}

/** True when a proposed change would make a playbook cost more: a larger budget, a schedule that runs more often, or any change of model or effort. */
export function proposalRaisesSpend(change: PlaybookChange, current: { budgetMaxUsd: number; maxTurns: number; timeoutMinutes: number; trigger: PlaybookTrigger }): boolean {
  if (change.field === "model" || change.field === "effort") return true;
  if (change.field === "budget") {
    return (
      change.value.maxBudgetUsd > current.budgetMaxUsd || change.value.maxTurns > current.maxTurns || change.value.timeoutMinutes > current.timeoutMinutes
    );
  }
  if (change.field === "schedule") {
    return runsInWeek(change.value) > runsInWeek(current.trigger);
  }
  return false;
}

export function decideProposalApply(
  rules: PolicyRules,
  input: { priority: number; raisesSpend: boolean },
  context?: GateContext
): GateOutcome {
  const rule = rules.playbookProposalApply;
  let outcome: GateOutcome;
  if (input.raisesSpend) {
    outcome = ask("playbook_proposal_apply", "This change would raise what the playbook costs, which is never applied automatically.");
  } else if (rule.mode === "ask") {
    outcome = ask("playbook_proposal_apply", "Your policy asks you before a playbook is changed.");
  } else if (input.priority < rule.minGrade) {
    outcome = ask("playbook_proposal_apply", `The proposal's grade (${input.priority}) is below your automatic threshold (${rule.minGrade}).`);
  } else {
    outcome = auto("playbook_proposal_apply", "The proposal is well graded and does not raise spending.");
  }
  return applyHardStops(outcome, context);
}

export function decideMergeOrDeploy(rules: PolicyRules, gate: "merge_to_default_branch" | "deploy", context?: GateContext): GateOutcome {
  const value = gate === "deploy" ? rules.deploy : rules.mergeToDefaultBranch;
  const noun = gate === "deploy" ? "deploying" : "merging to the main branch";
  return applyHardStops(
    value === "auto" ? auto(gate, `Your policy allows ${noun} automatically.`) : ask(gate, `Your policy asks you before ${noun}.`),
    context
  );
}

export interface SpendSnapshot {
  todayUsd: number;
  monthUsd: number;
}

/** Asks when today's or this month's spend plus the estimated cost of the action would go over a limit. */
export function decideSpend(rules: PolicyRules, spent: SpendSnapshot, estimateUsd: number): GateOutcome {
  const dailyAfter = spent.todayUsd + estimateUsd;
  const monthlyAfter = spent.monthUsd + estimateUsd;
  if (dailyAfter > rules.spend.dailyUsd) {
    return ask(
      "spend",
      `Claude has cost $${spent.todayUsd.toFixed(2)} today and this would add about $${estimateUsd.toFixed(2)}, over your $${rules.spend.dailyUsd.toFixed(2)} daily limit.`
    );
  }
  if (monthlyAfter > rules.spend.monthlyUsd) {
    return ask(
      "spend",
      `Claude has cost $${spent.monthUsd.toFixed(2)} this month and this would add about $${estimateUsd.toFixed(2)}, over your $${rules.spend.monthlyUsd.toFixed(2)} monthly limit.`
    );
  }
  return auto("spend", "Within the daily and monthly budget.");
}

export function decideEscalation(rules: PolicyRules, consecutiveFailures: number): GateOutcome {
  if (consecutiveFailures >= rules.escalation.maxFailures) {
    return ask("escalation", `It failed ${consecutiveFailures} times in a row (your limit is ${rules.escalation.maxFailures}), so the app stopped retrying.`);
  }
  return auto("escalation", "Below the retry limit.");
}

/** Everything a changed policy would newly ask or stop asking, in plain words, for the "what you will be asked about" preview. */
export function previewAsked(rules: PolicyRules): string[] {
  const lines: string[] = [];
  lines.push(
    rules.planApproval === "ask"
      ? "Every plan, before work starts"
      : rules.planApproval === "ask_when_risky"
        ? `Risky plans (new repository, more than ${rules.risk.maxFiles} files, or security-sensitive areas)`
        : "Plans are approved without asking (except hard stops)"
  );
  lines.push(rules.sessionAcceptance === "ask" ? "Every piece of finished work" : "Finished work only when its checks fail or cannot run");
  const dispatch = TASK_DISPATCH_TYPES.map((type) => ({ type, rule: rules.taskDispatch[type] }));
  const asked = dispatch.filter(({ rule }) => rule.mode === "ask").map(({ type }) => type.replace("_", " "));
  if (asked.length) {
    lines.push(`Starting work from queued tasks of type: ${asked.join(", ")}`);
  }
  const lowBar = dispatch.filter(({ rule }) => rule.mode === "auto" && rule.minPriority > 0);
  if (lowBar.length) {
    lines.push(`Queued tasks below their priority bar (${lowBar.map(({ type, rule }) => `${type.replace("_", " ")} < ${rule.minPriority}`).join(", ")})`);
  }
  lines.push(
    rules.playbookProposalApply.mode === "ask"
      ? "Every playbook improvement"
      : `Playbook improvements graded below ${rules.playbookProposalApply.minGrade}, and any that raise spending`
  );
  if (rules.mergeToDefaultBranch === "ask") lines.push("Merging to the main branch (recorded only for now)");
  if (rules.deploy === "ask") lines.push("Deploying (recorded only for now)");
  lines.push(`Spending over $${rules.spend.dailyUsd}/day or $${rules.spend.monthlyUsd}/month`);
  lines.push(`Work that fails ${rules.escalation.maxFailures} times in a row`);
  lines.push("Always: " + Object.values(HARD_STOPS).join("; "));
  return lines;
}

/** Words about asking, deciding or waiting. In the line above a quoted one, any of them makes the quoted line the agent's own. */
const IN_DOUBT =
  /[?]|\b(?:you|yours?|decid\w*|decision\w*|questions?|choos\w*|choices?|pick|request\w*|ask\w*|answer\w*|repl(?:y|ies)|respond\w*|please|before|tell|approv\w*|permission\w*|confirm\w*|sign[- ]?off|humans?|persons?|people|someone|somebody|owners?|block\w*|stuck|wait\w*|pending|open|except\w*|exclud\w*|unless|until|till|but|however|though|only|still|yet|if|not|never|no|false|untrue|wrong|input|manual\w*|needs?|needed|requir\w*|must|should|todo)\b/i;

/** A line that leads into a quoted one has to say that it is a text: "The rule reads:". */
const NAMES_A_TEXT = /\b(?:reads?|says|said|text|wording|rule|line|sentence|entry)\b/i;

/**
 * The message without the lines in which it quotes another text ("> …"). A quote is another text only under a line of the
 * agent's own prose. Under a heading, a rule or a line about deciding, at the start, in a code block, or marked as a
 * callout, it is the agent speaking.
 */
function withoutQuotes(message: string): string {
  const kept: string[] = [];
  const lines = message.split(/\r?\n/);
  let above = "";
  let fenced = false;
  for (let at = 0; at < lines.length; at += 1) {
    if (/^\s*(?:```|~~~)/.test(lines[at])) fenced = !fenced;
    if (fenced || !/^\s*>/.test(lines[at])) {
      kept.push(lines[at]);
      if (lines[at].trim()) above = lines[at].trim();
      continue;
    }
    let end = at + 1;
    while (end < lines.length && /^\s*>/.test(lines[end])) end += 1;
    const quoted = lines.slice(at, end);
    const prose = /[a-z]{2}/i.test(above) && !/^(?:#|\*\*.*\*\*:?$|\||<|```|~~~)/.test(above) && !IN_DOUBT.test(above) && (!above.endsWith(":") || NAMES_A_TEXT.test(above));
    if (!prose || quoted.some((line) => line.includes("[!"))) kept.push(...quoted);
    at = end - 1;
  }
  return kept.join("\n");
}

/** A sentence that denies the need for a person as a whole, and nothing more. */
const NO_NEED =
  /^(?:nothing(?: here| in (?:this|the) (?:change|work|session|report|branch))?|none of this) (?:needs|requires) (?:(?:an? |any )?(?:human|manual) (?:decision|input|approval|review)|(?:a |any )(?:human|person)|your (?:decision|approval|permission|input))\.?$/i;
/**
 * The sentences that may stand beside it, without a place for free words: a list of what might ask, or take the denial
 * back, cannot be complete ("Josh has to run the migration first", "I removed the previous sentence").
 */
const REPORTS = [
  /^(?:done|finished|all done|(?:the |this )?(?:work|task|change|cleanup|build) is (?:done|finished|complete|committed)|everything is (?:done|finished|committed)|all (?:of it|changes|files) (?:is|are|was|were) (?:committed|checked))\.?$/i,
  /^(?:all |every |the |both )?(?:\d[\d,]* )?(?:checks?|tests?|lint|type ?check|full suite|test suite)(?:(?:,| and|, and) (?:the )?(?:checks?|tests?|lint|type ?check|full suite))* (?:pass|passes|passed|succeeded|(?:is|are) green)\.?$/i,
  /^(?:#{1,6} )?(?:summary|changes|what changed|files|files changed|tests|checks|result)$/i,
  /^(?:a|one|two|three|four|five|\d+) (?:new |changed )?(?:test |source |doc )?files?(?: changed)?$/i,
  /^`?[\w@.-]+(?:\/[\w@.()[\]-]+)+`?$/,
  /^(?:(?:I|We) (?:have )?)?(?:added|changed|updated|moved|renamed|removed|fixed|replaced|committed|wrote|tested|checked)(?: (?:the|a|an|all|its|one|two|three|four|five|\d+))?(?: (?:new|old|missing))?(?: (?:helpers?|callers?|functions?|imports?|types?|tests?|docs|documentation|comments?|typos?|files?|`?[\w@.()[\]-]+(?:\/[\w@.()[\]-]+)+`?))(?: in `?[\w@.()[\]-]+(?:\/[\w@.()[\]-]+)+`?)?$/i
];

/** The message without a plain sentence that denies the need, where all the rest is known to ask for nothing. */
function withoutDenial(message: string): string {
  const lines = message.split(/\r?\n/).map((line) => line.trim().replace(/^[-*] /, ""));
  const sentences = lines.flatMap((line) => line.split(/(?<=\.)\s+/)).filter(Boolean);
  const others = sentences.filter((sentence) => !NO_NEED.test(sentence));
  const plain = others.length === sentences.length - 1 && others.every((sentence) => REPORTS.some((report) => report.test(sentence.replace(/\.$/, ""))));
  return plain ? others.join("\n\n") : message;
}

/** The paragraphs of an agent's message in its own words, for every reading of it that asks a person. Code blocks count. */
export function agentWords(message: string): string[] {
  return withoutDenial(withoutQuotes(message)).split(/\n\s*\n/).map((paragraph) => paragraph.trim()).filter(Boolean);
}

/** The one pattern of `detectHardStops` this reads: the others are slow on a very long message. */
const AGENT_REQUESTED = HARD_STOP_PATTERNS.find(({ category }) => category === "agent_requested")!.pattern;

/** Where an agent's message asks for a person: every paragraph that does; undefined without any. The message says what for. */
export function personRequest(message: string | undefined): string | undefined {
  const found = agentWords(message ?? "").filter((paragraph) => AGENT_REQUESTED.test(paragraph));
  return found.length ? found.join("\n\n") : undefined;
}
