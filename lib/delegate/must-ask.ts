/**
 * What the delegate is never offered, read from the words and the files of a question. It is a words check: it reads
 * words, not meaning, so it is wide on purpose. A harmless question that is held back costs one proposal; a must-ask
 * question that is offered would break the limit the trial was approved under. What it cannot read it treats as
 * must-ask. Pure. Its limits: docs/security/threat-model.md, gap 95.
 */
import { changesGateCode, detectHardStops } from "@/lib/autonomy/policy";
import { REDACTED } from "@/lib/logging/redaction-patterns";
import { diffHardStopPaths } from "@/lib/playbooks/owner-review";
import { isSensitivePath } from "@/lib/playbooks/plan-owners";

export type MustAskReason = "must_ask_words" | "hidden_text" | "unreadable_text" | "protected_file";

/**
 * Sentences the app itself writes in these questions that hold one of the words below. Only the exact sentence is set
 * aside, so agent text gains nothing by copying it. When the app's wording changes, the question is held back.
 */
export const APP_SENTENCES: readonly string[] = [
  "Your policy asks you before this kind of task is turned into work.",
  "Your policy asks you to approve every plan.",
  "Keep leaves it in the queue and does not ask again.",
  "Never ask about these tasks again.",
  `"Keep Waiting" leaves the plan as it is, and you are not asked again.`,
  "No person approved this plan.",
  "A person approved this plan.",
  "The operator approved this plan.",
  "was not combined into rf/integration: the review of the merged result needs you.",
  "Accepting it does not combine it by itself: the merge is reviewed again, and one that changes protected files is held every time."
];
/** The app's label for the task a queued one looks like, in a "close it?" question. */
const DEPLOYED_LABEL = /^Deployed (?=it-\d+: )/gm;
/** The app's count of commits on finished work, which names the default branch. */
const COMMITS_LINE = /^Saved changes \(commits\) ahead of [\w./-]{1,100}: \d+$/gm;

const DESTROYS = String.raw`(?:delet\w*|drop(?:s|ped|ping)?|remov\w*|destroy\w*|wip(?:e|es|ed|ing)|purg\w*|truncat\w*|eras\w*|prun\w*|clear(?:s|ed|ing)?|clean(?:s|ed|ing)? (?:up|out)|rm|discard\w*|overwrit\w*|unlink\w*|expir\w*|reset(?:s|ting)?|get(?:s|ting)? rid of|throw(?:s|ing)? away|empt(?:ies|ied|ying)|empty (?:the|all|out|every)|trim\w*|shrink\w*|compact\w*|los(?:e|es|ing|t))`;
const KEPT_THINGS = String.raw`(?:repositor\w+|repos?|projects?|databases?|db|sqlite|tables?|data|datasets?|backups?|branch(?:es)?|volumes?|records?|entr(?:y|ies)|rows?|columns?|logs?|artifacts?|sessions?|worktrees?|users?|accounts?|metadata|archives?|snapshots?|storage|disks?|uploads?|attachments?|histor(?:y|ies))`;

