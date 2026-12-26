import { describe, expect, it } from "vitest";

import { redactMeta } from "@/lib/logging/logger";
import { redactText } from "@/lib/playbooks/text";
import { BENIGN_CASES, SECRET_CASES } from "./fixtures/redaction-corpus";

describe("redactText corpus", () => {
  for (const testCase of SECRET_CASES) {
    it(`hides secrets: ${testCase.name}`, () => {
      const out = redactText(testCase.input);
      for (const secret of testCase.mustNotContain) {
        expect(out).not.toContain(secret);
      }
      expect(out).toContain("[REDACTED]");
      expect(redactText(out)).toBe(out);
    });
  }

  for (const testCase of BENIGN_CASES) {
    it(`keeps harmless text: ${testCase.name}`, () => {
      expect(redactText(testCase.input)).toBe(testCase.input);
    });
  }

  it.each([
    ["Authorization: Bearer abc.def.ghi password: hunter2 mail", "Authorization: [REDACTED] mail"],
    ["Authorization: Bearer abc.def.ghi password: hunter2hunter2 mail", "Authorization: [REDACTED] mail"],
    ["Authorization: password: hunter2 mail", "Authorization: [REDACTED] mail"],
    ["Authorization: token: hunter2 mail", "Authorization: [REDACTED] mail"],
    ["Basic password: hunter2 mail", "Basic [REDACTED] mail"],
    ["token: password: hunter2 mail", "token: [REDACTED] mail"],
    ["token: password='hunter2 two' mail", "token: [REDACTED] mail"],
    ['{"token": {"secret": "hunter2 two"}}', '{"token": [REDACTED]}}'],
    ["password: mypassword:hunter2 mail", "password: [REDACTED] mail"],
    ["Authorization: Custom hunter2token== mail", "Authorization: [REDACTED] mail"]
  ])("hides the value where a key follows another one: %s", (input, expected) => {
    expect(redactText(input)).toBe(expected);
    expect(redactText(expected)).toBe(expected);
  });

  it.each([
    ["Authorization: Bearer abc rejected yesterday", "Authorization: [REDACTED]"],
    ["Authorization: Bearer abc rejected yesterday by the server", "Authorization: [REDACTED] by the server"],
    ["Authorization: Bearer abc rejected password: hunter2 mail", "Authorization: [REDACTED] mail"],
    // The next header keeps its own value with it: "ab" is not left standing.
    ["Authorization: Bearer abc rejected Authorization: Bearer ab", "Authorization: [REDACTED]"],
    ["password:'long value'is", "password:[REDACTED]"]
  ])("changes nothing when it reads its own result: %s", (input, expected) => {
    expect(redactText(input)).toBe(expected);
    expect(redactText(expected)).toBe(expected);
  });

  it("reads a long run of words after a header, and of keys after one, in bounded time", () => {
    const started = performance.now();
    const words = redactText(`Authorization: Bearer abc ${"yesterday ".repeat(100_000)}`);
    expect(redactText(words)).toBe(words);
    redactText(`Authorization: Bearer ${"password: a ".repeat(50_000)}`);
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  it("leaves none of several secrets in one line, in whatever order they stand", () => {
    const parts: Array<[string, string]> = [
      [`token=ghp_${"a1B2c3D4e5".repeat(4)}`, "a1B2c3D4e5"],
      ["Authorization: Bearer abc.def.ghi", "abc.def.ghi"],
      ["password: hunter2hunter2", "hunter2"],
      ["api key: Zq9xLm2", "Zq9xLm2"],
      ["ops@corp.example", "ops@corp"],
      [`sk-ant-api03-${"x".repeat(40)}`, "xxxx"],
      ["Bearer Kd8PwKd8Pw", "Kd8Pw"],
      ["secret:", "\0"]
    ];
    const orders = (left: typeof parts): Array<typeof parts> => (left.length < 2 ? [left] : left.flatMap((one, at) => orders(left.filter((_, index) => index !== at)).map((rest) => [one, ...rest])));
    const left = new Set<string>();
    for (const order of orders(parts)) {
      const out = redactText(`I found ${order.map(([text]) => text).join(" ")} there.`);
      for (const [text, secret] of parts) if (out.includes(secret)) left.add(`${text} in ${out}`);
    }
    expect([...left].slice(0, 5)).toEqual([]);
  });

  it("keeps surrounding text of a private key block", () => {
    const out = redactText(SECRET_CASES.find((c) => c.name === "private key block")!.input);
    expect(out).toContain("before");
    expect(out).toContain("after");
  });
});

describe("git remotes in redacted text", () => {
  const remotes = [
    "git@github.com:org/repo.git",
    "git@github.com:org/repo",
    "git@gitlab.example.co.uk:group/sub/repo.git",
    "ssh://git@github.com/org/repo.git",
    "ssh://git@github.com:2222/org/repo.git",
    "fatal: could not push to 'git@github.com:org/repo.git' (rejected)",
    'error: failed to push some refs to "ssh://git@github.com/org/repo.git"',
    "origin\tgit@github.com:org/repo.git (push)",
    "remote.origin.url=git@github.com:org/repo.git",
    "(git@github.com:org/repo.git) [git@github.com:org/repo.git] <git@github.com:org/repo.git>",
    "git@github.com:org/repo.git\ngit@github.com:org/other.git",
    "url = git@github.com:org/.github",
    "pushurl=git@github.com:org/repo.git",
    '{"url":"git@github.com:org/repo.git"}',
    "git@github.com:org/repo.git: Permission denied. Retry git@github.com:org/repo.git."
  ];

  for (const input of remotes) {
    it(`keeps: ${JSON.stringify(input)}`, () => {
      expect(redactText(input)).toBe(input);
    });
  }

  // [input, what must not survive]
  const stillRedacted: Array<[string, string]> = [
    ["jane@host.com", "jane@host.com"],
    ["jane@host.com:org/repo.git", "jane@host.com"],
    ["git@host.com", "git@host.com"],
    ["git@host.com: Permission denied (publickey)", "git@host.com"],
    ["mail git@host.com today", "git@host.com"],
    ["git@host.com:repo.git", "git@host.com"],
    ["git@host.com:org/", "git@host.com"],
    ["git@host.com:/srv/repo", "git@host.com"],
    ["git@host.com : org/repo", "git@host.com"],
    ["git@host.com/org/repo", "git@host.com"],
    ["git@host.com-x:org/repo", "git@host.com"],
    ["a.git@host.com:org/repo", "git@host.com"],
    ["x-git@host.com:org/repo", "git@host.com"],
    ["x+git@host.com:org/repo", "git@host.com"],
    ["égit@host.com:org/repo", "git@host.com"],
    ["Git@host.com:org/repo", "Git@host.com"],
    ["digit@host.com:org/repo", "digit@host.com"],
    ["git.jane@host.com:org/repo", "git.jane@host.com"],
    ["git:hunter2secret@host.com:org/repo", "hunter2secret@host.com"],
    ["user:git@host.com:org/repo", "git@host.com"],
    ["mailto:git@host.com:org/repo", "git@host.com"],
    ["https://git@host.com/org/repo", "git@host.com"],
    ["ssh://git@host.com", "git@host.com"],
    ["ssh://git@host.com/repo.git", "git@host.com"],
    ["ssh://git@host.com:org/repo", "git@host.com"],
    ["ssh://jane@host.com/org/repo", "jane@host.com"],
    ["ssh://jane:hunter2secret@host.com/org/repo", "hunter2secret"],
    ["ssh://git:hunter2secret@host.com/org/repo", "hunter2secret"],
    ["https://abcdef0123456789abcdef@host.com/org/repo", "abcdef0123456789abcdef"],
    ["https://ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/org/repo", "ghp_abc"],
    ["https://user:hunter2secret@github.com/org/repo.git", "hunter2secret"],
    ["password=git@host.com:org/repo", "git@host.com"],
    ['password: "git@host.com:org/repo"', "git@host.com"],
    ["token = git@host.com:org/repo", "git@host.com"],
    ['{"secret":"git@host.com:org/repo"}', "git@host.com"],
    ["Authorization: git@host.com:org/repo", "git@host.com"],
    ["git@github.com:org/repo.git rejected, ask jane@host.com", "jane@host.com"],
    ["git@github.com:org/repo.git/jane@host.com", "jane@host.com"],
    ["git@github.com:org/repo.git token=hunter2secret", "hunter2secret"],
    ["git@github.com:org/repo.git password: hunter2secret", "hunter2secret"],
    ["git@github.com:org/repo.git ghp_abcdefghijklmnopqrstuvwxyz0123456789", "ghp_abc"],
    ["git@github.com:org/ghp_abcdefghijklmnopqrstuvwxyz0123456789", "ghp_abc"],
    ["git@github.com:org/repo?access_token=hunter2secret", "hunter2secret"],
    ["git@github.com:org/repo.git Authorization: Bearer abcdefgh12345678", "abcdefgh12345678"]
  ];

  // Found by an independent review: a local part that only ends in `git`, paths that are not repositories, look-alikes.
  stillRedacted.push(
    ["o'git@corp.com:team/x", "git@corp.com"],
    ["jane=git@corp.com:team/x", "git@corp.com"],
    ["jane{git@corp.com:team/x", "git@corp.com"],
    ["jane`git@corp.com:team/x", "git@corp.com"],
    ["jane.'git@corp.com:team/x", "git@corp.com"],
    ["jane={git@corp.com:team/x", "git@corp.com"],
    ["git@corp.com:587/smtp", "git@corp.com"],
    ["git@corp.com:./.", "git@corp.com"],
    ["git@corp.com:--/-", "git@corp.com"],
    ["git@corp.com:a/b@other.com", "git@corp.com"],
    ["ssh://git@corp.com/a/b@other.com", "git@corp.com"],
    ["xssh://git@corp.com/a/b", "git@corp.com"],
    ["git+ssh://git@corp.com/a/b", "git@corp.com"]
  );

  for (const [input, secret] of stillRedacted) {
    it(`still redacts: ${JSON.stringify(input)}`, () => {
      const out = redactText(input);
      expect(out).not.toContain(secret);
      expect(out).toContain("[REDACTED]");
      expect(redactText(out)).toBe(out);
    });
  }
});

describe("logger and redactText agree", () => {
  const keyNamed = SECRET_CASES.filter((c) => /^(token|password|secret|authorization|cookie|api_key|apikey)=/.test(c.name));

  it("both hide values under secret key names", () => {
    for (const key of ["token", "password", "secret", "authorization", "cookie", "api_key", "apiKey", "API-KEY"]) {
      const logged = JSON.stringify(redactMeta({ [key]: "Zq9xLm2Kd8Pw" }));
      const text = redactText(`${key}=Zq9xLm2Kd8Pw`);
      expect(logged).not.toContain("Zq9xLm2Kd8Pw");
      expect(text).not.toContain("Zq9xLm2Kd8Pw");
    }
    expect(keyNamed.length).toBeGreaterThan(0);
  });

  it("both hide token-shaped values under harmless keys", () => {
    const shapes = SECRET_CASES.filter((c) => /github|anthropic|aws|jwt|private key|url|postgres|mysql|mongodb|redis/.test(c.name));
    for (const testCase of shapes) {
      const logged = JSON.stringify(redactMeta({ note: testCase.input }));
      for (const secret of testCase.mustNotContain) {
        expect(logged, testCase.name).not.toContain(secret);
      }
    }
  });

  it("logger leaves benign values alone", () => {
    for (const testCase of BENIGN_CASES) {
      expect(redactMeta({ note: testCase.input })).toEqual({ note: testCase.input });
    }
  });
});

describe("a secret written as a ternary", () => {
  // Built at run time so no secret-shaped literal sits in the repository.
  const VALUE = ["hunter", "2value"].join("");

  it.each([
    `const v = prod ? "password" : "${VALUE}";`,
    `const v = prod ? "api key" : "${VALUE}";`,
    `const v = prod ? 'token' : '${VALUE}';`,
    `const v = prod\n  ? "client_secret"\n  : "${VALUE}";`,
    `headers = debug ? "authorization" : "Bearer ${VALUE}"`,
    `what? "password": "${VALUE}"`
  ])("stays redacted: %s", (line) => {
    expect(redactText(line)).not.toContain(VALUE);
  });
});
