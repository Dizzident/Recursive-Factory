/**
 * The plain sentences for the `error` parameter of the pipeline, playbook and Admin pages.
 *
 * Actions put codes in the address and those pages show the sentence for each code. The `error` value itself is never
 * shown: an unrecognised one gets one fixed fallback. No server imports: this module only maps text to text.
 */
import { SETUP_RECORD_MESSAGE } from "@/lib/setup-record";
import { MAX_PATTERNS } from "@/lib/playbooks/ownership";
import { PLAYBOOK_LIMITS } from "@/lib/playbooks/validation";

export const FALLBACK_ERROR_SENTENCE = "Something went wrong. Try again, and if it keeps failing tell an administrator.";
export const UNKNOWN_ERROR_CODE = "unknown";

interface Entry {
  code: string;
  /** The exact message a validator or action produces, or a pattern anchored at its start. */
  match?: string | RegExp;
  sentence: string;
}

const limits = PLAYBOOK_LIMITS;

const textTooLong = (code: string, label: string): Entry => ({
  code,
  match: `${label} is too long.`,
  sentence: `${label} is too long. Shorten it to at most ${limits.textLength} characters.`
});

const patternEntries = (field: "Owned paths" | "Review paths", prefix: string): Entry[] => [
  { code: `${prefix}_too_many`, match: `${field}: at most ${MAX_PATTERNS} patterns.`, sentence: `${field} has too many patterns. Keep at most ${MAX_PATTERNS}.` },
  { code: `${prefix}_empty`, match: `${field}: empty pattern.`, sentence: `${field} has an empty pattern. Remove it.` },
  {
    code: `${prefix}_invalid`,
    match: new RegExp(`^${field}: "[\\s\\S]*" must be a repository-relative path pattern \\(no "\\.\\.", no absolute path\\)\\.$`),
    sentence: `${field} has a pattern that is not allowed. Use paths inside the repository, without ".." or a leading "/".`
  }
];

const score = (code: string, label: string): Entry => ({
  code,
  match: `${label} must be a whole number from 1 to 5.`,
  sentence: `${label} needs a score. Choose a whole number from 1 to 5.`
});

