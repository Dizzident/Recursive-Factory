/** Shared secret patterns used by the logger (lib/logging/logger.ts) and the playbook text redactor (lib/playbooks/text.ts). */
export const REDACTED = "[REDACTED]";

/** Key names whose values are always secret. */
export const SECRET_KEY_PATTERNS = [/token/i, /password/i, /passwd/i, /secret/i, /authorization/i, /cookie/i, /api[-_ ]?key/i];

export function isSecretKey(key: string): boolean {
  return SECRET_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

/** The secret words as a regex alternation. A word added with a space in it needs its own branch in lib/playbooks/text.ts. */
export const SECRET_WORDS = "token|password|passwd|secret|authorization|cookie|api[-_ ]?key";

/** Regex source matching a key name that contains a secret word (for `key=value` / `"key":"value"` pairs in free text). */
export const SECRET_KEY_SOURCE = `(?:[\\w.-]*(?:${SECRET_WORDS})[\\w.-]*)`;

/** Secret shapes that are recognisable on their own, whatever key they sit under. */
export const TOKEN_SHAPE_PATTERNS: Array<[RegExp, string]> = [
  [/\bsk-ant-[A-Za-z0-9_-]{8,}/g, REDACTED],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, REDACTED],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, REDACTED],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\bAKIA[0-9A-Z]{16}\b/g, REDACTED],
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
  // The lookbehind skips an `eyJ` when an earlier `\beyJ` stands in the same run: that one is tried first and matches
  // whenever a later one would, so a long run is scanned once.
  [/\b(?=eyJ)(?<!\beyJ[A-Za-z0-9_-]*?)eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED],
  // URLs / connection strings with embedded credentials (user:pass@ or token-only user@ for db schemes)
  // Starts at `://` and looks back for the scheme, so a long run of scheme characters is not tried at every position.
  [/(:\/\/)(?<=\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, `$1${REDACTED}@`],
  [/\b((?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?):\/\/)[^\s/@:]+@/gi, `$1${REDACTED}@`]
];

/**
 * The token shapes without their leading word boundary, for text where a token can be glued to other text (CI log
 * excerpts, lib/ci-watch/excerpts.ts). Same order as `TOKEN_SHAPE_PATTERNS`.
 *
 * The JWT entry has its own form, because the shared one minus its first `\b` is quadratic on a long run of `eyJ`. It
 * tries each run of `[A-Za-z0-9_-]` once, from its start: the lookahead checks that the second and third segments
 * follow without consuming them, then `$1` keeps what stands before the first `eyJ` of the run. Only that first `eyJ`
 * needs trying: if it has too few characters after it, so has every later one, and the other segments are the same for
 * all of them. A match ends at the end of a run, so the next search never starts inside one.
 */
export const GLUED_TOKEN_SHAPE_PATTERNS: Array<[RegExp, string]> = TOKEN_SHAPE_PATTERNS.map(([pattern, replacement]) =>
  pattern.source.includes("eyJ")
    ? [/(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8})([A-Za-z0-9_-]*?)eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, `$1${replacement}`]
    : [new RegExp(pattern.source.replace(/^\\b/, ""), pattern.flags), replacement]
);

export function redactTokenShapes(text: string): string {
  let result = text;
  for (const [pattern, replacement] of TOKEN_SHAPE_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}
