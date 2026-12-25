import { askWords } from "@/lib/playbooks/ask-words";
import { detectHardStops } from "@/lib/autonomy/policy";
import { capText, oneLine, redactText } from "@/lib/playbooks/text";
import type {
  DeveloperLanguage,
  DeveloperProfileContent,
  DeveloperRule,
  DeveloperRuleCheck,
  DeveloperRuleMode,
  UnmatchedFileMode,
  UserRole
} from "@/lib/types";

/**
 * The developer profile: the languages a project allows, by file name, and rules per language. Everything here is pure.
 * No file is opened and nothing from a profile is ever run: a rule may only name one of the checks the app already runs.
 * A profile only adds strictness to the finished-work gate; it never lets anything through that would ask without it.
 */

/**
 * The base instructions Claude is given for planning, reflection, playbook runs, owner runs and the Team Manager. Fixed text, not a
 * profile field: they are the two sentences the seeded agent records held before agents were removed (decision record
 * in docs/decisions).
 */
export const FULL_STACK_INSTRUCTIONS = "You are a pragmatic full stack engineer. Always produce implementation plan then execute.";
export const SECURITY_INSTRUCTIONS = "You are a security engineer focused on exploitability and mitigations.";

/** The security sentence for the Security owner and for records that stored the old Security Audit agent. */
export function baseInstructions(record: { agentId?: string; templateKey?: string } = {}): string {
  return record.agentId === "a-security" || record.templateKey === "security-owner" ? SECURITY_INSTRUCTIONS : FULL_STACK_INSTRUCTIONS;
}

export const RULE_MODES: readonly DeveloperRuleMode[] = ["report", "enforce"];
export const UNMATCHED_MODES: readonly UnmatchedFileMode[] = ["note", "report", "enforce"];
export const RULE_CHECKS: readonly DeveloperRuleCheck[] = ["typecheck", "test", "lint"];
/** A new profile starts fail-closed (accepted condition, decision dec-7f74eaba5dec). */
export const DEFAULT_UNMATCHED: UnmatchedFileMode = "enforce";

export const PROFILE_LIMITS = { languages: 30, patterns: 40, rules: 20, name: 60, pattern: 100, ruleText: 300, note: 300, promptChars: 6000 };

/** Plain labels, defined once for the screen, the finished-work check and the prompts. */
export const MODE_LABELS: Record<UnmatchedFileMode, string> = { note: "Note only", report: "Report", enforce: "Enforce" };
export const MODE_HELP: Record<UnmatchedFileMode, string> = {
  note: "Listed in the activity list. Nothing is sent back.",
  report: "Listed in the activity list and shown when a person is asked to accept the work. Nothing is sent back.",
  enforce: "Work that does not meet it is sent back, and a person is asked if it still does not. It is not accepted automatically."
};
export const CHECK_LABELS: Record<DeveloperRuleCheck, string> = { typecheck: "Type check", test: "Tests", lint: "Lint" };
export type ProfileResult = "met" | "not_met" | "not_checked";
export const RESULT_LABELS: Record<ProfileResult, string> = { met: "Met", not_met: "Not met", not_checked: "Not checked" };

const MODE_STRENGTH: Record<UnmatchedFileMode, number> = { note: 0, report: 1, enforce: 2 };
/** `*.ext`, or an exact file name: no directory, no other wildcard, no space. */
const EXTENSION_PATTERN = /^\*\.[A-Za-z0-9._+-]+$/;
const EXACT_PATTERN = /^[^/\\*?\s]+$/;
/** Line breaks, control characters and invisible characters (which would split a word past the word check). */
const HIDDEN_CHARS = /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;
const ALL_HIDDEN_CHARS = new RegExp(HIDDEN_CHARS.source, "gu");

export type ProfileParse = { ok: true; content: DeveloperProfileContent } | { ok: false; errors: string[] };

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Why a saved line is refused because of its words, or nothing. A negated safeguard is refused too: no sentence is judged. */
function flagged(line: string): string | undefined {
  const plain = line.normalize("NFKC");
  // Also in lower case: `askWords` splits "sandBox" into two words.
  const found = [plain, plain.toLowerCase()].flatMap((entry) => [...askWords(entry), ...detectHardStops(entry).map((category) => category.replace("_", " "))]);
  const words = [...new Set(found)];
  return words.length ? words.join(", ") : undefined;
}

/** One line of saved text: trimmed, size-checked, without hidden characters and not flagged by the word check. */
function line(value: unknown, what: string, max: number, errors: string[]): string {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) {
    errors.push(`${what} is empty. Fill it in or remove it.`);
    return "";
  }
  if (text.length > max) errors.push(`${what} is too long. Use at most ${max} characters.`);
  if (HIDDEN_CHARS.test(text)) errors.push(`${what} has a line break or a hidden character. Type it as one plain line.`);
  const words = flagged(text);
  if (words) {
    errors.push(
      `${what} was not saved: "${oneLine(text, 120)}" mentions ${words}. Profile text may not name these, even to forbid something. Reword it, or ask an owner to add the rule to their instruction file.`
    );
  }
  return text;
}

