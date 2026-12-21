const REDACTED = "[REDACTED]";

const SECRET_KEY = "(?:[\\w.-]*(?:token|password|passwd|secret|authorization|cookie|api[-_ ]?key)[\\w.-]*)";

const PATTERNS: Array<[RegExp, string]> = [
  // Authorization headers / bearer tokens
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  // key=value, key: value and "key":"value" for secret-looking keys
  [new RegExp(`(["']?${SECRET_KEY}["']?\\s*[:=]\\s*)(?:"[^"]*"|'[^']*'|[^\\s,;}]+)`, "gi"), `$1${REDACTED}`],
  // Well-known token shapes
  [/\bsk-ant-[A-Za-z0-9_-]{8,}/g, REDACTED],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, REDACTED],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, REDACTED],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
  // URLs with embedded credentials
  [/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, `$1${REDACTED}@`],
  // JWTs
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED]
];

/** Removes secrets from free text before it is placed in a prompt. Defence in depth: logs are already redacted by key. */
export function redactText(text: string): string {
  let result = text;
  for (const [pattern, replacement] of PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}

/** Truncates to a character budget and says so, so the agent knows data is missing. */
export function capText(text: string, maxChars: number, what = "output"): string {
  if (text.length <= maxChars) {
    return text;
  }
  const dropped = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n…[${what} truncated: ${dropped} more characters omitted]`;
}

/** Redacts, collapses control characters and caps one value for single-line display. */
export function oneLine(text: string, maxChars: number): string {
  // eslint-disable-next-line no-control-regex
  const flat = redactText(text).replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars)}…` : flat;
}
