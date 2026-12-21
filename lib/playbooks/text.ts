import { REDACTED, SECRET_KEY_SOURCE, TOKEN_SHAPE_PATTERNS } from "@/lib/logging/redaction-patterns";

const PATTERNS: Array<[RegExp, string]> = [
  // Private key blocks first so nothing inside them is half-matched
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
  // Authorization headers: "Authorization: Bearer x" as a whole, then bare Bearer/Basic tokens
  [/\b(authorization["']?\s*[:=]\s*["']?)(?:Bearer|Basic|Token)?\s*[^\s"',;}]+(?:\s+[A-Za-z0-9._~+/=-]{8,})?/gi, `$1${REDACTED}`],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`],
  // key=value, key: value and "key":"value" for secret-looking keys
  [new RegExp(`(["']?${SECRET_KEY_SOURCE}["']?\\s*[:=]\\s*)(?:"[^"]*"|'[^']*'|[^\\s,;}]+)`, "gi"), `$1${REDACTED}`],
  // Email addresses
  [/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g, REDACTED]
];

/** Removes secrets from free text before it is placed in a prompt. Defence in depth: logs are already redacted by key. */
export function redactText(text: string): string {
  let result = text;
  for (const [pattern, replacement] of [...TOKEN_SHAPE_PATTERNS, ...PATTERNS]) {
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
