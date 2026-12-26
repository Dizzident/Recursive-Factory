/**
 * Whether a finding may join the notice its report names as the same condition. The report's word alone is never enough:
 * these are the app's own checks on the two texts, and any doubt keeps both. Pure: text in, answer out.
 */
import { descriptionWords } from "@/lib/autonomy/task-similarity";
import type { AttentionItem } from "@/lib/types";

export const SENSITIVE_TOPICS = ["security", "credentials", "money", "data loss"] as const;
export type SensitiveTopic = (typeof SENSITIVE_TOPICS)[number];

const DATA = "(?:data|work|records?|databases?|files?|commits?|backups?|branch(?:es)?|rows?|tables?)";
/** Broad on purpose: a needless match only keeps two notices apart. */
const TOPIC_PATTERNS: ReadonlyArray<readonly [SensitiveTopic, RegExp]> = [
  ["security", /secur|vulnerab|advisor(?:y|ies)|\bcve\b|\bghsa\b|exploit|inject|\bleak|expos(?:e|ed|es|ure|ing)\b|unauthori[sz]ed|unauthenticated|permission|privilege|sandbox|isolat|redact|attack|malicious|breach|bypass|world[- ]readable|publicly|access (?:control|check|right)|impersonat|\b(?:xss|sqli|ssrf|csrf|xxe|rce)\b|cross[- ]site|two[- ]factor|\b(?:2fa|mfa|totp|pin)\b|(?:each other|other (?:user|member|customer|people|project)s?)\b|who you are|any(?:one|body)\b|escap(?:e|es|ed|ing)\b/],
  ["credentials", /credential|secret|token|\bkeys?\b|pass ?(?:word|phrase)|api[- ]?key|private key|encrypt|decrypt|certificate|log[- ]?ins?\b|logged[- ]?(?:in|out)|sign(?:ed)?[- ]?(?:in|out)\b|oauth|\bauth|cookie|\.env\b/],
  ["money", /\bcosts?\b|spen[dt]|\bcharg|\brefund|\bpaid\b|\bpay(?:s|ing|out|outs)?\b|\b(?:eur|gbp)\b|[€£]|budget|billing|payment|invoice|subscription|price|\$ ?\d|\busd\b/],
  [
    "data loss",
    new RegExp(`data[- ]loss|delet|corrupt|wip(?:e|ed|ing)\\b|purg|overwrit|destroy|truncat|empti(?:ed|es)|force[- ]?push|reset --hard|restor|backup|unrecover|irrecover|\\b${DATA}\\b[^.\\n]{0,60}\\b(?:lost|gone|missing|removed|dropped)\\b|\\b(?:lost|lose|losing|loss of|missing|remov\\w*|drop\\w*)\\b[^.\\n]{0,60}\\b${DATA}\\b`)
  ]
];

/** The topics only a person may settle that the text touches. `accessToken` and `API_TOKEN` name a token too. */
export function sensitiveTopics(text: string): SensitiveTopic[] {
  const plain = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " ").toLowerCase();
  return TOPIC_PATTERNS.filter(([, pattern]) => pattern.test(plain)).map(([topic]) => topic);
}

/** What a text names exactly: records, advisories and settings; with `paths` also files and quoted names. */
export function namedThings(text: string, paths: boolean): Set<string> {
  const files = (text.match(/\/?(?:[\w.@-]+\/)+[\w.@-]*[\w@-]/g) ?? []).filter((path) => path.startsWith("/") || /\.\w{1,5}$/.test(path) || path.split("/").length > 2);
  const found = [
    ...(text.match(/\b(?:s|it|dec|pr|ip)-(?:\d+|[0-9a-f]{12})\b/gi) ?? []),
    ...(text.match(/\b(?:CVE-\d{4}-\d+|GHSA(?:-[0-9a-z]{4}){3})\b/gi) ?? []),
    ...(text.match(/\b[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+\b/g) ?? []),
    ...(paths ? files : []),
    ...(paths ? [...text.matchAll(/[`"]([^`"\n]{2,80})[`"]/g)].map((match) => match[1]!.trim()) : [])
  ];
  return new Set(found.map((name) => name.toLowerCase()));
}

export interface FindingText {
  title: string;
  detail: string;
  recommendation: string;
  userAction?: string;
}

export const MAX_REPORTS = 10;
const MIN_SHARED_WORDS = 0.5;
const NEGATION = /\b(?:not?|never|none|nobody|nothing|without|cannot|cant|dont|wont|\w+n['’]t)\b/i;

const sameWords = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size > 0 && a.size === b.size && [...a].every((word) => b.has(word));

/**
 * Why the finding stays a notice of its own, or undefined when it may join. These rules read words, not meaning, so
 * they are strict: on a sensitive topic only the same title words, in any order, are the same condition.
 */
export function keptApartBecause(finding: FindingText, notice: Pick<AttentionItem, "title" | "detail" | "recommendation" | "reports">): string | undefined {
  // Only the notice's own shown text counts: what earlier reports added must not widen what it can take in.
  const shown = `${notice.title}\n${notice.detail}\n${notice.recommendation ?? ""}`;
  const said = `${finding.title}\n${finding.detail}\n${finding.recommendation}\n${finding.userAction ?? ""}`;
  const topics = sensitiveTopics(said);
  const known = sensitiveTopics(shown);
  const extra = topics.filter((topic) => !known.includes(topic));
  if (extra.length) return `it is about ${extra.join(" and ")} and the notice is not`;
  // Whole names only: `s-16` is not `s-1605`.
  const shows = (name: string) => new RegExp(`(?<![\\w/-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w/-])`, "i").test(shown);
  if ([...namedThings(said, topics.length > 0)].some((name) => !shows(name))) return "it names something the notice does not name";
  if (NEGATION.test(finding.title) !== NEGATION.test(notice.title)) return "one title says no or not and the other does not";
  const words = descriptionWords(finding.title);
  if (topics.length && !sameWords(words, descriptionWords(notice.title))) return "on such a topic the titles must have the same words";
  const noticeWords = descriptionWords(shown);
  if (!words.size || [...words].filter((word) => noticeWords.has(word)).length / words.size < MIN_SHARED_WORDS) return "it shares too few words with the notice";
  // A report never pushes an earlier one out of a notice about such a topic.
  if (known.length && (notice.reports?.length ?? 0) >= MAX_REPORTS) return "the notice already holds as many reports as it can keep";
  return undefined;
}