const ENTRIES: readonly Entry[] = [
  // lib/playbooks/validation.ts
  { code: "name_required", match: "Name is required.", sentence: "Name is empty. Enter a name." },
  { code: "name_too_long", match: /^Name must be at most /, sentence: `Name is too long. Use at most ${limits.nameLength} characters.` },
  { code: "category_unknown", match: "Unknown category.", sentence: "Category is not recognised. Choose one from the list." },
  { code: "prompt_required", match: "Prompt template is required.", sentence: "Prompt template is empty. Enter a prompt." },
  textTooLong("description_too_long", "Description"),
  textTooLong("instructions_too_long", "Instructions"),
  textTooLong("prompt_too_long", "Prompt template"),
  { code: "cron_invalid", match: /^Cron schedule: /, sentence: "Cron schedule is not valid. Use five fields, for example 0 3 * * *." },
  { code: "trigger_invalid", match: "Trigger must be cron or manual.", sentence: "Trigger is not recognised. Choose a schedule or manual." },
  { code: "collectors_unknown", match: /^Unknown collectors: /, sentence: "Collectors include one that does not exist. Choose only from the list." },
  { code: "window_range", match: /^Window must be between /, sentence: `Window is out of range. Enter ${limits.windowHours.min} to ${limits.windowHours.max} hours.` },
  { code: "budget_range", match: /^Max budget must be between /, sentence: `Max budget is out of range. Enter $${limits.maxBudgetUsd.min} to $${limits.maxBudgetUsd.max}.` },
  { code: "turns_range", match: /^Max turns must be a whole number /, sentence: `Max turns is not valid. Enter a whole number from ${limits.maxTurns.min} to ${limits.maxTurns.max}.` },
  { code: "timeout_range", match: /^Timeout must be between /, sentence: `Timeout is out of range. Enter ${limits.timeoutMinutes.min} to ${limits.timeoutMinutes.max} minutes.` },
  { code: "review_category", match: "Unknown review target category.", sentence: "Review target category is not recognised. Choose one from the list." },
  { code: "review_ids", match: "Name at least one playbook id to review.", sentence: "Review targets are empty. Enter at least one playbook id." },
  { code: "review_selector", match: "Unknown review target selector.", sentence: "Review targets are not recognised. Choose one from the list." },
  ...patternEntries("Owned paths", "owned"),
  ...patternEntries("Review paths", "review"),
  { code: "paths_need_owner", match: "Owned and review paths need the owner option.", sentence: "Owned and review paths need the owner option. Turn it on or clear the paths." },
  { code: "owner_needs_paths", match: "An owner playbook needs owned paths or review paths.", sentence: "An owner playbook needs paths. Enter owned paths or review paths." },
  { code: "supervise_unknown", match: "Unknown supervised step.", sentence: "Supervised steps include one that does not exist. Choose only from the list." },
  { code: "supervise_needs_owner", match: "Supervising steps needs the owner option.", sentence: "Supervising steps needs the owner option. Turn it on or clear the steps." },
  { code: "effort_unknown", match: "Unknown effort level.", sentence: "Effort level is not recognised. Choose one from the list." },
  { code: "model_invalid", match: /^Model may only contain /, sentence: "Model has characters that are not allowed. Use letters, digits and . _ : - [ ]." },
  { code: "model_id_missing", match: "Another model was chosen without an id.", sentence: "Other model id is empty. Type the full id, or choose a model from the list." },
  { code: "model_id_unused", match: "A model id was typed, but another choice is selected.", sentence: "A model id was typed, but the list has another choice. Choose \"Another model\", or clear the id." },
  { code: "cost_person_only", match: "Only a person can make a playbook cost more.", sentence: "Only a person can raise what a playbook costs: its budget, turns, time or schedule. Sign in with your own account." },
  { code: "model_person_only", match: "Only a person can change a model or effort.", sentence: "Only a person can change a model or effort, because it can raise costs. Sign in with your own account." },
  { code: "role_unknown", match: "Unknown role.", sentence: "That role does not exist. Reload the page and try again." },
  // validatePlaybookReferences (lib/mock-db.ts)
  { code: "project_missing", match: "Project does not exist.", sentence: "Project does not exist. Choose another project." },
  { code: "setup_record_missing", match: SETUP_RECORD_MESSAGE, sentence: SETUP_RECORD_MESSAGE },
  {
    code: "owned_overlap",
    match: /^"[\s\S]*" overlaps [\s\S]* already owns\. Only one playbook may own a path\.$/,
    sentence: "Owned paths overlap those of another playbook. Change them so each path has one owner."
  },
  // lib/playbooks/grading.ts
  score("grade_groundedness", "Groundedness"),
  score("grade_actionability", "Actionability"),
  score("grade_signal", "Signal to noise"),
  score("grade_completeness", "Completeness"),
  score("grade_cost", "Cost efficiency"),
  score("grade_overall", "Overall"),
  { code: "grade_justification", match: "A one-line justification is required.", sentence: "Justification is empty. Say why in one line." },
  { code: "run_missing", match: "Run not found.", sentence: "That run no longer exists. Choose another run." },
  { code: "run_not_gradable", match: "Only finished runs can be graded.", sentence: "This run is not finished. Grade it once it has finished." },
  // lib/playbooks/versions.ts
  { code: "config_unchanged", match: "The playbook already has this configuration.", sentence: "The playbook already has these settings. Nothing needs to change." },
  // Decisions (lib/playbooks/proposals.ts)
  { code: "proposal_missing", match: "Proposal not found.", sentence: "That proposal no longer exists. Reload the page." },
  { code: "proposal_decided", match: /^This proposal was already (approved|rejected)\.$/, sentence: "This proposal was already decided. Reload the page to see the result." },
  { code: "playbook_gone", match: "The playbook no longer exists.", sentence: "The playbook no longer exists. Reload the page." },
  { code: "reason_required", match: "A reason is required.", sentence: "Reason is empty. Say why you reject it." },
  // app/(workspace)/playbooks/actions.ts
  { code: "project_access", match: "You do not have access to that project.", sentence: "You do not have access to that project. Choose another project." },
  { code: "already_running", match: "This playbook is already running.", sentence: "This playbook is already running. Wait for the run to finish." },
  { code: "input_required", match: "This playbook needs an input text.", sentence: "Input is empty. Enter the input text and run again." },
  { code: "update_waiting", match: "The server is about to be updated, so no run starts now.", sentence: "The server is about to be updated. Run it again in a few minutes." },
  { code: "cannot_run", match: "The playbook cannot run.", sentence: "The playbook cannot run. Reload the page and try again." },
  { code: "example_note", match: "Choose good or bad and say why in a short note.", sentence: "Reference example is incomplete. Choose good or bad and say why in a short note." },
  { code: "example_unfinished", match: "Only finished runs can be reference examples.", sentence: "This run is not finished. Mark it once it has finished." },
  { code: "version_missing", match: "That version does not exist.", sentence: "That version does not exist. Choose another version." },
  // Codes the actions put in the address themselves.
  { code: "not_found", match: "Playbook not found.", sentence: "Playbook not found. Open the playbook list and choose another." },
  { code: "invalid_update", sentence: "Unable to apply task update. Reload the page and try again." },
  { code: "task_state_refused", sentence: "This task can no longer be changed that way. Reload the page to see its current state." },
  { code: "use_proposal_actions", sentence: "Playbook updates are approved or rejected through their proposal. Use the buttons in the task detail." }
];

