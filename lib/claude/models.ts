import { PLAYBOOK_EFFORTS } from "@/lib/types";
import type { ModelChoice, ModelUse, PlaybookEffort } from "@/lib/types";

/** The models offered as choices. Another full id is accepted too: the list says what is known, not what is allowed. */
export const KNOWN_MODELS: readonly { id: string; name: string; note: string }[] = [
  { id: "claude-fable-5-2", name: "Fable 5.2", note: "strongest, dearest" },
  { id: "claude-opus-5-6", name: "Opus 5.6", note: "strong, about twice the price of Sonnet" },
  { id: "claude-sonnet-5-6", name: "Sonnet 5.6", note: "good all-round" },
  { id: "claude-haiku-5-5", name: "Haiku 5.5", note: "cheapest, for simple jobs" },
  { id: "opus", name: "Newest Opus", note: "Claude Code picks the version" },
  { id: "sonnet", name: "Newest Sonnet", note: "Claude Code picks the version" },
  { id: "haiku", name: "Newest Haiku", note: "Claude Code picks the version" }
];

export const EFFORT_LABELS: Record<PlaybookEffort, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra high", max: "Maximum" };

/** What the planner and the builder of a new project start with, and what schema step 34 gives existing projects. */
export const DEFAULT_ROLE_MODEL: Readonly<ModelChoice> = { model: "claude-opus-5-6", effort: "high" };

export const MODEL_REFUSED = "model_refused";
/** The select's value for "I type the id myself". */
export const OTHER_MODEL = "other";

const MODEL_ID = /^[A-Za-z0-9._:\-[\]]{1,64}$/;

/** Problems with a model and effort before they are stored. The same rule for playbooks, the planner and the builder. */
export function modelChoiceErrors(choice: { model?: string; effort?: string }): string[] {
  const errors: string[] = [];
  if (choice.effort !== undefined && !(PLAYBOOK_EFFORTS as readonly string[]).includes(choice.effort)) errors.push("Unknown effort level.");
  // An id that starts with a dash would be read by the CLI as another option.
  if (choice.model !== undefined && (!MODEL_ID.test(choice.model) || choice.model.startsWith("-") || choice.model === OTHER_MODEL)) {
    errors.push("Model may only contain letters, digits and . _ : - [ ].");
  }
  return errors;
}

/** Reads the two model fields and the effort of a form. `problem` is set when the fields contradict each other. */
export function readModelFields(data: FormData): { model?: string; effort?: string; problem?: string } {
  const text = (key: string) => String(data.get(key) ?? "").trim();
  const choice = text("model");
  const typed = text("otherModel");
  const effort = text("effort") || undefined;
  if (choice === OTHER_MODEL) return typed ? { model: typed, effort } : { effort, problem: "Another model was chosen without an id." };
  if (typed) return { model: choice || undefined, effort, problem: "A model id was typed, but another choice is selected." };
  return { model: choice || undefined, effort };
}

export function modelName(model: string): string {
  return KNOWN_MODELS.find((entry) => entry.id === model)?.name ?? model;
}

/** What happens when nothing is set. No flag is passed, so the installed Claude Code decides and can change it. */
export const CLI_DEFAULT_TEXT = "Claude Code's own default";

export function describeModel(choice: ModelChoice | undefined): string {
  return choice?.model ? modelName(choice.model) : CLI_DEFAULT_TEXT;
}

export function describeEffort(choice: ModelChoice | undefined): string {
  return choice?.effort ? EFFORT_LABELS[choice.effort] : "Model's own default";
}

/** "Opus 5.6 at high effort", for a sentence. */
export function describeModelUse(use: ModelUse): string {
  const asked = `${use.model ? modelName(use.model) : CLI_DEFAULT_TEXT}${use.effort ? ` at ${EFFORT_LABELS[use.effort].toLowerCase()} effort` : ""}`;
  return use.reported && (!use.model || reportedAnother(use.model, [use.reported])) ? `${asked} (Claude Code reported ${modelName(use.reported)})` : asked;
}

/** Whether Claude Code reports other models than the one asked for. An alias matches any id that has its name in it. */
export function reportedAnother(asked: string | undefined, reported: readonly string[]): boolean {
  if (!asked || !reported.length) return false;
  const wanted = asked.replace(/\[.*$/, "").toLowerCase();
  return !reported.some((model) => (wanted.startsWith("claude-") ? model.toLowerCase().startsWith(wanted) : model.toLowerCase().includes(wanted)));
}

/**
 * Whether a FAILED run's text says that the model does not exist or may not be used. The phrases are those in the
 * Claude CLI 2.1.358 and the API's not-found error; how the CLI wraps them was not tried with a real call. Anything not
 * recognised stays an ordinary failure. Never ask this about a run that succeeded: agents write about models too.
 */
export function isModelRefusal(text: string | undefined): boolean {
  if (!text) return false;
  return (
    /issue with the selected model|session's model cannot be used/i.test(text) ||
    /\bmodel\b[^\n]{0,120}(may not exist|does not exist|not have access to it|is not available on your)/i.test(text) ||
    /not_found_error[^\n]{0,120}\bmodel:/i.test(text)
  );
}

/** What a person reads when a model is refused. `setting` names where the model is set. */
export function modelRefusedSentence(model: string | undefined, setting: string): string {
  return `Claude does not accept ${model ? `the model "${model}"` : "its default model"}: it does not exist, or this account may not use it. It is set for ${setting}; choose another one there.`;
}