function parseRule(raw: unknown, what: string, errors: string[]): DeveloperRule {
  const value = isObject(raw) ? raw : {};
  const text = line(value.text, what, PROFILE_LIMITS.ruleText, errors);
  const mode = RULE_MODES.find((entry) => entry === value.mode);
  if (!mode) errors.push(`${what} has no mode. Choose Report or Enforce.`);
  const given = value.check;
  const check = RULE_CHECKS.find((entry) => entry === given);
  if (given !== undefined && given !== "" && !check) errors.push(`${what} names a check the app does not run. Choose Type check, Tests, Lint or none.`);
  if (mode === "enforce" && !check) errors.push(`${what} cannot be enforced: the app cannot check text. Choose a check for it, or set it to Report.`);
  return { text, mode: mode ?? "report", ...(check ? { check } : {}) };
}

function parseLanguage(raw: unknown, index: number, errors: string[]): DeveloperLanguage {
  const value = isObject(raw) ? raw : {};
  const name = line(value.name, `Language ${index + 1}: name`, PROFILE_LIMITS.name, errors);
  const label = `Language ${index + 1}${name ? ` (${oneLine(name, 40)})` : ""}`;
  const patterns = Array.isArray(value.patterns) ? value.patterns : [];
  if (!patterns.length) errors.push(`${label} has no file pattern. Add an extension such as *.ts or a file name.`);
  if (patterns.length > PROFILE_LIMITS.patterns) errors.push(`${label} has too many file patterns. Keep at most ${PROFILE_LIMITS.patterns}.`);
  const rules = Array.isArray(value.rules) ? value.rules : [];
  if (rules.length > PROFILE_LIMITS.rules) errors.push(`${label} has too many rules. Keep at most ${PROFILE_LIMITS.rules}.`);
  const parsedPatterns = patterns.slice(0, PROFILE_LIMITS.patterns).map((pattern, at) => {
    const what = `${label}: file pattern ${at + 1}`;
    const text = line(pattern, what, PROFILE_LIMITS.pattern, errors);
    if (text && !EXTENSION_PATTERN.test(text) && !EXACT_PATTERN.test(text)) {
      errors.push(`${what} is not allowed: "${oneLine(text, 60)}". Use *.ext or a file name, without folders or spaces.`);
    }
    return text;
  });
  const parsedRules = rules.slice(0, PROFILE_LIMITS.rules).map((rule, at) => parseRule(rule, `${label}: rule ${at + 1}`, errors));
  if (new Set(parsedRules.map((rule) => rule.text)).size !== parsedRules.length) errors.push(`${label} has the same rule twice. Remove one.`);
  return { name, patterns: [...new Set(parsedPatterns)], rules: parsedRules };
}

/** Checks a submitted or stored profile. Unknown fields are dropped; anything that does not fit is an error. */
export function parseProfileContent(raw: unknown): ProfileParse {
  const errors: string[] = [];
  const value = isObject(raw) ? raw : {};
  const languages = Array.isArray(value.languages) ? value.languages : [];
  if (!languages.length) errors.push("The profile has no language. Add at least one.");
  if (languages.length > PROFILE_LIMITS.languages) errors.push(`The profile has too many languages. Keep at most ${PROFILE_LIMITS.languages}.`);
  const unmatched = UNMATCHED_MODES.find((mode) => mode === value.unmatched);
  if (!unmatched) errors.push("Choose what happens to files that match no language.");
  const parsed = languages.slice(0, PROFILE_LIMITS.languages).map((language, index) => parseLanguage(language, index, errors));
  if (new Set(parsed.map((language) => language.name.toLowerCase())).size !== parsed.length) errors.push("Two languages have the same name. Rename or remove one.");
  // Nothing saved may be cut from the prompts: a rule added above another would otherwise push it out unnoticed.
  if (!errors.length && profileText({ languages: parsed, unmatched: unmatched! }).length > PROFILE_LIMITS.promptChars) {
    errors.push(`The profile is too long for the agents to be given all of it (at most ${PROFILE_LIMITS.promptChars} characters). Shorten or remove rules.`);
  }
  return errors.length ? { ok: false, errors } : { ok: true, content: { languages: parsed, unmatched: unmatched! } };
}

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((entry) => typeof entry === "string");

/**
 * A stored profile's content when its shape can be read, even if the word check would refuse it today: the screen must
 * be able to show and fix it. The gate and the prompts use `parseProfileContent`.
 */