const BY_CODE = new Map(ENTRIES.map((entry) => [entry.code, entry.sentence]));

export const ERROR_CODES: readonly string[] = [...BY_CODE.keys()];

function codeOf(message: string): string {
  const entry = ENTRIES.find(({ match }) => (typeof match === "string" ? match === message : match?.test(message)));
  return entry?.code ?? UNKNOWN_ERROR_CODE;
}

/** The value for the `error` parameter: de-duplicated codes, comma separated. The message text is never carried. */
export function errorCodes(messages: readonly string[]): string {
  return [...new Set(messages.map(codeOf))].join(",") || UNKNOWN_ERROR_CODE;
}

/** The sentences for an `error` parameter. A repeated parameter (an array) and unknown codes give the fallback. */
export function errorSentences(value: string | string[] | undefined): string[] {
  if (!value) return [];
  if (typeof value !== "string") return [FALLBACK_ERROR_SENTENCE];
  return [...new Set(value.split(",").map((code) => BY_CODE.get(code) ?? FALLBACK_ERROR_SENTENCE))];
}

const ADMIN_SENTENCES = new Map([
  ["invalid_email", "The invite was not sent. Enter a valid email address and choose a role."],
  ["invalid_role_update", "The role was not changed. Choose a user and a role, then save again."],
  ["invalid_user", "The user was not deactivated. Reload the page and try again."],
  ["invalid_settings", "Settings were not saved. Fill in every required field and keep numbers within their limits."],
  ["agent_host_unreachable", "The agent host did not answer. Nothing was changed. Try again in a minute."],
  ["invalid_feedback", "The feedback status was not changed. Reload the page and try again."]
]);

export const ADMIN_ERROR_CODES: readonly string[] = [...ADMIN_SENTENCES.keys()];

export function adminErrorSentence(value: string | string[] | undefined): string | undefined {
  if (!value) return undefined;
  return (typeof value === "string" ? ADMIN_SENTENCES.get(value) : undefined) ?? FALLBACK_ERROR_SENTENCE;
}
