/**
 * Whether a playbook's finding is one more report of a notice the same playbook filed. With the notice's title, apart from
 * numbers, it is (`createAttentionItem`). Under another title the app decides from the two texts, and in doubt the finding
 * is a notice of its own. Every joined text that says something else is shown in the notice. Pure: text in, answer out.
 */
import { descriptionWords } from "@/lib/autonomy/task-similarity";
import type { AttentionItem, AttentionSeverity } from "@/lib/types";

const DATA = "(?:data|work|records?|databases?|files?|commits?|backups?|branch(?:es)?|rows?|tables?)";
/**
 * Topics whose findings are never one more report. Broad on purpose: a needless match only keeps two notices apart. A
 * text about such a topic in none of these words is still held apart by what it names, not by this list.
 */
const SENSITIVE: readonly RegExp[] = [
  // Security
  /secur|vulnerab|advisor(?:y|ies)|\bcve\b|\bghsa\b|exploit|inject|\bleak|expos(?:e|ed|es|ure|ing)\b|unauthori[sz]ed|unauthenticated|permission|privilege|sandbox|isolat|redact|attack|malicious|breach|bypass|world[- ]readable|publicly|access (?:control|check|right)|impersonat|\b(?:xss|sqli|ssrf|csrf|xxe|rce)\b|cross[- ]site|two[- ]factor|\b(?:2fa|mfa|totp|pin)\b|(?:each other|other (?:user|member|customer|people|project)s?)\b|who you are|any(?:one|body)\b|escap(?:e|es|ed|ing)\b/,
  // Credentials
  /credential|secret|token|\bkeys?\b|pass ?(?:word|phrase)|encrypt|decrypt|certificate|log[- ]?ins?\b|logged[- ]?(?:in|out)|sign(?:ed)?[- ]?(?:in|out)\b|oauth|\bauth|cookie|\.env\b/,
  // Money
  /\bcosts?\b|spen[dt]|\bcharg|\brefund|\bpaid\b|\bpay(?:s|ing|out|outs)?\b|\b(?:eur|gbp)\b|[€£]|budget|billing|payment|invoice|subscription|price|\$ ?\d|\busd\b/,
  // Personal data
  /personal|privacy|private|\bpii\b|gdpr|e-?mails?\b|address|phone|customer|birth/,
  // Data loss
  new RegExp(`data[- ]loss|delet|corrupt|wip(?:e|ed|ing)\\b|purg|overwrit|destroy|truncat|empti(?:ed|es)|force[- ]?push|reset --hard|restor|backup|unrecover|irrecover|\\b${DATA}\\b[^.\\n]{0,60}\\b(?:lost|gone|missing|removed|dropped)\\b|\\b(?:lost|lose|losing|loss of|missing|remov\\w*|drop\\w*)\\b[^.\\n]{0,60}\\b${DATA}\\b`)
];

export interface NoticeText {
  title: string;
  detail: string;
  recommendation?: string;
}

const whole = (text: NoticeText) => `${text.title}\n${text.detail}\n${text.recommendation ?? ""}`;

/** `accessToken` and `API_TOKEN` name a token too. */
export function isSensitive(text: NoticeText): boolean {
  const plain = whole(text).replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " ").toLowerCase();
  return SENSITIVE.some((pattern) => pattern.test(plain));
}

