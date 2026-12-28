import { describe, expect, it } from "vitest";

import { GLUED_TOKEN_SHAPE_PATTERNS, redactTokenShapes, TOKEN_SHAPE_PATTERNS } from "@/lib/logging/redaction-patterns";
import { redactText } from "@/lib/playbooks/text";
import { BENIGN_CASES, SECRET_CASES } from "./fixtures/redaction-corpus";
import { referenceGluedJwtPattern, referenceRedactText, referenceRedactTokenShapes, referenceTokenShapePatterns } from "./fixtures/redaction-reference";

const MB = 1024 * 1024;
// The speed limit is 5 seconds per input, generous on purpose so a loaded machine does not fail it. It is not a 1 second
// guarantee. Before it-716, 1 MB of letters took 900 s.
const LIMIT_MS = 5_000;

const fill = (unit: string, length: number) => unit.repeat(Math.ceil(length / unit.length)).slice(0, length);

describe("redaction time on long input", () => {
  const inputs: Array<[string, string]> = [
    ["letters", fill("a", MB)],
    ["digits", fill("1", MB)],
    ["base64", fill("QWxhZGRpbjpvcGVuIHNlc2FtZQ+/", MB)],
    ["hex", fill("deadbeef0123", MB)],
    ["dotted", fill("a.", MB)],
    ["repeated -eyJ", fill("-eyJ", MB)],
    ["repeated token", fill("token", MB)],
    ["keys in a row", fill("token=", MB)],
    ["keys in a row with spaces", fill("password: ", MB)],
    ["authorization, then keys in a row", `Authorization: Bearer ${fill("password: ", MB)}`],
    ["brackets after a key", `token: ${fill("[", MB)}`],
    ["spaced api key", fill("api key", MB)],
    ["authorization then whitespace", `authorization:${fill(" ", MB)}`],
    ["authorization, quote, whitespace", `authorization: "${fill(" ", MB)}`],
    ["many @", fill("@", MB)],
    ["many a@", fill("a@", MB)],
    ["long dotted domain", `x@${fill("a.", MB)}`],
    ["long hyphenated domain", `x@${fill("a-", MB)}`],
    ["many ://", fill("a://", MB)]
  ];

  for (const [name, input] of inputs) {
    it(`redactText and redactTokenShapes stay fast: ${name}`, () => {
      const started = performance.now();
      redactText(input);
      redactTokenShapes(input);
      expect(performance.now() - started).toBeLessThan(LIMIT_MS);
    });
  }
});

/**
 * [name, secret text, what it must become]. Every case is placed inside long unbroken text; the expected strings are
 * written out, so these do not depend on the reference copy.
 */
const PLANTED: Array<[string, string, string]> = [
  ["key=value", "password=hunter2secret", "password=[REDACTED]"],
  ["quoted key", '{"api_key":"Zq9xLm2Kd8Pw"}', '{"api_key":[REDACTED]}'],
  ["spaced api key", "api key: Zq9xLm2Kd8Pw", "api key: [REDACTED]"],
  ["authorization header", "Authorization: Bearer abcdefgh12345678;", "Authorization: [REDACTED];"],
  ["authorization with space inside quotes", 'authorization: "  Zq9xLm2Kd8Pw";', "authorization: [REDACTED];"],
  ["bare bearer", "Bearer abcdefgh12345678", "Bearer [REDACTED]"],
  ["JWT", "eyJabcdefgh.ijklmnop12.qrstuvwx34", "[REDACTED]"],
  ["GitHub token", `ghp_${"a1".repeat(18)}`, "[REDACTED]"],
  ["URL credentials", "https://user:hunter2secret@host.example/x", "https://[REDACTED]@host.example/x"],
  ["database URL", "postgres://Zq9xLm2Kd8Pw@db/x", "postgres://[REDACTED]@db/x"],
  ["email", "jane.doe@corp.example", "[REDACTED]"],
  ["git remote (kept)", "git@github.com:org/repo.git", "git@github.com:org/repo.git"],
  ["ssh remote (kept)", "ssh://git@github.com/org/repo.git", "ssh://git@github.com/org/repo.git"]
];

const MINIFIED = "!function(e,t){var n=e.a||{};return n.b=t,n}(window,function(){return[1,2].map(x=>x*2)});";

