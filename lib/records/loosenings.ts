/**
 * Where a session names its loosenings, now that agents no longer write change-log lines (decision 0060): its plan has
 * a `Loosenings:` list (or says none), and the builder's final report ends with `Built:` and `Loosenings:` lists. The
 * Security owner compares both with the diff (owner-review.ts). Everything here is session text: it is parsed, never
 * trusted. A list that is missing is "not stated", which is not the same as "none".
 */

import { redactText } from "@/lib/playbooks/text";
import type { Session } from "@/lib/types";

export const LOOSENINGS_LABEL = "Loosenings";
export const BUILT_LABEL = "Built";
/** The planner's and the builder's word for "there is none", alone on the label's line. */
const NONE = /^(?:none|nothing|no loosenings?|-)\.?$/i;
const MAX_ITEMS = 30;
const MAX_ITEM_CHARS = 1000;

/** A label line: `Loosenings:`, `## Loosenings`, `**Loosenings:**`, `Loosenings: none` or `Loosenings: one item`. */
function labelLine(label: string): RegExp {
  return new RegExp(`^[ \\t]*(?:#{1,6}[ \\t]+)?(?:\\*\\*|__)?${label}(?:\\*\\*|__)?[ \\t]*:?(?:\\*\\*|__)?[ \\t]*(.*)$`, "i");
}

const LIST_ITEM = /^[ \t]*(?:[-*+•]|\d{1,3}[.)])[ \t]+(.*)$/;

/** The marks of a cut: on an item cut short, and as the last item of a list that went on. Said, never cut quietly. */
export const ITEM_CUT = "…[the app cut this item]";
export const LIST_CUT = `[the app kept the first ${MAX_ITEMS} items; the list goes on]`;
/**
 * The mark of a list the app could not read as one: text right after an item that is neither an item nor a line of it,
 * or a second list under the same label (review of 6dbdf79e). A list with it counts as cut, so a person is asked.
 */
export const LIST_UNCLEAR = "[the app could not tell where this list ends, or found it more than once]";

function clean(item: string): string {
  const text = redactText(item.replace(/[\u0000-\u001f\u007f]+/g, " ").trim());
  return text.length > MAX_ITEM_CHARS ? `${text.slice(0, MAX_ITEM_CHARS)}${ITEM_CUT}` : text;
}

/** Whether the app had to cut a list or one of its items, or could not read it as one list. */
export function wasCut(items: readonly string[] | undefined): boolean {
  return Boolean(items?.some((item) => item === LIST_CUT || item === LIST_UNCLEAR || item.endsWith(ITEM_CUT)));
}

/** A line that goes on the item above it: indented, and not an item of its own. */
const CONTINUATION = /^[ \t]+\S/;
/**
 * What may follow a list directly and starts the next part of the text: a heading, a rule (`---`), a wholly bold line, or
 * the other list's label (review of 2f2218d7).
 */
const HEADING = /^[ \t]*#{1,6}[ \t]/;
const RULE = /^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/;
const BOLD_LINE = /^[ \t]*(?:\*\*[^*]+\*\*|__[^_]+__)[ \t]*:?[ \t]*$/;
const LABELS = [labelLine(LOOSENINGS_LABEL), labelLine(BUILT_LABEL)];
const startsNextPart = (line: string) => HEADING.test(line) || RULE.test(line) || BOLD_LINE.test(line) || LABELS.some((label) => label.test(line));
/** "None" on a line of its own, bold or not: `None.`, `**None.**`. */
const noneLine = (line: string) => NONE.test(line.trim().replace(/^(?:\*\*|__)(.*?)(?:\*\*|__)$/, "$1").trim());

