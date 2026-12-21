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
