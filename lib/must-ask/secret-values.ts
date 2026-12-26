/**
 * Finds values that are secrets, not names of secrets: the shapes of real keys with a random part, and the app's own
 * secrets as they are. Only a digest of a value leaves this file.
 */
import { createHash } from "node:crypto";

import { worked } from "./source";

export interface SecretValue {
  kind: string;
  digest: string;
}

/** The first group is the part that is random in a real one; `least`: how long that part is at the least in a real one. */
const SHAPES: Array<{ kind: string; pattern: RegExp; least?: number }> = [
  { kind: "GitHub token", pattern: /gh[pousr]_([A-Za-z0-9]{36,255})/g },
  { kind: "GitHub token", pattern: /github_pat_([A-Za-z0-9_]{60,255})/g },
  { kind: "Claude key", pattern: /sk-ant-[a-z]{1,20}\d{0,4}-([A-Za-z0-9_-]{60,})/g },
  { kind: "service key", pattern: /\bsk-(?!ant-)(?:proj-|live-|svcacct-)?([A-Za-z0-9_-]{32,})/g },
  { kind: "service key", pattern: /\b(?:sk|rk)_live_([A-Za-z0-9]{20,})/g },
  { kind: "Slack token", pattern: /xox[abeprs]-([A-Za-z0-9-]{24,})/g },
  { kind: "Amazon key", pattern: /\b(?:AKIA|ASIA)([0-9A-Z]{16})\b/g },
  { kind: "Google key", pattern: /\bAIza([A-Za-z0-9_-]{35})\b/g },
  { kind: "npm token", pattern: /\bnpm_([A-Za-z0-9]{36})\b/g },
  // The smallest real one, an Ed25519 key, has 64 characters; the first 14 of a common one are the same in every key. An
  // encrypted key of the older form has two header lines before its random part, in their own exact shape, so that the
  // random part cannot hide on a line that only starts like one; written in strings, as the rest of a key may be.
  { kind: "private key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:(?:\s|\\n|\\r|["'+,])*(?:Proc-Type:[ \t]*4,ENCRYPTED|DEK-Info:[ \t]*[A-Z0-9-]{3,40},[0-9A-Fa-f]{8,64}))*((?:\s|\\n|\\r|["'+,]|[A-Za-z0-9/=])+)/g, least: 40 },
  // A random part put on a line that starts like a header, such as `DEK-Info: …`.
  { kind: "private key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:\s|\\n|\\r|["'+,])*[A-Za-z]{1,15}-[A-Za-z]{1,15}:[ \t]*((?:\s|\\n|\\r|["'+,]|[A-Za-z0-9/=])+)/g, least: 40 },
  { kind: "sign-in token", pattern: /\beyJ[A-Za-z0-9_-]{16,2000}\.[A-Za-z0-9_-]{16,4000}\.([A-Za-z0-9_-]{40,1000})/g },
  { kind: "password in an address", pattern: /[a-z][a-z0-9+.-]{1,20}:\/\/[^\s/@:"'`]{1,80}:([^\s/@"'`$<{]{12,200})@/gi }
];

/** `SOMETHING_SECRET = "…"`: a name of a secret with a long random value. */
const LONG_VALUE = /[A-Za-z0-9+/_-]{24,}={0,2}/g;
/** What stands before the value; only so much of it is looked at. */
const NAMED = /(?:secret|password|passwd|api_?key|private_?key|encryption_?key|access_?token|auth_?token)\w{0,40}["']?\s{0,20}[:=]\s{0,20}["']?$/i;

function namedValues(text: string): string[] {
  return [...text.matchAll(LONG_VALUE)].filter((match) => NAMED.test(text.slice(Math.max(0, match.index - 120), match.index))).map(([value]) => value);
}

const id = (value: string) => createHash("sha256").update(`must-ask:${value}`).digest("hex").slice(0, 16);

/** The text without what joins a key over lines or strings. */
const randomPart = (text: string) => text.replace(/\\[nr]|[\s"'+,]/g, "");

/** Up to this length a word that says a value is made up makes it one. */
const MADE_UP_WORDS_UP_TO = 120;

/** Whether a text looks drawn at random: many different characters, no runs like `aaaa` or `abcd`, no words that say it is made up. */
export function looksRandom(text: string): boolean {
  const value = randomPart(text);
  if (value.length < 12) return false;
  // In a long random text such a word turns up by chance (about one RSA key in a hundred holds "test" in some case), and
  // a long made-up value does not pass the rest anyway.
  if (value.length < MADE_UP_WORDS_UP_TO && /example|dummy|fake|sample|placeholder|not[-_]?a?[-_]?real|redacted|xxxx|0{6}|secret|token|passw(?:or|0r)d|test/i.test(value)) return false;
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  const entropy = [...counts.values()].reduce((sum, count) => sum - (count / value.length) * Math.log2(count / value.length), 0);
  let steps = 0;
  for (let at = 1; at < value.length; at += 1) if (Math.abs(value.charCodeAt(at) - value.charCodeAt(at - 1)) <= 1) steps += 1;
  const kinds = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((kind) => kind.test(value)).length;
  // A key written in 0-9 and a-f has only 16 characters to choose from.
  const most = /^[0-9a-f]+$/i.test(value) ? 3 : 3.6;
  return kinds >= 2 && steps / value.length < 0.35 && entropy >= Math.min(most, Math.log2(value.length) * 0.75);
}

/** `named`: also a long random value next to the name of a secret; test data is full of those. */
export function secretsIn(text: string, own: readonly string[] = [], options: { named?: boolean } = {}): SecretValue[] {
  // The pattern of a sign-in token looks at some thousand characters from each place one could start.
  worked(text.length * 2 + (text.split("eyJ").length - 1) * 500);
  const found = new Map<string, string>();
  for (const { kind, pattern, least = 0 } of SHAPES) {
    for (const match of text.matchAll(pattern)) if (randomPart(match[1]).length >= least && looksRandom(match[1])) found.set(id(match[0].replace(/\s/g, "")), kind);
  }
  for (const value of options.named === false ? [] : namedValues(text)) if (/[0-9]/.test(value) && /[a-z]/i.test(value) && !/^[a-z]+(?:[A-Z][a-z]+)+\d?$/.test(value) && looksRandom(value)) found.set(id(value), "password or key");
  for (const value of own) if (value.length >= 8 && text.includes(value)) found.set(id(value), "secret of this app");
  return [...found].map(([digest, kind]) => ({ kind, digest }));
}
