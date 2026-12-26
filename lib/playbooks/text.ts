import { REDACTED, SECRET_WORDS, TOKEN_SHAPE_PATTERNS } from "@/lib/logging/redaction-patterns";

// The same keys as SECRET_KEY_SOURCE, but tried only from the start of a `[\w.-]` run, which is then read once. A
// match from inside a run is never needed: the start of the run holds the same word and comes first. `api key` with a
// space is the one key that spans two runs.
const KEY_RUN = `(?<![\\w.-])(?:(?=[\\w.-]*(?:${SECRET_WORDS}))[\\w.-]+|[\\w.-]*api key[\\w.-]*)`;

// A key with its separator, and a value. What follows a key can be another key ("token: password: x"): the value is then
// what follows the last one, or it would be left standing. The number of keys in a row is limited, so that a long run of
// them does not fill the stack of the regex engine.
const KEY = `["']?${KEY_RUN}["']?\\s*[:=]\\s*`;
const VALUE = `(?:"[^"]*"|'[^']*'|[^\\s,;}]+)`;
const KEYED_VALUE = `(?:[[{(]{0,3}${KEY}){1,9}${VALUE}`;
// A second word of an Authorization value, or a bare token. When it is itself a key, its value goes with it.
const LONG_WORD = `(?=[A-Za-z0-9._~+/=-]{8})(?:${KEYED_VALUE}|[A-Za-z0-9._~+/=-]+)`;
// Further long words after it, up to one that is a key itself: that one is read on its own, with its value.
const MORE_LONG_WORDS = `(?:\\s+(?=[A-Za-z0-9._~+/=-]{8})[A-Za-z0-9._~+/=-]+(?![A-Za-z0-9._~+/=-]|["']?\\s*[:=]))*`;

const PATTERNS: Array<[RegExp, string]> = [
  // Private key blocks first so nothing inside them is half-matched
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
  // Authorization headers: "Authorization: Bearer x" as a whole, then bare Bearer/Basic tokens
  [new RegExp(`\\b(authorization["']?\\s*[:=]\\s*["']?)(?:${KEYED_VALUE}|(?:(?:Bearer|Basic|Token)\\s*|(?<=["'])\\s+)?(?:${KEYED_VALUE}|[^\\s"',;}]+))(?:\\s+${LONG_WORD}${MORE_LONG_WORDS})?`, "gi"), `$1${REDACTED}`],
  [new RegExp(`\\b(Bearer|Basic)\\s+${LONG_WORD}`, "gi"), `$1 ${REDACTED}`],
  // key=value, key: value and "key":"value" for secret-looking keys
  [new RegExp(`(${KEY})(?:${KEYED_VALUE}|${VALUE})`, "gi"), `$1${REDACTED}`]
];

// An email address is a local part, `@` and a domain. One global regex for it was quadratic on long runs, so
// redactEmails starts from each `@` instead.
const LOCAL_CHAR = /^[A-Za-z0-9._%+-]$/;
const WORD_CHAR = /^\w$/;
const EMAIL_DOMAIN = /[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/y;

// What may stand before `git`: the start, whitespace, `url=`, or opening quotes and brackets that are not themselves
// inside a word. `o'git@`, `jane=git@`, `a.git@`, `x-git@`, `user:git@` and `//git@` stay addresses.
const BEFORE_SCP_REMOTE = /(?:^|\s|url=|(?:^|[\s:,]|url=)["'`([{<]{1,4})$/i;
const BEFORE_SSH_URL = /(?:^|[\s"'`([{<=])ssh:\/\/$/;
// Path segments hold a letter or digit, and the path must not run on into an `@`. A first segment of digits only is a port.
const SEGMENT = "[\\w.~-]*[A-Za-z0-9][\\w.~-]*";
const PATH_END = "(?![\\w.~/@-])";
const SCP_PATH = new RegExp(`^:(?!\\d+/)${SEGMENT}(?:/${SEGMENT})+/?${PATH_END}`);
const SSH_URL_PATH = new RegExp(`^(?::\\d{1,5})?(?:/${SEGMENT}){2,}/?${PATH_END}`);

/**
 * True for the one email-shaped text that is kept: the user `git` in an SSH remote with a repository path,
 * `git@host:owner/repo` or `ssh://git@host[:port]/owner/repo` (docs/security/policy.md §5).
 */
function isGitRemote(address: string, offset: number, text: string): boolean {
  if (!address.startsWith("git@")) {
    return false;
  }
  // A short window: enough for the longest prefix above, and `^` can only match it at the real start of the text.
  const before = text.slice(Math.max(0, offset - 16), offset);
  const rest = text.slice(offset + address.length, offset + address.length + 300);
  return BEFORE_SSH_URL.test(before) ? SSH_URL_PATH.test(rest) : BEFORE_SCP_REMOTE.test(before) && SCP_PATH.test(rest);
}

/**
 * Replaces what `/\b[A-Za-z0-9._%+-]+@<domain>\b/g` would match, except git remotes, in linear time: for each `@` the
 * address starts at the leftmost word boundary among the local-part characters before it, after the previous match.
 */
function redactEmails(text: string): string {
  let result = "";
  let copied = 0;
  let matched = 0;
  for (let at = text.indexOf("@"); at !== -1; at = text.indexOf("@", at + 1)) {
    let start = at;
    while (start > matched && LOCAL_CHAR.test(text[start - 1])) start--;
    while (start < at && WORD_CHAR.test(text[start - 1] ?? "") === WORD_CHAR.test(text[start])) start++;
    if (start === at) continue;
    EMAIL_DOMAIN.lastIndex = at + 1;
    if (!EMAIL_DOMAIN.test(text)) continue;
    matched = EMAIL_DOMAIN.lastIndex;
    if (!isGitRemote(text.slice(start, matched), start, text)) {
      result += text.slice(copied, start) + REDACTED;
      copied = matched;
    }
  }
  return result + text.slice(copied);
}

const MAX_REDACTION_PASSES = 20;

/**
 * Removes secrets from free text before it is placed in a prompt. Defence in depth: logs are already redacted by key.
 * What a pass leaves can hold a match of its own ("Authorization: [REDACTED] password: ..."), so it is read again until
 * nothing changes, at most MAX_REDACTION_PASSES times: redacting the result once more then changes nothing (no text is
 * known that needs more).
 */
export function redactText(text: string): string {
  let result = text;
  for (let pass = 0; pass < MAX_REDACTION_PASSES; pass += 1) {
    const before = result;
    result = redactOnce(before);
    if (result === before) break;
  }
  return result;
}

function redactOnce(text: string): string {
  let result = text;
  for (const [pattern, replacement] of [...TOKEN_SHAPE_PATTERNS, ...PATTERNS]) {
    result = result.replace(pattern, replacement);
  }
  // Email addresses last, so a remote under a secret key or with a token in it is already gone.
  return redactEmails(result);
}

/** Truncates to a character budget and says so, so the agent knows data is missing. */
export function capText(text: string, maxChars: number, what = "output"): string {
  if (text.length <= maxChars) {
    return text;
  }
  const dropped = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n…[${what} truncated: ${dropped} more characters omitted]`;
}

/**
 * Cuts prose a later step must act on (owner notes) at the last sentence end within the limit, else at whitespace, and
 * says inline how much is missing. The text must already be redacted; the `[REDACTED]` marker is never split.
 */
export function truncateAtSentence(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  // One character past the limit, so a sentence or word that ends exactly at the limit counts.
  const window = text.slice(0, maxChars + 1);
  let end = 0;
  for (const match of window.matchAll(/[.!?]["'`)\]]*(?=\s)/g)) {
    end = match.index + match[0].length;
  }
  // A sentence end near the start would throw away most of the note: cut between words instead.
  if (end < maxChars / 2) {
    const space = window.search(/\s\S*$/);
    end = space >= maxChars / 2 ? space : maxChars;
  }
  for (let at = text.indexOf(REDACTED); at !== -1 && at < end; at = text.indexOf(REDACTED, at + 1)) {
    if (at + REDACTED.length > end) end = at;
  }
  const kept = text.slice(0, end).replace(/[\ud800-\udbff]$/, "").trimEnd();
  return `${kept} …[truncated: ${text.length - kept.length} more characters omitted]`;
}