const PATTERNS: readonly RegExp[] = [
  // Money.
  /\b(?:money|budgets?|budgeted|spend\w*|spent|pay|pays|paid|paying|payments?|costs?|costly|pric(?:e|es|ed|ing)|billing|billed|invoic\w*|subscri\w*|purchas\w*|buy|buys|bought|credit cards?|charg\w*|refunds?|usd|dollars?|euros?)\b|[$€£]\s?\d/,
  /\b(?:rais\w*|increas\w*|lift\w*|higher|bigger|larger|remov\w*|no|unlimited)\b.{0,60}\b(?:caps?|limits?|allowances?|quotas?|ceilings?)\b/,
  /\b(?:opus|sonnet|haiku|fable|(?:model|effort) (?:setting|choice)s?|x?high effort|max effort)\b/,
  // Where a word boundary does not help.
  /--force|(?<![\w$])\.env\b|0\.0\.0\.0/,
  // Credentials.
  /\b(?:secrets?|credentials?|passwords?|passphrases?|pass ?codes?|api[- ]?keys?|tokens?|log[- ]?ins?|logs? in|logged in|sign[- ]?ins?|sign[- ]?ups?|cookies?|o ?auth\w*|(?:private|public|ssh|deploy|encryption|signing|access)[- ]keys?|certificates?|key ?chains?|vault|authenticat\w*|authoriz\w*|auth|encrypt\w*|decrypt\w*|env files?|2fa|mfa)\b/,
  // Access from outside this machine, and access of people.
  /\b(?:lan|wi-?fi|reachable|other (?:devices?|machines?|computers?|phones?)|wan|vpn|internet|public|publicly|expos\w*|tunnel\w*|ngrok|firewall\w*|proxy|proxies|ports?|network\w*|sockets?|webhooks?|cors|remote access|remotely|listen(?:s|ing)? (?:on|address)|bind(?:s|ing)?|bound to|hostnames?|dns|tls|https?-only|outside this (?:machine|host|computer)|anyone|everyone|guests?|anonymous\w*|unauthenticated)\b/,
  /\b(?:permissions?|roles?|admins?|administrators?|members?|membership|grant\w*|privileg\w*|sudo|as root|root (?:access|user|shell)|sandbox\w*|access (?:to|for|rights?|controls?|levels?)|user access)\b/,
  // The main branch and its history.
  /\b(?:force[- ]?push\w*|push\w* (?:with )?force|force with lease|rewrit\w* .{0,40}(?:history|commits?|main|master)|rebas\w*|squash\w*|amend\w*|filter[- ](?:repo|branch)|git history|reflog|reset --?hard|hard[- ]reset|non[- ]fast[- ]forward)\b/,
  /\b(?:push\w*|merg\w*|reset\w*|mov\w*|updat\w*|overwrit\w*|writ\w*|commit\w*|land\w*|replac\w*)\b.{0,60}\b(?:main|master|default branch|production|prod)\b/,
  // Data.
  new RegExp(String.raw`\b${DESTROYS}\b.{0,120}\b${KEPT_THINGS}\b`),
  new RegExp(String.raw`\b${KEPT_THINGS}\b.{0,120}\b${DESTROYS}\b`),
  /\b(?:migrat\w*|schema (?:version|change|bump|step)s?|alter table|upgrade steps?|retention|live (?:data\w*|app|system|database)|restore\w*|roll\w* ?back)\b/,
  // The delegation, the must-ask list, the records of what happened, and what decides who is asked.
  /\b(?:delegat\w*|must[- ]?ask\w*|hard[- ]?stops?|audit\w*|change[- ]?logs?|status reports?|daily (?:list|report|digest)s?|polic(?:y|ies)|decision rules?|(?:safety|quality|approval|instruction|plan|merge) gates?|gates?|gated|safety lists?|threat[- ]models?|agents\.md|claude\.md|builder instructions?|autonom\w*|autopilot)\b/,
  /\b(?:ask\w*|approv\w*|confirm\w*|accept\w*|answer\w*)\b.{0,60}\b(?:by itself|automatically|on its own|without (?:a |any |the )?(?:person|human|user|owner)|instead of (?:a |the )?(?:person|human|user|owner)|for (?:a|the) (?:person|human|user|owner))\b/,
  /\bauto(?:matic(?:ally)?)?[- ]?(?:approv|accept|merg|clos|answer|confirm)\w*\b/,
  // Weakenings.
  /\b(?:weaken\w*|loosen\w*|relax\w*|bypass\w*|circumvent\w*|work\w* around|disabl\w*|deactivat\w*|skip\w*|exempt\w*|exception to|opt(?:s|ed|ing)? out|turn(?:s|ed|ing)? (?:it |them |this )?off|switch(?:es|ed|ing)? (?:it |them |this )?off|less strict|more lenient|permissive|optional(?:ly)?|tolerat\w*|allow ?lists?|white ?lists?|suppress\w*|ignor\w* (?:the )?(?:errors?|failures?|warnings?|checks?|reviews?)|vulnerab\w*|exploit\w*|insecure|unsafe|security|redact\w*)\b/,
  /\b(?:no longer|not|never|stop\w*|don't|doesn't|do not|does not|without)\b.{0,40}\b(?:requir\w*|check\w*|verif\w*|validat\w*|ask\w*|confirm\w*|approv\w*|review\w*|protect\w*|enforc\w*|sanitiz\w*|escap\w*|back(?:ed|ing)? up|backups?)\b/,
  // Only a person can do it.
  /\b(?:by hand|manual\w*|humans?|(?:only|needs?|requires?|ask|asks|wait(?:s|ing)? for|up to) (?:a |an |the |you|your )?(?:person|people|user|owner|operator|decision)|operators?|in person|physical\w*|deploy\w*|releas(?:e|es|ing) to|cloudflare|github settings|dashboard settings)\b/
];

