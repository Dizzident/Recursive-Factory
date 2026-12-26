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

function clean(item: string): string {
  const text = redactText(item.replace(/[\u0000-\u001f\u007f]+/g, " ").trim());
  return text.length > MAX_ITEM_CHARS ? `${text.slice(0, MAX_ITEM_CHARS)}${ITEM_CUT}` : text;
}

/** Whether the app had to cut a list or one of its items. */
export function wasCut(items: readonly string[] | undefined): boolean {
  return Boolean(items?.some((item) => item === LIST_CUT || item.endsWith(ITEM_CUT)));
}

/**
 * The items under the LAST line with this label, or undefined when no such line exists. `[]` means the text says none.
 * Items are the list lines right after the label (blank lines between them allowed); the list ends at the first other line.
 */
export function listUnder(text: string | undefined, label: string): string[] | undefined {
  if (!text) return undefined;
  const lines = text.split(/\r\n|[\n\v\f\r\u0085\u2028\u2029]/);
  const pattern = labelLine(label);
  let at = -1;
  for (let index = 0; index < lines.length; index += 1) if (pattern.test(lines[index])) at = index;
  if (at === -1) return undefined;
  const rest = (pattern.exec(lines[at])?.[1] ?? "").replace(/(?:\*\*|__)$/, "").trim();
  if (rest) return NONE.test(rest) ? [] : [clean(rest)];
  const items: string[] = [];
  for (let index = at + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (items.length >= MAX_ITEMS) {
      // Another item after the last one kept: the list goes on, and that is said.
      const next = lines.slice(index).find((candidate) => candidate.trim());
      if (next !== undefined && LIST_ITEM.test(next)) items.push(LIST_CUT);
      break;
    }
    if (!line.trim()) {
      if (items.length) {
        // A blank line ends the list unless another item follows.
        const next = lines.slice(index + 1).find((candidate) => candidate.trim());
        if (!next || !LIST_ITEM.test(next)) break;
      }
      continue;
    }
    const item = LIST_ITEM.exec(line)?.[1];
    if (item === undefined) break;
    if (NONE.test(item.trim()) && !items.length) {
      const next = lines.slice(index + 1).find((candidate) => candidate.trim());
      if (!next || !LIST_ITEM.test(next)) return [];
    }
    if (item.trim()) items.push(clean(item));
  }
  return items;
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
