import { modelChoiceErrors } from "@/lib/claude/models";
import { validateCron } from "@/lib/cron";
import { parsePatterns } from "@/lib/playbooks/ownership";
import {
  PLAYBOOK_CATEGORIES,
  PLAYBOOK_COLLECTOR_IDS,
  SUPERVISED_STEPS,
  type Playbook,
  type PlaybookCollectorId
} from "@/lib/types";

export const PLAYBOOK_LIMITS = {
  maxBudgetUsd: { min: 0.01, max: 25 },
  maxTurns: { min: 1, max: 100 },
  timeoutMinutes: { min: 1, max: 60 },
  windowHours: { min: 1, max: 24 * 14 },
  nameLength: 80,
  textLength: 20_000
} as const;

/** What a playbook without a template costs by default: the form for a new one starts with it. */
export const NEW_PLAYBOOK_COSTS: Pick<Playbook, "budget" | "trigger" | "enabled"> = {
  budget: { maxBudgetUsd: 0.5, maxTurns: 10, timeoutMinutes: 10 },
  trigger: { kind: "manual" },
  enabled: false
};

/** Editable playbook fields (everything except identity, project and timestamps). */
export type PlaybookInput = Omit<Playbook, "id" | "createdAt" | "updatedAt" | "templateKey">;

function inRange(value: unknown, range: { min: number; max: number }): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= range.min && value <= range.max;
}

/** Pure field validation; returns a list of human-readable problems (empty when valid). */
export function validatePlaybookInput(input: PlaybookInput): string[] {
  const errors: string[] = [];
  const name = input.name?.trim() ?? "";
  if (!name) {
    errors.push("Name is required.");
  } else if (name.length > PLAYBOOK_LIMITS.nameLength) {
    errors.push(`Name must be at most ${PLAYBOOK_LIMITS.nameLength} characters.`);
  }
  if (!(PLAYBOOK_CATEGORIES as readonly string[]).includes(input.category)) {
    errors.push("Unknown category.");
  }
  if (!input.promptTemplate?.trim()) {
    errors.push("Prompt template is required.");
  }
  for (const [label, value] of [
    ["Description", input.description],
    ["Instructions", input.instructions],
    ["Prompt template", input.promptTemplate]
  ] as const) {
    if ((value ?? "").length > PLAYBOOK_LIMITS.textLength) {
      errors.push(`${label} is too long.`);
    }
  }

  if (input.trigger?.kind === "cron") {
    const problem = validateCron(input.trigger.cron ?? "");
    if (problem) {
      errors.push(`Cron schedule: ${problem}`);
    }
  } else if (input.trigger?.kind !== "manual") {
    errors.push("Trigger must be cron or manual.");
  }

  const unknownCollectors = (input.collectors ?? []).filter((id) => !(PLAYBOOK_COLLECTOR_IDS as readonly string[]).includes(id));
  if (unknownCollectors.length) {
    errors.push(`Unknown collectors: ${unknownCollectors.join(", ")}.`);
  }
  if (!inRange(input.windowHours, PLAYBOOK_LIMITS.windowHours)) {
    errors.push(`Window must be between ${PLAYBOOK_LIMITS.windowHours.min} and ${PLAYBOOK_LIMITS.windowHours.max} hours.`);
  }
  if (!inRange(input.budget?.maxBudgetUsd, PLAYBOOK_LIMITS.maxBudgetUsd)) {
    errors.push(`Max budget must be between $${PLAYBOOK_LIMITS.maxBudgetUsd.min} and $${PLAYBOOK_LIMITS.maxBudgetUsd.max}.`);
  }
  if (!inRange(input.budget?.maxTurns, PLAYBOOK_LIMITS.maxTurns) || !Number.isInteger(input.budget?.maxTurns)) {
    errors.push(`Max turns must be a whole number between ${PLAYBOOK_LIMITS.maxTurns.min} and ${PLAYBOOK_LIMITS.maxTurns.max}.`);
  }
  if (!inRange(input.budget?.timeoutMinutes, PLAYBOOK_LIMITS.timeoutMinutes)) {
    errors.push(`Timeout must be between ${PLAYBOOK_LIMITS.timeoutMinutes.min} and ${PLAYBOOK_LIMITS.timeoutMinutes.max} minutes.`);
  }
  const targets = input.reviewTargets;
  if (targets) {
    if (targets.mode === "category" && !(PLAYBOOK_CATEGORIES as readonly string[]).includes(targets.category)) {
      errors.push("Unknown review target category.");
    } else if (targets.mode === "ids" && (!Array.isArray(targets.ids) || targets.ids.length === 0)) {
      errors.push("Name at least one playbook id to review.");
    } else if (targets.mode !== "all" && targets.mode !== "category" && targets.mode !== "ids") {
      errors.push("Unknown review target selector.");
    }
  }
  const owned = parsePatterns("Owned paths", input.ownedPaths);
  const watched = parsePatterns("Review paths", input.reviewPaths);
  errors.push(...owned.errors, ...watched.errors);
  if ((owned.patterns.length || watched.patterns.length) && input.owner !== true) {
    errors.push("Owned and review paths need the owner option.");
  }
  if (input.owner === true && !owned.patterns.length && !watched.patterns.length) {
    errors.push("An owner playbook needs owned paths or review paths.");
  }
  if (input.supervises !== undefined && !(Array.isArray(input.supervises) && input.supervises.every((step) => (SUPERVISED_STEPS as readonly string[]).includes(step)))) {
    errors.push("Unknown supervised step.");
  } else if (input.supervises?.length && input.owner !== true) {
    errors.push("Supervising steps needs the owner option.");
  }
  errors.push(...modelChoiceErrors(input));
  return errors;
}

/** De-duplicates and orders known collectors; unknown ids are kept (at the end) so validation can reject them. */
export function normalizeCollectors(ids: readonly string[]): PlaybookCollectorId[] {
  const known = PLAYBOOK_COLLECTOR_IDS.filter((id) => ids.includes(id));
  const unknown = [...new Set(ids.filter((id) => !(PLAYBOOK_COLLECTOR_IDS as readonly string[]).includes(id)))];
  return [...known, ...unknown] as PlaybookCollectorId[];
}
