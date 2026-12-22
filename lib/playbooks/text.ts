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