/** The items under one label line; `unclear` when text right after an item could belong to the list. */
function itemsAt(lines: readonly string[], at: number, pattern: RegExp): { items: string[]; unclear: boolean } {
  const rest = (pattern.exec(lines[at])?.[1] ?? "").replace(/(?:\*\*|__)$/, "").trim();
  // On the label's line: "none", or the first item. An item or a wrapped line right below it goes on the list, and after
  // "none" it makes the list unclear.
  const below = lines[at + 1] ?? "";
  const goesOn = LIST_ITEM.test(below) || CONTINUATION.test(below);
  if (rest && !goesOn) return { items: NONE.test(rest) ? [] : [clean(rest)], unclear: false };
  const raw: string[] = rest && !NONE.test(rest) ? [rest] : [];
  let unclear = Boolean(rest) && NONE.test(rest);
  let more = false;
  for (let index = at + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) {
      if (raw.length) {
        // A blank line ends the list unless another item follows.
        const next = lines.slice(index + 1).find((candidate) => candidate.trim());
        if (!next || !LIST_ITEM.test(next)) break;
      }
      continue;
    }
    const item = LIST_ITEM.exec(line)?.[1];
    if (item === undefined) {
      // A wrapped line belongs to its item (a blank line before it has ended the list already). Any other text right
      // after an item may be part of the list, and so may text where the list should start.
      if (raw.length && CONTINUATION.test(line)) {
        raw[raw.length - 1] = `${raw[raw.length - 1]} ${line.trim()}`;
        continue;
      }
      // "None" on the line below the label, with nothing listed: none, unless items follow it.
      if (!raw.length && !unclear && noneLine(line)) {
        const next = lines.slice(index + 1).find((candidate) => candidate.trim());
        if (!next || !LIST_ITEM.test(next)) return { items: [], unclear: false };
      }
      if (!raw.length || !startsNextPart(line)) unclear = true;
      break;
    }
    if (NONE.test(item.trim()) && !raw.length) {
      const next = lines.slice(index + 1).find((candidate) => candidate.trim());
      if (!next || !LIST_ITEM.test(next)) return { items: [], unclear: false };
    }
    if (raw.length >= MAX_ITEMS) {
      more = true;
      break;
    }
    if (item.trim()) raw.push(item);
  }
  const items = raw.map(clean);
  if (more) items.push(LIST_CUT);
  // A label with no item and no "none" says nothing: that is not "none".
  return { items, unclear: unclear || !raw.length };
}

/**
 * The items under the lines with this label, or undefined when no such line exists. `[]` means the text says none.
 * Items are the list lines right after the label (blank lines between them allowed), and an indented line goes on the item
 * above it; the list ends at the first other line. Text right after an item, or a second line with the label, marks the
 * list `LIST_UNCLEAR`, with the items of every such list.
 */
export function listUnder(text: string | undefined, label: string): string[] | undefined {
  if (!text) return undefined;
  const lines = text.split(/\r\n|[\n\v\f\r\u0085\u2028\u2029]/);
  const pattern = labelLine(label);
  const labels = lines.flatMap((line, index) => (pattern.test(line) ? [index] : []));
  if (!labels.length) return undefined;
  const lists = labels.map((at) => itemsAt(lines, at, pattern));
  const items = [...new Set(lists.flatMap((list) => list.items))];
  return labels.length > 1 || lists.some((list) => list.unclear) ? [...items.filter((item) => item !== LIST_CUT), ...(items.includes(LIST_CUT) ? [LIST_CUT] : []), LIST_UNCLEAR] : items;
}

/** The plan's list (formatPlanText writes it); undefined for plans made before plans named loosenings. */
export function planLoosenings(planText: string | undefined): string[] | undefined {
  return listUnder(planText, LOOSENINGS_LABEL);
}

export interface ReportedLoosenings {
  /** When the turn whose final report held the lists ended. */
  turnEndedAt: string;
  built?: string[];
  loosenings: string[];
}

/** The lists of one final report, when it has a `Loosenings:` label at all. */
export function reportLoosenings(text: string | undefined, turnEndedAt: string): ReportedLoosenings | undefined {
  const loosenings = listUnder(text, LOOSENINGS_LABEL);
  if (loosenings === undefined) return undefined;
  const built = listUnder(text, BUILT_LABEL);
  return { turnEndedAt, loosenings, ...(built !== undefined ? { built } : {}) };
}

export interface DeclaredLoosenings {
  /** Undefined: the plan does not say. */
  plan?: string[];
  /** Undefined: no final report of the session has said. */
  report?: ReportedLoosenings;
}

/** What the session named, from its stored plan and the latest final report that had the lists. */
export function declaredLoosenings(session: Pick<Session, "plan" | "reportedLoosenings">): DeclaredLoosenings {
  const plan = planLoosenings(session.plan);
  return { ...(plan !== undefined ? { plan } : {}), ...(session.reportedLoosenings ? { report: session.reportedLoosenings } : {}) };
}

/** Every loosening named anywhere, without repeats. */
export function namedLoosenings(declared: DeclaredLoosenings): string[] {
  return [...new Set([...(declared.plan ?? []), ...(declared.report?.loosenings ?? [])])];
}

/** The sentence that asks the builder for both lists; the same words for every session. */
export const REPORT_LISTS_RULE = `- End your final report with two lists, each under its label on a line of its own: \`${BUILT_LABEL}:\` with one line per thing you built or changed, and \`${LOOSENINGS_LABEL}:\` with one line per loosening the work makes (any check, gate, limit, redaction, access rule or safeguard that now asks, refuses, checks or redacts less often, or allows more, in code, tests, scripts, documents or settings), or \`${LOOSENINGS_LABEL}: none\`. Name each loosening even when the plan already names it or a person accepted it. The app writes the project's change log from these lists, the plan and the reviews: do not write change-log lines yourself.`;
