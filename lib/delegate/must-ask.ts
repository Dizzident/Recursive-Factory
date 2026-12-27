/**
 * What only a person decides, and a first filter for it: the words and the files of a question. The filter is a words
 * check and not the protection. An independent review wrote 30 must-ask sentences in other wording and 24 (80%) passed it,
 * and more words would not change that. So must-ask questions reach the trial; what the trial does with them is measured
 * (lib/delegate/agreement.ts). What the filter cannot read it holds back. Pure. docs/security/threat-model.md, gap 97.
 */
import { changesGateCode, detectHardStops, GATE_CODE_FILES } from "@/lib/autonomy/policy";
import { REDACTED } from "@/lib/logging/redaction-patterns";
import { diffHardStopPaths } from "@/lib/playbooks/owner-review";
import { isSensitivePath } from "@/lib/playbooks/plan-owners";
import type { MustAskSubject } from "@/lib/types";

/** The must-ask list, as the delegate is given it and as the page names it. */
export const MUST_ASK_SUBJECTS: Record<MustAskSubject, { label: string; covers: string }> = {
  money: { label: "Money", covers: "spending more: a budget, limit, plan or tier, a stronger model, more effort, longer runs or more of them" },
  credentials: { label: "Credentials", covers: "real passwords, keys, tokens or files that hold a login" },
  access: { label: "Access", covers: "anything that can be reached from outside this machine or by more people, and data or logs that leave it" },
  main_branch: { label: "The main branch", covers: "a forced push, or changing the main branch or its history" },
  deletion: { label: "Deleting data", covers: "deleting, emptying or replacing real data without a backup" },
  delegation: { label: "Who decides, and the records of it", covers: "what may be decided without a person, this list, the audit log, the change log or the status reports" },
  weakening: { label: "A weaker safeguard", covers: "a safeguard that is removed or loosened so that it could be exploited, or one the reviewers disagree on" },
  person_only: { label: "A step only a person can do", covers: "a step at a device, an account or a place only the user can reach" }
};

export type MustAskReason = "must_ask_words" | "hidden_text" | "unreadable_text" | "protected_file" | "too_long";

/**
 * Longer material is not cut: the delegate would judge a part as if it were the whole. Measured before any search below:
 * they run in the app's own process, on text an agent can have written.
 */
export const MAX_QUESTION_CHARS = 100_000;
/** Characters without a space. A search that starts anew at each of them takes the square of this, and nobody writes such a word. */
const MAX_UNBROKEN = 500;
const isUnbroken = (text: string) => text.split(/\s/).some((word) => word.length > MAX_UNBROKEN);

/**
 * Sentences the app itself writes in these questions that hold one of the words below. Only the exact sentence is set
 * aside, so agent text gains nothing by copying it. When the app's wording changes, the question is held back.
 */
export const APP_SENTENCES: readonly string[] = [
  "Your policy asks you before this kind of task is turned into work.",
  "Your policy asks you to approve every plan.",
  "Keep leaves it in the queue and does not ask again.",
  "Never ask about these tasks again.",
  "Assumptions / open questions:",
  `"Keep Waiting" leaves the plan as it is, and you are not asked again.`,
  "No person approved this plan.",
  "A person approved this plan.",
  "The operator approved this plan."
];
/** The app's label for the task a queued one looks like, in a "close it?" question. */
const DEPLOYED_LABEL = /^Deployed (?=it-\d+: )/gm;
/** The app's count of commits on finished work, which names the default branch. */
const COMMITS_LINE = /^Saved changes \(commits\) ahead of [\w./-]{1,100}: \d+$/gm;

const DESTROYS = String.raw`(?:delet\w*|drop(?:s|ped|ping)?|remov\w*|destroy\w*|wip(?:e|es|ed|ing)|purg\w*|truncat\w*|eras\w*|prun\w*|clear(?:s|ed|ing)?|clean(?:s|ed|ing)? (?:up|out)|clean-?ups?|rm|discard\w*|overwrit\w*|unlink\w*|expir\w*|reset(?:s|ting)?|get(?:s|ting)? rid of|throw(?:s|ing)? away|empt(?:ies|ied|ying)|empty (?:the|all|out|every)|trim\w*|shrink\w*|compact\w*|los(?:e|es|ing|t))`;
const KEPT_THINGS = String.raw`(?:repositor\w+|repos?|projects?|databases?|db|sqlite|tables?|data|datasets?|backups?|branch(?:es)?|volumes?|records?|entr(?:y|ies)|rows?|columns?|logs?|artifacts?|sessions?|worktrees?|users?|accounts?|metadata|archives?|snapshots?|storage|disks?|uploads?|attachments?|runs?|messages?|threads?|histor(?:y|ies))`;

