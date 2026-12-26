/**
 * The redaction rules as they were before it-716 made them linear (commit 7701985), kept as the oracle for the
 * differential test in tests/playbooks-redaction-performance.test.ts. The code below the markers is a verbatim copy of
 * lib/logging/redaction-patterns.ts and of the redaction part of lib/playbooks/text.ts (only `export` words and the
 * import were dropped, and the exports at the end added). It is slow on long input on purpose: do not "fix" it.
 *
 * A deliberate later change to the redaction rules must update this copy in the same commit, so that the test keeps
 * comparing the fast code with the intended rules. Security reviews such a change.
 */

// --- lib/logging/redaction-patterns.ts ---
/** Shared secret patterns used by the logger (lib/logging/logger.ts) and the playbook text redactor (lib/playbooks/text.ts). */
const REDACTED = "[REDACTED]";

/** Key names whose values are always secret. */
const SECRET_KEY_PATTERNS = [/token/i, /password/i, /passwd/i, /secret/i, /authorization/i, /cookie/i, /api[-_ ]?key/i];

function isSecretKey(key: string): boolean {
  return SECRET_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

/** Regex source matching a key name that contains a secret word (for `key=value` / `"key":"value"` pairs in free text). */
const SECRET_KEY_SOURCE = "(?:[\\w.-]*(?:token|password|passwd|secret|authorization|cookie|api[-_ ]?key)[\\w.-]*)";

/** Secret shapes that are recognisable on their own, whatever key they sit under. */
const TOKEN_SHAPE_PATTERNS: Array<[RegExp, string]> = [
  [/\bsk-ant-[A-Za-z0-9_-]{8,}/g, REDACTED],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, REDACTED],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, REDACTED],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED],
  // URLs / connection strings with embedded credentials (user:pass@ or token-only user@ for db schemes)
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, `$1${REDACTED}@`],
  [/\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?):\/\/)[^\s/@:]+@/gi, `$1${REDACTED}@`]
];

function redactTokenShapes(text: string): string {
  let result = text;
  for (const [pattern, replacement] of TOKEN_SHAPE_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

// --- lib/playbooks/text.ts ---
// Changed on purpose on 2026-12-26: what follows a secret key can be another key, whose value goes with it; the long
// words after an Authorization value go too; and the rules run until nothing changes.
const KEY = `["']?${SECRET_KEY_SOURCE}["']?\\s*[:=]\\s*`;
const VALUE = `(?:"[^"]*"|'[^']*'|[^\\s,;}]+)`;
const KEYED_VALUE = `(?:[[{(]{0,3}${KEY}){1,9}${VALUE}`;
const LONG_WORD = `(?=[A-Za-z0-9._~+/=-]{8})(?:${KEYED_VALUE}|[A-Za-z0-9._~+/=-]+)`;
const MORE_LONG_WORDS = `(?:\\s+(?=[A-Za-z0-9._~+/=-]{8})[A-Za-z0-9._~+/=-]+(?![A-Za-z0-9._~+/=-]|["']?\\s*[:=]))*`;

const PATTERNS: Array<[RegExp, string]> = [
  // Private key blocks first so nothing inside them is half-matched
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
  // Authorization headers: "Authorization: Bearer x" as a whole, then bare Bearer/Basic tokens
  [new RegExp(`\\b(authorization["']?\\s*[:=]\\s*["']?)(?:${KEYED_VALUE}|(?:Bearer|Basic|Token)?\\s*(?:${KEYED_VALUE}|[^\\s"',;}]+))(?:\\s+${LONG_WORD}${MORE_LONG_WORDS})?`, "gi"), `$1${REDACTED}`],
  [new RegExp(`\\b(Bearer|Basic)\\s+${LONG_WORD}`, "gi"), `$1 ${REDACTED}`],
  // key=value, key: value and "key":"value" for secret-looking keys
  [new RegExp(`(${KEY})(?:${KEYED_VALUE}|${VALUE})`, "gi"), `$1${REDACTED}`]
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
function redactText(text: string): string {
  let result = text;
  for (let pass = 0; pass < 20; pass += 1) result = redactOnce(result);
  return result;
}

function redactOnce(text: string): string {
  let result = text;
  for (const [pattern, replacement] of [...TOKEN_SHAPE_PATTERNS, ...PATTERNS]) {
    result = result.replace(pattern, replacement);
  }
  // Email addresses last, so a remote under a secret key or with a token in it is already gone.
  return result.replace(EMAIL_PATTERN, (address, offset: number, whole: string) => (isGitRemote(address, offset, whole) ? address : REDACTED));
}

export { TOKEN_SHAPE_PATTERNS as referenceTokenShapePatterns, redactText as referenceRedactText, redactTokenShapes as referenceRedactTokenShapes };

// --- The glued JWT rule of lib/ci-watch/excerpts.ts before it-724 (commit 07fa5b8) ---
// Separate from the pre-it-716 copy above. It is the JWT entry of `TOKEN_SHAPE_PATTERNS` as of that commit with only
// the leading `\b` removed (the `\b` inside the lookbehind stays). It is quadratic on a long run of `eyJ`: do not "fix" it.
export const referenceGluedJwtPattern: [RegExp, string] = [/(?=eyJ)(?<!\beyJ[A-Za-z0-9_-]*?)eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED];