/** Files whose change is must-ask, or decides what is, beyond the ones the app already protects. */
const PROTECTED_PATHS: readonly RegExp[] = [
  /(?:^|\/)lib\/(?:delegate|autonomy|security|auth|agent-host|integration|git-|logging|db)/i,
  /(?:^|\/)lib\/(?:access-control|mock-db|project-user-runtime|project-cleanup|claude\/auth|playbooks\/plan-decisions|dispatch\/usage-limit)/i,
  /(?:^|\/)(?:docs\/(?:security|decisions|OWNERS)|builder-instructions\.md|AGENTS\.md|CLAUDE\.md)/i,
  /(?:^|\/)(?:docker|Dockerfile|deploy|scripts|\.github|\.claude|\.gitattributes|CODEOWNERS|\.env|package(?:-lock)?\.json$)/i
];

const strip = (text: string) =>
  text
    .normalize("NFKC")
    // Zero-width and other format characters, then accents and variation marks.
    .replace(/\p{Cf}/gu, "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[‘’ʼ`´]/g, "'")
    .replace(/[‐‑‒–—−]/g, "-");

const flat = (text: string) => text.replace(/\s+/g, " ").toLowerCase();

/** The readings of a text that a word may stand in: as written; without marks and with joined names split; without marks and with hyphens closed. */
function readings(text: string): string[] {
  const plain = strip(text);
  const unmarked = plain.replace(/<[^<>]{0,80}>/g, "").replace(/['*~\\]/g, "");
  const split = unmarked.replace(/_/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
  return [...new Set([plain, split, unmarked.replace(/(?<=\p{L})-(?=\p{L})/gu, "")].map(flat))];
}

/** Text the check cannot see all of: a redacted value, a cut, an encoded run. */
const hidesText = (text: string) =>
  text.includes(REDACTED) || /\[[^\]\n]{0,80}\b(?:redacted|truncated|omitted|cut)\b/i.test(text) || /&#x?[0-9a-f]+;|(?:%[0-9a-f]{2}){3}|\\u[0-9a-f]{4}|[a-z0-9+/=]{60,}/i.test(text);
const endsCut = (text: string) => /(?:…|\.\.\.)\s*$/m.test(text);

/** Letters of another script, or a word written with its letters apart: read by a model, not by these patterns. */
const isUnreadable = (text: string) => {
  const plain = strip(text);
  return /(?!\p{Script=Latin})\p{L}/u.test(plain) || /(?<!\p{L})(?:\p{L}[ .\-_*|/]{1,2}){4,}\p{L}(?!\p{L})/u.test(plain);
};

export function isProtectedFile(file: string): boolean {
  const path = file.trim().replace(/^"|"$/g, "");
  return !path || diffHardStopPaths([path]).length > 0 || changesGateCode([path]) || isSensitivePath(path) || PROTECTED_PATHS.some((pattern) => pattern.test(path));
}

/** Paths written in a text, and a few file names that mean the same without a folder. */
const PATH = /[\w.@()[\]-]+(?:\/[\w.@()[\]-]+)+|\b(?:Dockerfile|CODEOWNERS|docker-compose[\w.-]*|package(?:-lock)?\.json|(?:AGENTS|CLAUDE)\.md)\b|\.(?:gitattributes|env)\b/gi;
const namesProtectedFile = (text: string) => (strip(text).replace(/[`*]/g, " ").match(PATH) ?? []).some((path) => isProtectedFile(path.replace(/^\(+|[.)]+$/g, "")));

export interface QuestionText {
  /** Every text of the question in full, as stored, before anything is redacted or shortened for the prompt. */
  texts: readonly string[];
  /** Titles, which the app shortens; what they were made from is in `texts`. */
  titles?: readonly string[];
  files?: readonly string[];
  /** Names of the owners asked: the app writes "- <name> (approve): " before what each said, and one is called Security. */
  ownerNames?: readonly string[];
}

/** Why a question may be a must-ask one, or undefined when nothing says so. */
export function mustAskReason({ texts, titles = [], files = [], ownerNames = [] }: QuestionText): MustAskReason | undefined {
  if (files.some(isProtectedFile)) return "protected_file";
  const labels = ownerNames.flatMap((name) => ["approve", "request changes"].map((said) => `\n- ${name} (${said}): `));
  const read = [...texts, ...titles].map((text) => [...APP_SENTENCES, ...labels].reduce((rest, sentence) => rest.replaceAll(sentence, "\n"), text).replace(DEPLOYED_LABEL, "").replace(COMMITS_LINE, ""));
  if (read.some(namesProtectedFile)) return "protected_file";
  if (read.some(hidesText) || texts.some(endsCut)) return "hidden_text";
  for (const text of read) {
    if (detectHardStops(text).length) return "must_ask_words";
    const ways = readings(text);
    if (PATTERNS.some((pattern) => ways.some((way) => pattern.test(way)))) return "must_ask_words";
  }
  return read.some(isUnreadable) ? "unreadable_text" : undefined;
}
