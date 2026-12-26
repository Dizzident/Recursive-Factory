/**
 * Finds values that are secrets, not names of secrets: the shapes of real keys with a random part, and the app's own
 * secrets as they are. Only a digest of a value leaves this file.
 */
import { createHash } from "node:crypto";

export interface SecretValue {
  kind: string;
  digest: string;
}

/** The first group is the part that is random in a real one. */
const SHAPES: Array<{ kind: string; pattern: RegExp }> = [
  { kind: "GitHub token", pattern: /gh[pousr]_([A-Za-z0-9]{36,255})/g },
  { kind: "GitHub token", pattern: /github_pat_([A-Za-z0-9_]{60,255})/g },
  { kind: "Claude key", pattern: /sk-ant-[a-z]+\d*-([A-Za-z0-9_-]{60,})/g },
  { kind: "service key", pattern: /\bsk-(?!ant-)(?:proj-|live-|svcacct-)?([A-Za-z0-9_-]{32,})/g },
  { kind: "service key", pattern: /\b(?:sk|rk)_live_([A-Za-z0-9]{20,})/g },
  { kind: "Slack token", pattern: /xox[abeprs]-([A-Za-z0-9-]{24,})/g },
  { kind: "Amazon key", pattern: /\b(?:AKIA|ASIA)([0-9A-Z]{16})\b/g },
  { kind: "Google key", pattern: /\bAIza([A-Za-z0-9_-]{35})\b/g },
  { kind: "npm token", pattern: /\bnpm_([A-Za-z0-9]{36})\b/g },
  { kind: "private key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----((?:\s|\\n|\\r|["'+,]|[A-Za-z0-9/=])+)/g },
  { kind: "sign-in token", pattern: /\beyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.([A-Za-z0-9_-]{40,})/g },
  { kind: "password in an address", pattern: /[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/@:"'`]{1,80}:([^\s/@"'`$<{]{12,200})@/gi }
];

/** `SOMETHING_SECRET = "…"`: a name of a secret with a long random value. */
const NAMED = /\b\w*(?:secret|password|passwd|api_?key|private_?key|encryption_?key|access_?token|auth_?token)\w*["']?\s*[:=]\s*["']?([A-Za-z0-9+/_-]{24,}={0,2})/gi;

const id = (value: string) => createHash("sha256").update(`must-ask:${value}`).digest("hex").slice(0, 16);

/** Whether a text looks drawn at random: many different characters, no runs like `aaaa` or `abcd`, no words that say it is made up. */
export function looksRandom(text: string): boolean {
  const value = text.replace(/\\[nr]|[\s"'+,]/g, "");
  if (value.length < 12 || /example|dummy|fake|sample|placeholder|not[-_]?a?[-_]?real|redacted|xxxx|0{6}|secret|token|passw(?:or|0r)d|test/i.test(value)) return false;
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  const entropy = [...counts.values()].reduce((sum, count) => sum - (count / value.length) * Math.log2(count / value.length), 0);
  let steps = 0;
  for (let at = 1; at < value.length; at += 1) if (Math.abs(value.charCodeAt(at) - value.charCodeAt(at - 1)) <= 1) steps += 1;
  const kinds = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((kind) => kind.test(value)).length;
  return kinds >= 2 && steps / value.length < 0.3 && entropy >= Math.min(3.6, Math.log2(value.length) * 0.75);
}

/** `named`: also a long random value next to the name of a secret; test data is full of those. */
export function secretsIn(text: string, own: readonly string[] = [], options: { named?: boolean } = {}): SecretValue[] {
  const found = new Map<string, string>();
  for (const { kind, pattern } of SHAPES) {
    for (const match of text.matchAll(pattern)) if (looksRandom(match[1])) found.set(id(match[0].replace(/\s/g, "")), kind);
  }
  for (const [, value] of options.named === false ? [] : text.matchAll(NAMED)) if (/[0-9]/.test(value) && /[a-z]/i.test(value) && !/^[a-z]+(?:[A-Z][a-z]+)+\d?$/.test(value) && looksRandom(value)) found.set(id(value), "password or key");
  for (const value of own) if (value.length >= 8 && text.includes(value)) found.set(id(value), "secret of this app");
  return [...found].map(([digest, kind]) => ({ kind, digest }));
}