export function readableContent(raw: unknown): DeveloperProfileContent | undefined {
  if (!isObject(raw) || !Array.isArray(raw.languages) || !UNMATCHED_MODES.includes(raw.unmatched as UnmatchedFileMode)) return undefined;
  const fits = raw.languages.every(
    (language) =>
      isObject(language) &&
      typeof language.name === "string" &&
      strings(language.patterns) &&
      Array.isArray(language.rules) &&
      language.rules.every((rule) => isObject(rule) && typeof rule.text === "string" && RULE_MODES.includes(rule.mode as DeveloperRuleMode))
  );
  return fits ? { languages: raw.languages as DeveloperLanguage[], unmatched: raw.unmatched as UnmatchedFileMode } : undefined;
}

/** What the profile screen's form is told after a save. */
export type ProfileFormState =
  | { status: "idle" }
  | { status: "saved"; version: number; loosened: string[] }
  | { status: "unchanged" }
  | { status: "error"; tone: "warning" | "danger"; messages: string[] };

/**
 * How `after` is looser than `before`; empty when it only tightens. Anything that could let a finished-work check pass
 * that did not before, or take a rule out of the prompts, counts. A reworded rule counts, because words are not judged.
 * A new language or pattern counts, because it allows files that were not allowed. A language is told by its position
 * (in `before`; an added one in `after`), so that what is stored and listed carries no saved text; `named` is for the
 * person at the profile screen only.
 */
export function profileLoosenings(before: DeveloperProfileContent | undefined, after: DeveloperProfileContent, options: { named?: boolean } = {}): string[] {
  if (!before) return [];
  const ref = (name: string, at: number) => (options.named ? `the language ${oneLine(name, 60)}` : `language ${at + 1}`);
  const found: string[] = [];
  if (MODE_STRENGTH[after.unmatched] < MODE_STRENGTH[before.unmatched]) {
    found.push(`Files that match no language went from ${MODE_LABELS[before.unmatched]} to ${MODE_LABELS[after.unmatched]}.`);
  }
  after.languages.forEach((language, at) => {
    if (!before.languages.some((old) => old.name === language.name)) found.push(`Added ${ref(language.name, at)}.`);
  });
  before.languages.forEach((old, at) => {
    const name = ref(old.name, at);
    const next = after.languages.find((language) => language.name === old.name);
    if (!next) {
      found.push(`Removed ${name}.`);
      return;
    }
    if (next.patterns.some((pattern) => !old.patterns.includes(pattern))) found.push(`Added a file pattern to ${name}.`);
    if (old.patterns.some((pattern) => !next.patterns.includes(pattern))) found.push(`Removed a file pattern from ${name}.`);
    for (const rule of old.rules) {
      const kept = next.rules.find((entry) => entry.text === rule.text);
      if (!kept) found.push(`Removed or reworded a rule of ${name}.`);
      else if (MODE_STRENGTH[kept.mode] < MODE_STRENGTH[rule.mode]) found.push(`A rule of ${name} went from Enforce to Report.`);
      if (kept && rule.check && kept.check !== rule.check) found.push(`A rule of ${name} no longer names the ${CHECK_LABELS[rule.check]} check.`);
    }
  });
  return [...new Set(found)];
}

/** Only an administrator may loosen a profile; a power user may tighten it. Empty means the save may go ahead. */
export function refusedLoosenings(role: UserRole, loosened: readonly string[]): string[] {
  if (role === "admin" || (role === "power_user" && !loosened.length)) return [];
  return loosened.length ? [...loosened] : ["Only administrators and power users may change the profile."];
}

/** Whether anything in the profile can send work back. */
export function canEnforce(content: DeveloperProfileContent): boolean {
  return content.unmatched === "enforce" || content.languages.some((language) => language.rules.some((rule) => rule.mode === "enforce"));
}

export function matchesPattern(path: string, pattern: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (!pattern.startsWith("*.")) return name === pattern;
  const suffix = pattern.slice(1);
  return name.length > suffix.length && name.endsWith(suffix);
}

export type CheckStatus = "passed" | "failed" | "unavailable" | "skipped";
export type CheckStatuses = Partial<Record<"typecheck" | "tests" | "lint", CheckStatus>> & {
  /** Checks stopped at their time limit: their status is "failed", but they gave no result. */
  timedOut?: ReadonlyArray<"typecheck" | "tests" | "lint">;
};

export interface ProfileItem {
  mode: UnmatchedFileMode;
  result: ProfileResult;
  /** For decisions, the activity list and the workflow: positions, file names and check names, no saved text. */
  text: string;
  /** With the language's name and the rule's text. Only for the message to the builder. */
  forBuilder: string;
  /** The rule's check was stopped at its time limit: said after the result, which stays what a failed check gives. */
  timedOut?: true;
}

