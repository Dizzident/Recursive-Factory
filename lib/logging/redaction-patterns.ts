/** Shared secret patterns used by the logger (lib/logging/logger.ts) and the playbook text redactor (lib/playbooks/text.ts). */
export const REDACTED = "[REDACTED]";

/** Key names whose values are always secret. */
export const SECRET_KEY_PATTERNS = [/token/i, /password/i, /passwd/i, /secret/i, /authorization/i, /cookie/i, /api[-_ ]?key/i];

export function isSecretKey(key: string): boolean {
  return SECRET_KEY_PATTERNS.some((pattern) => pattern.test(key));
}

/** Regex source matching a key name that contains a secret word (for `key=value` / `"key":"value"` pairs in free text). */
export const SECRET_KEY_SOURCE = "(?:[\\w.-]*(?:token|password|passwd|secret|authorization|cookie|api[-_ ]?key)[\\w.-]*)";

/** Secret shapes that are recognisable on their own, whatever key they sit under. */
export const TOKEN_SHAPE_PATTERNS: Array<[RegExp, string]> = [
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

export function redactTokenShapes(text: string): string {
  let result = text;
  for (const [pattern, replacement] of TOKEN_SHAPE_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}
