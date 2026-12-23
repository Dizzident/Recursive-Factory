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