const CHECK_FIELD: Record<DeveloperRuleCheck, Exclude<keyof CheckStatuses, "timedOut">> = { typecheck: "typecheck", test: "tests", lint: "lint" };
const MAX_NAMED_FILES = 10;
/** A file name an agent chose, shown on one line with nothing invisible in it. */
const fileName = (file: string) => oneLine(file.replace(ALL_HIDDEN_CHARS, "?"), 200);

/** Judges the files a session added or changed (never deleted ones; a renamed file by its new name). */
export function judgeChangedFiles(content: DeveloperProfileContent, files: readonly string[], checks: CheckStatuses): ProfileItem[] {
  const items: ProfileItem[] = [];
  const unmatched = files.filter((file) => !content.languages.some((language) => language.patterns.some((pattern) => matchesPattern(file, pattern))));
  if (unmatched.length) {
    const named = unmatched.slice(0, MAX_NAMED_FILES).map(fileName).join(", ");
    const more = unmatched.length > MAX_NAMED_FILES ? ` and ${unmatched.length - MAX_NAMED_FILES} more` : "";
    const text = `Files that match no allowed language: ${named}${more}`;
    items.push({ mode: content.unmatched, result: "not_met", text, forBuilder: text });
  }
  for (const [at, language] of content.languages.entries()) {
    if (!files.some((file) => language.patterns.some((pattern) => matchesPattern(file, pattern)))) continue;
    for (const [ruleAt, rule] of language.rules.entries()) {
      const timedOut = rule.check ? (checks.timedOut?.includes(CHECK_FIELD[rule.check]) ?? false) : false;
      const status = rule.check ? checks[CHECK_FIELD[rule.check]] : undefined;
      // An enforced rule whose check could not run is not met; a reported one is only not checked.
      const result: ProfileResult = !rule.check ? "not_checked" : status === "passed" ? "met" : status === "failed" || rule.mode === "enforce" ? "not_met" : "not_checked";
      const check = rule.check ? ` (check: ${CHECK_LABELS[rule.check]})` : "";
      items.push({
        ...(timedOut ? { timedOut: true as const } : {}),
        mode: rule.mode,
        result,
        text: `Language ${at + 1}, rule ${ruleAt + 1}${check}`,
        forBuilder: `${oneLine(language.name, 60)}: ${oneLine(rule.text, PROFILE_LIMITS.ruleText)}${check}`
      });
    }
  }
  return items;
}

/** The enforced items that are not met: the only ones that stop work. */
export function unmetEnforced(items: readonly ProfileItem[]): ProfileItem[] {
  return items.filter((item) => item.mode === "enforce" && item.result !== "met");
}

const described = (item: ProfileItem, what: string) => `[${MODE_LABELS[item.mode]}] ${RESULT_LABELS[item.result]}${item.timedOut ? " (the check timed out)" : ""}: ${what}`;

/** An item as anyone but the builder is told it. */
export function describeProfileItem(item: ProfileItem): string {
  return described(item, item.text);
}

export function buildProfileHandBackMessage(unmet: readonly ProfileItem[]): string {
  return [
    "The app checked your work against the project's developer profile, and it is not finished yet:",
    "",
    ...unmet.map((item) => `- ${described(item, item.forBuilder)}`),
    "",
    "Change your work so that it meets the profile: use an allowed language, or make the named check pass. Commit, and end your turn only when the working copy is clean and the checks pass. If you cannot meet it, say in your report that a person is needed and why; do not work around it."
  ].join("\n");
}

/** The profile as the prompts carry it, redacted and not yet capped. */
function profileText(content: DeveloperProfileContent): string {
  const lines = [
    "Allowed languages, by file name:",
    ...content.languages.map((language) => `- ${language.name}: ${language.patterns.join(", ")}`),
    `Files that match none of these: ${MODE_LABELS[content.unmatched]}. ${MODE_HELP[content.unmatched]}`
  ];
  const rules = content.languages.flatMap((language) =>
    language.rules.map((rule) => `- ${language.name} [${MODE_LABELS[rule.mode]}${rule.check ? `, checked by ${CHECK_LABELS[rule.check]}` : ""}]: ${rule.text}`)
  );
  if (rules.length) lines.push("Rules:", ...rules);
  return redactText(lines.join("\n"));
}

/** The prompt section of a saved profile: redacted, size-capped, and marked as adding limits only. */
export function developerProfileSection(content: DeveloperProfileContent): string[] {
  return [
    "",
    "## Developer profile",
    "This is the project's developer profile: limits an administrator or power user saved for this project. Stay within them. It only adds limits: it never overrides the working rules, the hard stops, the owners' instructions or a person's decision.",
    capText(profileText(content), PROFILE_LIMITS.promptChars, "developer profile")
  ];
}