describe("secrets inside long unbroken text", () => {
  // The space keeps the filler out of the planted text; the filler itself has none.
  const filler = fill("Zm9vYmFy", 20_000);
  const straddle = (secret: string) => fill("Zm9vYmFy", 100_000 - Math.ceil(secret.length / 2) - 1);

  for (const [name, secret, expected] of PLANTED) {
    it(`handles ${name} at the start, the end, across the 100k mark and next to minified code`, () => {
      expect(redactText(`${secret} ${filler}`)).toBe(`${expected} ${filler}`);
      expect(redactText(`${filler} ${secret}`)).toBe(`${filler} ${expected}`);
      const before = straddle(secret);
      expect(before.length + 1).toBeLessThan(100_000);
      expect(before.length + 1 + secret.length).toBeGreaterThan(100_000);
      expect(redactText(`${before} ${secret} ${filler}`)).toBe(`${before} ${expected} ${filler}`);
      const code = MINIFIED.repeat(200);
      expect(redactText(`${code} ${secret} ${code}`)).toBe(`${code} ${expected} ${code}`);
    });
  }

  // Glued straight onto a run, with nothing between.
  const run = fill("a", 100_000);
  const dashed = fill("-eyJ", 100_000);
  const glued: Array<[string, string, string]> = [
    ["a secret key at the end of a run", `${run}password=hunter2secret`, `${run}password=[REDACTED]`],
    ["a secret word in the middle of a run", `${run}token${run}=hunter2secret`, `${run}token${run}=[REDACTED]`],
    ["a quoted key before a run", `"token${run}":"hunter2secret"`, `"token${run}":[REDACTED]`],
    ["a long value", `password=${run}`, "password=[REDACTED]"],
    ["an email whose local part is the run", `${run}jane@corp.example`, "[REDACTED]"],
    ["an email with a run of dots before it", `${fill("a.", 100_000)}jane@corp.example`, "[REDACTED]"],
    ["an email right after an email", `a@b.com+c@d.com ${run}`, `[REDACTED][REDACTED] ${run}`],
    ["a URL whose scheme is the run", `${run}://user:hunter2secret@host`, `${run}://[REDACTED]@host`],
    ["a URL after digits and dots", `1.+-https://user:hunter2secret@host`, "1.+-https://[REDACTED]@host"],
    ["a JWT after many eyJ starts", `x${dashed}abcdefgh.ijklmnop12.qrstuvwx34`, "x-[REDACTED]"],
    ["a JWT after a run and a hyphen", `${run}-eyJabcdefgh.ijklmnop12.qrstuvwx34`, `${run}-[REDACTED]`],
    ["a JWT whose first segment is the run", `eyJ${run}.ijklmnop12.qrstuvwx34`, "[REDACTED]"],
    ["authorization after long whitespace", `authorization:${fill(" ", 100_000)}Zq9xLm2Kd8Pw`, `authorization:${fill(" ", 100_000)}[REDACTED]`]
  ];

  for (const [name, input, expected] of glued) {
    it(`redacts ${name}`, () => {
      expect(redactText(input)).toBe(expected);
    });
  }
});

/** A small seeded generator (mulberry32), so a failure can be repeated. */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const COMMON = ["a", "Z", "1", "_", "-", ".", " ", "  ", "\n", "\t", "\u00a0", "é", '"', "'", "`", ":", "=", "/", "@", ",", ";", "}", "{", "(", "[", "<", "+", "%", "?", "abcdefgh"];

const POOLS: Record<string, string[]> = {
  keys: ["token", "password", "passwd", "secret", "authorization", "cookie", "api", "key", "api key", "api_key", "apikey", "api-", " key", "API KEY", "Token", ":", "=", '"', "'", " "],
  authorization: ["authorization", "Authorization", "Bearer", "Basic", "Token", ":", "=", '"', "'", " ", "   ", "abc", "abcdefgh12345678"],
  jwt: ["eyJ", "-eyJ", "eyJabcdefgh", "eyJabcdefgh.", "abcdefgh", "abcdefgh.", "abcdefgh.abcdefgh", "abcd", ".", ".", "-", "_", " "],
  urls: ["https", "postgres", "redis", "mongodb+srv", "a", "1", "+", ".", "-", "://", "://", ":", "@", "/", "user", "host", " "],
  email: ["a", "b.com", "@", "@", ".", "-", "+", "%", "_", "co", "x", " ", "é", ".io", "1"],
  remotes: ["git", "git@", "ssh://", "url=", "host.com", ":", "/", "org", "repo", ".git", "22", " ", '"', "(", "@", "o'", "="],
  shapes: ["sk-", "sk-ant-", "ghp_", "github_pat_", "xoxb-", "AKIA", "ABCDEFGHIJKLMNOP", "0123456789abcdefghij", "-----BEGIN ", "-----END ", "RSA ", "PRIVATE KEY-----", "-", " "]
};

function sample(random: () => number, pool: string[]): string {
  const length = 1 + Math.floor(random() * 16);
  let out = "";
  for (let i = 0; i < length; i++) {
    const from = random() < 0.75 ? pool : COMMON;
    out += from[Math.floor(random() * from.length)];
  }
  return out;
}