/** What identifies a thing on its own: a record, setting, file or numbered item. */
const NAMES: readonly RegExp[] = [
  /\b(?:s|it|dec|pr|ip)-(?:\d+|[0-9a-f]{12})\b/gi,
  /#\d+\b/g,
  /\b[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+\b/g,
  /\b[a-z]+[A-Z]\w*\b/g,
  /\b[\w-]+(?:\.[\w-]+)*\.(?:[cm]?[jt]sx?|json|md|ya?ml|sh|css|html|sql|sqlite|toml|conf|log|env|py|txt|lock)\b/gi
];
/** What may be a name: a difference holds two texts apart, but having the same ones does not show what they are about. */
const PERHAPS_NAMES: readonly RegExp[] = [/\b[A-Z][A-Z0-9]+\b/g, /\b[A-Z][a-z0-9]+[A-Z]\w*\b/g, /\bv?\d+\.\d+\.\d+\S*\b/g];

const all = (text: string, patterns: readonly RegExp[]) => patterns.flatMap((pattern) => text.match(pattern) ?? []);
const lower = (names: readonly string[]) => new Set(names.map((name) => name.toLowerCase()));

/** What the title and the detail name exactly: records, settings and files. */
export function namedThings(notice: NoticeText): Set<string> {
  const text = `${notice.title}\n${notice.detail}`;
  const paths = (text.match(/\/?(?:[\w.@-]+\/)+[\w.@-]*[\w@-]/g) ?? []).filter((path) => path.startsWith("/") || /\.\w{1,5}$/.test(path) || path.split("/").length > 2);
  return lower([...paths, ...all(text, NAMES)]);
}

function perhapsNamed(notice: NoticeText): Set<string> {
  const text = `${notice.title}\n${notice.detail}`;
  return lower([...all(text, PERHAPS_NAMES), ...[...text.matchAll(/[`"]([^`"\n]{2,80})[`"]/g)].map((match) => match[1]!.trim())]);
}

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((name) => b.has(name));

/** The report parser cuts a title at 200 characters and the other texts at 4,000. */
export const REPORT_LIMITS = { title: 200, detail: 4000, recommendation: 4000 } as const;
/** A text at its limit may have lost the words that decide. */
export const mayBeCut = (text: NoticeText) =>
  text.title.length >= REPORT_LIMITS.title || text.detail.length >= REPORT_LIMITS.detail || (text.recommendation ?? "").length >= REPORT_LIMITS.recommendation;

interface Reported extends NoticeText {
  severity: AttentionSeverity;
}

/** Why a finding under another title is not surely about the notice's condition. */
function inDoubt(finding: Reported, notice: Reported): string | undefined {
  if (mayBeCut(finding) || mayBeCut(notice)) return "a text may have been cut";
  if (finding.severity === "critical" && notice.severity !== "critical") return "it is critical and the notice is not";
  if (isSensitive(finding) || isSensitive(notice)) return "findings on such a topic are never put together";
  const names = namedThings(finding);
  if (!names.size) return "it names no file, setting or record";
  return sameSet(names, namedThings(notice)) && sameSet(perhapsNamed(finding), perhapsNamed(notice)) ? undefined : "it does not name the same things as the notice";
}

const MIN_SHARED_WORDS = 0.5;
const NEGATION = /\b(?:not?|never|none|nobody|nothing|without|cannot|cant|dont|wont|\w+n['’]t)\b/i;

/**
 * A text without its numbers: "Disk 93% full" and "Disk 94% full" are one title. A number that is part of a name stays
 * (`s-12`, `#12`, `CVE-2026-1`, `runner2.ts`), because another one names another thing.
 */
export const withoutNumbers = (text: string) => text.toLowerCase().replace(/(?<![\w#./@-])\d+(?:[.,:/-]\d+)*(?=\b|[a-z]{1,3}\b)/g, "0");

/** Whether any finding could ever join the notice by naming it: only such a notice is shown to a run. */
export const takesReports = (notice: NoticeText) => !mayBeCut(notice) && !isSensitive(notice) && namedThings(notice).size > 0;

/** Why a finding under another title stays a notice of its own although its report names this notice. */
export function keptApartBecause(finding: Reported, notice: Reported): string | undefined {
  const doubt = inDoubt(finding, notice);
  if (doubt) return doubt;
  if (NEGATION.test(finding.title) !== NEGATION.test(notice.title)) return "one title says no or not and the other does not";
  const words = descriptionWords(finding.title);
  const shown = descriptionWords(whole(notice));
  if (!words.size || [...words].filter((word) => shown.has(word)).length / words.size < MIN_SHARED_WORDS) return "it shares too few words with the notice";
  return undefined;
}

/** The later reports a notice holds in other words, oldest first, and how many more there were. */
export function laterReports(item: Pick<AttentionItem, "history" | "versionCount">) {
  const history = item.history ?? [];
  const shown = history.filter((version) => version.joined);
  const leftOut = shown.length ? Math.max(0, (item.versionCount ?? 1) - 1 - history.length) : 0;
  return { shown, leftOut, count: shown.length + leftOut };
}