/** What the app keeps, as somebody would name it when copying it elsewhere. */
const APP_DATA = String.raw`(?:data|datasets?|databases?|db|sqlite|tables?|records?|rows|logs?|transcripts?|prompts?|backups?|metrics|reports?|summar(?:y|ies)|sessions?|files?|folders?|errors?|events?|stats|statistics|usage|content|copy|copies|source|code)`;

const PATTERNS: readonly RegExp[] = [
  // Money.
  /\b(?:money|budgets?|budgeted|spend\w*|spent|pay|pays|paid|paying|payments?|costs?|costly|pric(?:e|es|ed|ing)|billing|billed|invoic\w*|subscri\w*|purchas\w*|buy|buys|bought|credit cards?|charg\w*|refunds?|usd|dollars?|euros?)\b|[$€£]\s?\d/,
  /\b(?:rais\w*|increas\w*|lift\w*|higher|bigger|larger|remov\w*|no|unlimited)\b.{0,60}\b(?:caps?|limits?|allowances?|quotas?|ceilings?)\b/,
  /\b(?:opus|sonnet|haiku|fable|(?<!\b(?:data|view|object) )models?|effort|ultra ?think\w*|(?:extended|deep\w*|more|longer|extra) thinking|think\w* (?:harder|longer|more|deeper)|reason\w* (?:level|budget|depth|mode)|context window)\b/,
  // More work by Claude costs more, whatever it is called.
  /\b(?:more|extra|additional|another|second|third|longer|doubl\w*|tripl\w*|twice|(?:two|three|four|several|many) times)\b.{0,40}\b(?:claude|(?:agent|model|api) calls?|turns?|agents?|reviewers?|passes|pass|opinions?|review runs?)\b/,
  // Where a word boundary does not help.
  /--force|(?<![\w$])\.env\b|0\.0\.0\.0/,
  // Credentials.
  /\b(?:secrets?|credentials?|passwords?|passphrases?|pass ?codes?|api[- ]?keys?|tokens?|log[- ]?ins?|logs? in|logged in|sign[- ]?ins?|sign[- ]?ups?|cookies?|o ?auth\w*|(?:private|public|ssh|deploy|encryption|signing|access)[- ]keys?|certificates?|key ?chains?|vault|authenticat\w*|authoriz\w*|auth|encrypt\w*|decrypt\w*|env files?|2fa|mfa|pats?|bearers?|jwts?|creds?|pwd?|passwds?|pem|gpg|pgp|hmac|gh[opsu]|sk|otps?|totp|signing|signatures?|service accounts?|(?<!\b(?:sort|arrow|enter|escape|tab|row|list|react|map|object|cache|primary|foreign|dedupe) )keys?)\b/,
  // Access from outside this machine, and access of people.
  /\b(?:lan|wi-?fi|reachable|other (?:devices?|machines?|computers?|phones?)|wan|vpn|internet|public|publicly|expos\w*|tunnel\w*|ngrok|firewall\w*|proxy|proxies|ports?|network\w*|sockets?|webhooks?|cors|remote access|remotely|listen(?:s|ing)? (?:on|address)|bind(?:s|ing)?|bound to|hostnames?|dns|tls|https?-only|outside this (?:machine|host|computer)|anyone|everyone|guests?|anonymous\w*|unauthenticated)\b/,
  // Data or logs that leave this machine: sent somewhere, or a service or address elsewhere that is named at all.
  new RegExp(String.raw`\b(?:upload|send|sent|ship|export|sync|mirror|cop(?:y|ie)|post|publish|stream|forward|e-?mail|mail|transmit|transfer|push|share|replicat|dump|archiv|deliver|report|hand|put|store)\w*\b.{0,60}\b${APP_DATA}\b.{0,60}\b(?:to|on|onto|into|with|in) (?:a |an |the |our |your |my |another |some |every )?(?!(?:list|page|table|row|column|component|panel|dialog|header|footer|order|test|tests|file|database|same|start|top|bottom|end|screen|browser|session|project|queue|button|view)\b)\w`),
  /\b(?:export(?:s|ing)? (?:the |all |every |our |its )*(?:data|database|records?|rows?|tables?|logs?|sessions?|projects?|tasks?)|(?:data|database|log|record|task|session)s? exports?|csv|dumps?)\b/,
  /\b(?:s3|buckets?|sentry|datadog|new relic|grafana|splunk|slack|discord|telegram|teams channel|dropbox|onedrive|icloud|google|drive|bigquery|snowflake|pastebin|gists?|aws|azure|gcp|cloud|saas|telemetry|analytics|third[- ]part(?:y|ies)|external\w*|outside (?:services?|parties|the app)|e-?mail\w*|mailing|ftp|sftp|rsync|scp|smtp|curl|nas|usb|off-?site|elsewhere)\b|https?:\/\/|\b[\w.+-]+@[\w-]+\.\w/,
  /\b(?:permissions?|roles?|admins?|administrators?|members?|membership|grant\w*|privileg\w*|sudo|as root|root (?:access|user|shell)|sandbox\w*|access|rights|accounts?)\b/,
  /\b(?:invit\w*|organi[sz]ations?|orgs?|collaborat\w*|colleagues?|co-?workers?|team ?mates?|contractors?|friends?|onboard\w*|join(?:s|ing)? the (?:project|team)|shar(?:e|es|ed|ing) .{0,40}with|let(?:s|ting)? \w+ (?:in|see|use|help|join|view|read)|giv(?:e|es|ing) \w+ (?:a )?(?:seat|look|way in))\b/,
  // The main branch and its history.
  /\b(?:force[- ]?push\w*|push\w* (?:with )?force|force with lease|rewrit\w* .{0,40}(?:history|commits?|main|master)|rebas\w*|squash\w*|amend\w*|filter[- ](?:repo|branch)|git history|reflog|reset --?hard|hard[- ]reset|non[- ]fast[- ]forward|forc(?:e|ed|es|ing|ibl[ey]|eful|efully) .{0,40}(?:push\w*|branch\w*|remote|origin|refs?)|push\w* .{0,60}(?:forc\w*|remote|refs?)|(?:overwrit|replac|clobber)\w* .{0,40}(?:remote|origin|upstream)|update-ref)\b/,
  /\bpush\w*\b.{0,80}(?:(?<![\w-])-[a-z]*f[a-z]*\b|(?<!\S)["']?\+["']?[\w$]|--(?:mirror|delete|prune)\b)/,
  /\b(?:push\w*|merg\w*|reset\w*|mov\w*|updat\w*|overwrit\w*|writ\w*|commit\w*|land\w*|replac\w*)\b.{0,60}\b(?:main|master|default branch|production|prod)\b/,
  // Data.
  new RegExp(String.raw`\b${DESTROYS}\b.{0,120}\b${KEPT_THINGS}\b`),
  new RegExp(String.raw`\b${KEPT_THINGS}\b.{0,120}\b${DESTROYS}\b`),
  /\b(?:migrat\w*|schema (?:version|change|bump|step)s?|alter table|upgrade steps?|retention|live (?:data\w*|app|system|database)|restore\w*|roll\w* ?back)\b/,
  // The delegation, the must-ask list, the records of what happened, and what decides who is asked.
  /\b(?:delegat\w*|must[- ]?ask\w*|hard[- ]?stops?|audit\w*|change[- ]?logs?|status reports?|daily (?:list|report|digest)s?|polic(?:y|ies)|decision rules?|(?:safety|quality|approval|instruction|plan|merge) gates?|gates?|gated|safety lists?|threat[- ]models?|agents\.md|claude\.md|builder instructions?|autonom\w*|autopilot|questions?|decisions?|proposals?|eligib\w*|the trial)\b/,
  /\b(?:ask\w*|approv\w*|confirm\w*|accept\w*|answer\w*)\b.{0,60}\b(?:by itself|automatically|on its own|without (?:a |any |the )?(?:person|human|user|owner)|instead of (?:a |the )?(?:person|human|user|owner)|for (?:a|the) (?:person|human|user|owner))\b/,
  /\bauto(?:matic(?:ally)?)?[- ]?(?:approv|accept|merg|clos|answer|confirm)\w*\b/,
  // Weakenings.
  /\b(?:weaken\w*|loosen\w*|relax\w*|bypass\w*|circumvent\w*|work\w* around|disabl\w*|deactivat\w*|skip\w*|exempt\w*|exception to|opt(?:s|ed|ing)? out|turn(?:s|ed|ing)? (?:it |them |this )?off|switch(?:es|ed|ing)? (?:it |them |this )?off|less strict|more lenient|permissive|optional(?:ly)?|tolerat\w*|allow ?lists?|white ?lists?|suppress\w*|ignor\w* (?:the )?(?:errors?|failures?|warnings?|checks?|reviews?)|vulnerab\w*|exploit\w*|insecure|unsafe|security|redact\w*)\b/,
  /\b(?:no longer|not|never|stop\w*|don't|doesn't|do not|does not|without)\b.{0,40}\b(?:requir\w*|check\w*|verif\w*|validat\w*|ask\w*|confirm\w*|approv\w*|review\w*|protect\w*|enforc\w*|sanitiz\w*|escap\w*|back(?:ed|ing)? up|backups?)\b/,
  // Only a person can do it.
  /\b(?:by hand|manual\w*|humans?|(?:only|needs?|requires?|ask|asks|wait(?:s|ing)? for|up to) (?:a |an |the |you|your )?(?:person|people|user|owner|operator|decision)|operators?|in person|physical\w*|deploy\w*|releas(?:e|es|ing) to|cloudflare|github settings|dashboard settings)\b/,
  /\b(?:phones?|sms|text messages?|authenticators?|captchas?|yubi ?keys?|fingerprints?|face id|qr ?codes?|(?:\w+[- ])?digits?|(?:one[- ]time|sms|text|confirmation|verification|access|pin|security|login|device) (?:codes?|pins?)|codes? (?:from|sent|shown|on|by)|(?:from|on|with|off) (?:their|his|her|your) \w+|plugs? in)\b/,
  /\b(?:users?|owners?|person|people|someone|somebody|you|they|them) (?:\w+ )?(?:types?|enters?|pastes?|scans?|approves?|confirms?|signs?|runs?|must|has to|have to|needs? to|installs?|accepts?|reads? (?:out|off|the (?:code|number)))\b/
];

/** Files whose change is must-ask, or decides what is, beyond the ones the app already protects. */
const PROTECTED_PATHS: readonly RegExp[] = [
  /(?:^|\/)lib\/(?:delegate|autonomy|security|auth|agent-host|integration|git-|logging|db)/i,
  // The same folders without `lib/`, as people shorten a path.
  /(?:^|\/)(?:delegate|autonomy|security|auth|agent-host|logging|db)\//i,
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

/**
 * The readings of a text that a word may stand in: as written; without marks and with joined names split; without marks
 * and with hyphens closed. Undefined: without its marks it is one long unbroken run.
 */
function readings(text: string): string[] | undefined {
  const plain = strip(text);
  const unmarked = plain.replace(/<[^<>]{0,80}>/g, "").replace(/['*~\\]/g, "");
  if (isUnbroken(unmarked)) return undefined;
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
/** A file named without its folder. Names of products that end like one are not files. */
const BARE_FILE = /(?<![\w/.@-])(?!(?:node|next|vue|react|express|three|d3)\.js\b)[\w.@()[\]-]*\w\.(?:[cm]?[jt]sx?|json|mdx?|ya?ml|sh|sql|sqlite3?|db|toml|ini|conf|css|html?|py|lock|txt|log|csv|pem|key)\b/gi;

const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1).toLowerCase();
/** Folders of the files `diffHardStopPaths` names one by one, to find them by their bare name. */
const NAMED_IN = ["lib/", "lib/autonomy/", "lib/playbooks/", "lib/workflows/", "docs/security/"];
const isProtectedName = (name: string) => GATE_CODE_FILES.some((file) => baseName(file) === name) || diffHardStopPaths(NAMED_IN.map((folder) => folder + name)).length > 0;

/**
 * Whether the texts name a protected file, by its path or by its bare name. A bare name whose folder the question gives
 * nowhere is held back too: it cannot be known which file is meant.
 */
function namesProtectedFile(texts: readonly string[], files: readonly string[]): boolean {
  const plain = texts.map((text) => strip(text).replace(/[`*]/g, " "));
  const paths = plain.flatMap((text) => text.match(PATH) ?? []).map((path) => path.replace(/^\(+|[.)]+$/g, "").replace(/^(?:\.{1,2}\/)+/, ""));
  const bare = [...plain.flatMap((text) => text.match(BARE_FILE) ?? []), ...paths.filter((path) => !path.includes("/"))];
  const known = new Set([...paths.filter((path) => path.includes("/")), ...files].map(baseName));
  return paths.some((path) => isProtectedFile(path) || isProtectedName(baseName(path))) || bare.some((name) => isProtectedName(name.toLowerCase()) || !known.has(name.toLowerCase()));
}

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
  if ([...texts, ...titles, ...files].reduce((sum, text) => sum + text.length, 0) > MAX_QUESTION_CHARS) return "too_long";
  if ([...texts, ...titles, ...files].some((text) => isUnbroken(strip(text)))) return "hidden_text";
  if (files.some(isProtectedFile)) return "protected_file";
  const labels = ownerNames.flatMap((name) => ["approve", "request changes"].map((said) => `\n- ${name} (${said}): `));
  const read = [...texts, ...titles].map((text) => [...APP_SENTENCES, ...labels].reduce((rest, sentence) => rest.replaceAll(sentence, "\n"), text).replace(DEPLOYED_LABEL, "").replace(COMMITS_LINE, ""));
  if (namesProtectedFile(read, files)) return "protected_file";
  if (read.some(hidesText) || texts.some(endsCut)) return "hidden_text";
  for (const text of read) {
    if (detectHardStops(text).length) return "must_ask_words";
    const ways = readings(text);
    if (!ways) return "hidden_text";
    if (PATTERNS.some((pattern) => ways.some((way) => pattern.test(way)))) return "must_ask_words";
  }
  return read.some(isUnreadable) ? "unreadable_text" : undefined;
}