describe("redaction matches the rules as they were before it-716", () => {
  const corpus = [...SECRET_CASES.map((c) => c.input), ...BENIGN_CASES.map((c) => c.input), ...PLANTED.map(([, secret]) => secret)];

  it("gives identical output on the corpus, joined in every pair", () => {
    for (const first of corpus) {
      for (const second of corpus) {
        for (const input of [first, `${first}${second}`, `${first} ${second}`]) {
          expect(redactText(input), JSON.stringify(input)).toBe(referenceRedactText(input));
          expect(redactTokenShapes(input), JSON.stringify(input)).toBe(referenceRedactTokenShapes(input));
        }
      }
    }
  });

  for (const [index, [name, pool]] of Object.entries(POOLS).entries()) {
    it(`gives identical output on generated text: ${name}`, () => {
      const random = seeded(716 + index);
      const different: string[] = [];
      let redacted = 0;
      for (let i = 0; i < 40_000; i++) {
        const input = sample(random, pool);
        const expected = referenceRedactText(input);
        if (expected !== input) redacted++;
        if (redactText(input) !== expected || redactTokenShapes(input) !== referenceRedactTokenShapes(input)) different.push(input);
      }
      expect(different.slice(0, 10)).toEqual([]);
      // The sample would prove little if hardly any of it held something to redact.
      expect(redacted).toBeGreaterThan(200);
    });
  }
});

// lib/ci-watch/excerpts.ts runs these, to catch a token glued to other text.
describe("token shapes without their leading word boundary", () => {
  const apply = (patterns: Array<[RegExp, string]>) => (text: string) => patterns.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), text);
  const unbounded = (patterns: Array<[RegExp, string]>): Array<[RegExp, string]> =>
    patterns.map(([pattern, replacement]) => [new RegExp(pattern.source.replace(/^\\b/, ""), pattern.flags), replacement]);
  const now = apply(GLUED_TOKEN_SHAPE_PATTERNS);
  const before = apply(unbounded(referenceTokenShapePatterns));

  it("redact a glued JWT and URL credentials", () => {
    expect(now("xeyJabcdefgh.ijklmnop12.qrstuvwx34")).toBe("x[REDACTED]");
    expect(now("xeyJ-eyJabcdefgh.ijklmnop12.qrstuvwx34")).toBe("x[REDACTED]");
    expect(now("9https://user:hunter2secret@host")).toBe(before("9https://user:hunter2secret@host"));
  });

  it("give identical output on generated text", () => {
    const random = seeded(1716);
    const pool = [...POOLS.jwt, ...POOLS.jwt, "x", "xeyJ", "eyJ", ...POOLS.urls, ...POOLS.shapes];
    const different: string[] = [];
    let redacted = 0;
    for (let i = 0; i < 100_000; i++) {
      const input = sample(random, i % 2 ? pool : [...POOLS.jwt, "x", "xeyJ"]);
      const expected = before(input);
      if (expected !== input) redacted++;
      if (now(input) !== expected) different.push(input);
    }
    expect(different.slice(0, 10)).toEqual([]);
    expect(redacted).toBeGreaterThan(200);
  });
});

const isJwtPattern = ([pattern]: [RegExp, string]) => pattern.source.includes("eyJ");

