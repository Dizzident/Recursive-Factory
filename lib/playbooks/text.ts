import { REDACTED, SECRET_KEY_SOURCE, TOKEN_SHAPE_PATTERNS } from "@/lib/logging/redaction-patterns";

const PATTERNS: Array<[RegExp, string]> = [
  // Private key blocks first so nothing inside them is half-matched
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
  // Authorization headers: "Authorization: Bearer x" as a whole, then bare Bearer/Basic tokens
  [/\b(authorization["']?\s*[:=]\s*["']?)(?:Bearer|Basic|Token)?\s*[^\s"',;}]+(?:\s+[A-Za-z0-9._~+/=-]{8,})?/gi, `$1${REDACTED}`],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  // key=value, key: value and "key":"value" for secret-looking keys
  [new RegExp(`(["']?${SECRET_KEY_SOURCE}["']?\\s*[:=]\\s*)(?:"[^"]*"|'[^']*'|[^\\s,;}]+)`, "gi"), `$1${REDACTED}`]
];

const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g;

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

/** Removes secrets from free text before it is placed in a prompt. Defence in depth: logs are already redacted by key. */
export function redactText(text: string): string {
  let result = text;
  for (const [pattern, replacement] of [...TOKEN_SHAPE_PATTERNS, ...PATTERNS]) {
    result = result.replace(pattern, replacement);
  }
  // Email addresses last, so a remote under a secret key or with a token in it is already gone.
  return result.replace(EMAIL_PATTERN, (address, offset: number, whole: string) => (isGitRemote(address, offset, whole) ? address : REDACTED));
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