/** Redacts, collapses control characters and caps one value for single-line display. */
export function oneLine(text: string, maxChars: number): string {
  const flat = redactText(text).replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars)}…` : flat;
}

const LINE_ENDS = /\r\n|[\n\v\f\r\u0085\u2028\u2029]/;

/**
 * Every line marked, so text from a session or a review cannot pose as a heading or an instruction outside its block.
 * The material is redacted again as a whole, so the mark starts with `;`: no redaction value runs through it, or a
 * `token:` ending one line would replace the next line's mark, or the first words after the block.
 */
export const quote = (text: string) =>
  [...text.split(LINE_ENDS).map((line) => `;> ${line}`), ";> (end of quoted text)"].join("\n");

// Characters that show nothing or turn the reading order: format characters, fillers and controls other than line ends.
const UNSEEN = /\u034f|\p{Variation_Selector}|[\p{Cf}\u115f\u1160\u2800\u3164\uffa0\u0000-\u0008\u000e-\u001f\u007f-\u0084\u0086-\u009f]/gu;
/** Text without characters a reader cannot see, and with at most two marks stacked on a letter. */
export const visibleText = (text: string) => text.replace(UNSEEN, "").replace(/(\p{M}{2})\p{M}+/gu, "$1");

/** Between the app's own lines and what an agent wrote. Only the app writes it as a line: every line of an agent is marked. */
export const AGENT_TEXT_HEADING = "An agent wrote what follows, or part of it. The app has not checked it:";

/** Words of an agent inside a line of the app: nothing unseen, on one line, and no other quotation mark that looks like the end of the quote. */
export const inQuotes = (text: string, max: number) => `"${oneLine(visibleText(text).replace(/\s+/g, " "), max).replace(/["\u00ab\u00bb\u02ba\u02dd\u05f4\u201c-\u201f\u2033\u2036\u275d\u275e\u301d-\u301f\uff02]|['\u2018\u2019]{2,}/g, "'")}"`;

/**
 * The app's own lines first, then the heading, then the agent's text with every line marked. Each part is redacted on its
 * own: over the whole, a title that ends in "password:" would take the heading and a mark with it.
 */
export function withAgentText(appLines: readonly string[], text: string): string {
  const own = appLines.map((line) => redactText(visibleText(line).split(LINE_ENDS).join(" ")));
  return [...own, ...(own.length ? [""] : []), AGENT_TEXT_HEADING, quote(redactText(visibleText(text)))].join("\n");
}

/** Redacts each line on its own, for a text `withAgentText` made: what spans lines in the agent's part is already gone. */
export const redactLines = (text: string) => text.split("\n").map(redactText).join("\n");

/** Takes the two parts apart again, for a page that shows them apart; undefined without an agent's part. */
export function splitAgentText(detail: string): { app: string; agent: string } | undefined {
  const lines = detail.split("\n");
  const at = lines.indexOf(AGENT_TEXT_HEADING);
  if (at < 0) return undefined;
  const agent = lines.slice(at + 1).map((line) => line.replace(/^;> ?/, ""));
  return { app: lines.slice(0, at).join("\n").trim(), agent: agent.filter((line, index) => index < agent.length - 1 || line !== "(end of quoted text)").join("\n") };
}