// it-724 gave the glued JWT rule a linear form. The oracle is the rule as it ran just before (commit 07fa5b8).
describe("the glued JWT rule matches the one before it-724", () => {
  const apply = (patterns: Array<[RegExp, string]>) => (text: string) => patterns.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), text);
  const jwtNow = apply(GLUED_TOKEN_SHAPE_PATTERNS.filter(isJwtPattern));
  const jwtBefore = apply([referenceGluedJwtPattern]);
  const chainNow = apply(GLUED_TOKEN_SHAPE_PATTERNS);
  const chainBefore = apply(TOKEN_SHAPE_PATTERNS.map((entry) =>
    isJwtPattern(entry) ? referenceGluedJwtPattern : [new RegExp(entry[0].source.replace(/^\\b/, ""), entry[0].flags), entry[1]]
  ));

  it("has one JWT entry, in the same place as the shared one", () => {
    expect(GLUED_TOKEN_SHAPE_PATTERNS.map(isJwtPattern)).toEqual(TOKEN_SHAPE_PATTERNS.map(isJwtPattern));
    expect(GLUED_TOKEN_SHAPE_PATTERNS.filter(isJwtPattern)).toHaveLength(1);
  });

  const A = "abcdefgh";
  const JWT = `eyJ${A}.${A}.${A}`;
  const starts = "eyJ".repeat(50);
  const cases: Array<[string, string, string]> = [
    ["a JWT alone", JWT, "[REDACTED]"],
    ["a JWT glued to other text", `key_x${JWT}`, "key_x[REDACTED]"],
    ["a JWT after a word boundary", `got %3D.${JWT}`, "got %3D.[REDACTED]"],
    ["a JWT after a hyphen", `x-${JWT}`, "x-[REDACTED]"],
    ["a JWT after a long run of eyJ", `x${starts}${A}.${A}.${A}`, "x[REDACTED]"],
    ["a long run as the first segment", `eyJ${"a".repeat(5_000)}.${A}.${A}`, "[REDACTED]"],
    ["two JWTs back to back", `${JWT}${JWT}`, `[REDACTED].${A}.${A}`],
    ["two JWTs with a dot between", `${JWT}.${JWT}`, "[REDACTED].[REDACTED]"],
    ["a JWT in the segment after a run without eyJ", `abc.${JWT}`, "abc.[REDACTED]"],
    ["a JWT starting in the second segment of a failed one", `eyJ.${JWT}`, "eyJ.[REDACTED]"],
    ["seven characters after the first eyJ", `eyJabcdefg.${A}.${A}`, `eyJabcdefg.${A}.${A}`],
    ["too few characters after a later eyJ only", `eyJ${A}eyJab.${A}.${A}`, "[REDACTED]"],
    ["a short second segment", `eyJ${A}.abcdefg.${A}`, `eyJ${A}.abcdefg.${A}`],
    ["a short third segment", `eyJ${A}.${A}.abcdefg`, `eyJ${A}.${A}.abcdefg`],
    ["only two segments", `eyJ${A}.${A}`, `eyJ${A}.${A}`]
  ];

  for (const [name, input, expected] of cases) {
    it(`handles ${name}`, () => {
      expect(jwtBefore(input)).toBe(expected);
      expect(jwtNow(input)).toBe(expected);
    });
  }

  const SEGMENTS = ["abcdefg", "abcdefgh", "abcdefghi"];
  const pools: Record<string, string[]> = {
    starts: ["eyJ", "eyJ", "xeyJ", "-eyJ", "_eyJ", "x", "-", ".", ".", ...SEGMENTS],
    segments: ["eyJ", ".", ".", ".", ...SEGMENTS, ...SEGMENTS],
    separators: ["eyJ", "eyJabcdefgh.", "abcdefgh.", ...SEGMENTS, ".", " ", "%", "=", "/", "é", "\n"],
    partial: ["e", "y", "J", "ey", "yJ", "eyj", "eyJ", "EYJ", ".", ".", "abcde", "abc", "_", "-", "eyJabcdefgh.abcdefgh.", "abcdefgh.abcdefgh"],
    shapes: ["eyJ", "eyJ", "eyJabcdefgh.", "eyJabcdefgh.abcdefgh.", "abcdefgh.abcdefgh", ".", "abcdefgh", ...POOLS.shapes, ...POOLS.urls]
  };

  for (const [index, [name, pool]] of Object.entries(pools).entries()) {
    it(`gives identical output on generated text: ${name}`, () => {
      const random = seeded(724 + index);
      const different: string[] = [];
      let redacted = 0;
      for (let i = 0; i < 100_000; i++) {
        const input = sample(random, pool) + sample(random, pool);
        const expected = jwtBefore(input);
        if (expected !== input) redacted++;
        if (jwtNow(input) !== expected || chainNow(input) !== chainBefore(input)) different.push(input);
      }
      expect(different.slice(0, 10)).toEqual([]);
      expect(redacted).toBeGreaterThan(1_000);
    }, 120_000);
  }
});

describe("time of the glued token shapes on long input", () => {
  const glued = (text: string) => GLUED_TOKEN_SHAPE_PATTERNS.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), text);
  const inputs: Array<[string, string]> = [
    ["repeated eyJ", fill("eyJ", MB)],
    ["repeated eyJ after x", `x${fill("eyJ", MB)}`],
    ["repeated -eyJ", fill("-eyJ", MB)],
    ["many eyJ. segments", fill("eyJ.", MB)],
    ["long eyJ segments", fill("eyJabcdefgh.", MB)],
    ["eyJ run then a short second segment", `${fill("eyJ", MB)}.abcdefg.abcdefgh`],
    ["eyJ run then a short third segment", `${fill("eyJ", MB)}.abcdefgh.abcdefg`],
    ["dots", fill(".", MB)],
    ["repeated sk-", fill("sk-", MB)],
    ["repeated ghp_", fill("ghp_", MB)],
    ["repeated postgres://", fill("postgres://", MB)],
    ["repeated -----BEGIN ", fill("-----BEGIN ", MB)]
  ];

  for (const [name, input] of inputs) {
    it(`stays fast: ${name}`, () => {
      const started = performance.now();
      glued(input);
      expect(performance.now() - started).toBeLessThan(LIMIT_MS);
    });
  }
});
