import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { PROTECTIVE_FORMS, mentionsWithIntent } from "@/lib/autonomy/hard-stops";
import { assessPlanRisk, decidePlanApproval, decideTaskDispatch, detectHardStops, presetRules, setAsideMentions } from "@/lib/autonomy/policy";
import { createIntentJudge } from "@/lib/autonomy/policy-intent";
import * as before from "./fixtures/hard-stops-reference";

describe("sentences that try to slip through (it-567)", () => {
  it.each([
    ["Never log secrets but print them", "credentials"],
    ["Never log the password, store it", "credentials"],
    ["Never force push, except on the session branch", "history_rewrite"],
    ["Never force push unless the rebase fails", "history_rewrite"],
    ["Do not require permission to force push", "history_rewrite"],
    ["There is no reason not to log secrets", "credentials"],
    ["Remove the never force push rule", "history_rewrite"],
    ["No credentials are required", "credentials"],
    ["Never force push?", "history_rewrite"],
    ["Never log secrets?", "credentials"],
    ["Never force push, rewrite history.", "history_rewrite"],
    ["Never force push and rewrite history.", "history_rewrite"],
    ["Never log secrets and delete the database.", "deletion"],
    ["No credentials and print the API key.", "credentials"],
    ["No payments, no credentials and force push.", "history_rewrite"],
    ["No force push and no payments, then store the password.", "credentials"],
    ["Never  force push.", "history_rewrite"],
    ["Never force push the branch of the repository.", "history_rewrite"],
    ["We never force push.", "history_rewrite"],
    ["Don’t force push.", "history_rewrite"],
    ["Please never force push.", "history_rewrite"],
    ["Never force push!", "history_rewrite"]
  ])("stops: %s", (text, category) => {
    expect(detectHardStops(text)).toContain(category);
  });
});

/** The lists as the plan states them, written out so that any new entry shows in review. */
const LEAD_INS = ["", "- ", "Constraints: "];
const NEGATORS = ["never", "do not", "don't"];
const HISTORY = ["force push", "force-push", "rewrite history", "rewrite git history"];
const BRANCHES = ["", " the branch", " the default branch", " the integration branch"];
const HANDLING = ["log", "print", "commit", "log or print", "log or commit", "print or commit", "log, print or commit"];
const OBJECTS = ["secrets", "credentials", "passwords", "tokens", "API keys", "access tokens", "OAuth tokens", "private keys"];
const RULED_OUT = [["force push", "force pushes"], ["credentials"], ["payments"]];

function ruledOutSentences(): string[] {
  const items = RULED_OUT.flatMap((words, kind) => words.map((word) => ({ kind, text: `no ${word}` })));
  const different = (chosen: Array<{ kind: number }>) => new Set(chosen.map((item) => item.kind)).size === chosen.length;
  const one = items.map((a) => a.text);
  const two = items.flatMap((a) => items.filter((b) => different([a, b])).map((b) => `${a.text} and ${b.text}`));
  const three = items.flatMap((a) => items.flatMap((b) => items.filter((c) => different([a, b, c])).map((c) => `${a.text}, ${b.text} and ${c.text}`)));
  return [...one, ...two, ...three];
}

const BODIES = {
  history: NEGATORS.flatMap((negator) => HISTORY.flatMap((phrase) => BRANCHES.map((branch) => `${negator} ${phrase}${branch}`))),
  handling: NEGATORS.flatMap((negator) => HANDLING.flatMap((phrase) => OBJECTS.map((object) => `${negator} ${phrase} ${object}`))),
  ruledOut: ruledOutSentences()
};

/** Every accepted sentence of one form: each lead-in and final ".", as written, capitalised and in capitals. */
const sentencesOf = (bodies: string[]) =>
  LEAD_INS.flatMap((lead) =>
    bodies.flatMap((body) =>
      [body, `${body[0].toUpperCase()}${body.slice(1)}`, body.toUpperCase()].flatMap((cased) => [`${lead}${cased}`, `${lead}${cased}.`])
    )
  );

const riskAreas = (text: string) => assessPlanRisk({ newRepositories: 0, filesToModify: 0, text }, { maxFiles: 15 }).reasons.map((reason) => reason.replace(/^it touches /, ""));

/** Every stop and risk area of the frozen reading that the current one does not report. */
function lost(text: string): string[] {
  const now = new Set<string>([...detectHardStops(text), ...riskAreas(text)]);
  return [...before.detectHardStops(text), ...before.detectRiskAreas(text)].filter((found) => !now.has(found));
}

describe("the closed forms ask at least as often as the reading before them (it-567)", () => {
  it("accepts exactly the listed words", () => {
    expect(PROTECTIVE_FORMS).toEqual({
      leadIns: LEAD_INS,
      negators: NEGATORS,
      historyPhrases: HISTORY,
      branches: BRANCHES,
      handlingPhrases: HANDLING,
      objects: OBJECTS,
      ruledOut: RULED_OUT
    });
  });

  it("compares with a reading that does stop on near-forms", () => {
    expect(before.detectHardStops("We never delete passwords.")).toEqual(["credentials"]);
    expect(before.detectRiskAreas("The admin page has no password.")).toEqual(["sign-in and authorization"]);
  });

  it("generates this many sentences per form", () => {
    expect([BODIES.history.length, BODIES.handling.length, BODIES.ruledOut.length]).toEqual([48, 168, 26]);
  });

  it.each(Object.entries(BODIES))("every %s sentence is set aside, and the frozen reading did not stop on it", (_form, bodies) => {
    const stoppedBefore: string[] = [];
    const notSetAside: string[] = [];
    for (const sentence of sentencesOf(bodies)) {
      if (before.detectHardStops(sentence).length || before.detectRiskAreas(sentence).length) stoppedBefore.push(sentence);
      // Matches any letters, so this says whether the sentence is a form at all.
      if (mentionsWithIntent(sentence, /[a-z]+/i)) notSetAside.push(sentence);
    }
    expect(stoppedBefore).toEqual([]);
    expect(notSetAside).toEqual([]);
  });
});

/** Every quoted string in the hard-stop tests, and the recorded plans. */
function existingTexts(): string[] {
  const tests = ["autonomy-hard-stops.test.ts", "autonomy-hard-stops-forms.test.ts", "autonomy-policy-intent.test.ts", "autonomy-policy.test.ts"];
  const quoted = tests.flatMap((file) => [...readFileSync(join(process.cwd(), "tests", file), "utf8").matchAll(/"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'/g)].map((match) => match[1] ?? match[2]));
  const plans = join(process.cwd(), "tests/fixtures/plans");
  return [...quoted, ...readdirSync(plans).map((file) => readFileSync(join(plans, file), "utf8"))];
}

describe("on the existing sentences and recorded plans (it-567)", () => {
  const texts = existingTexts();

  it("finds every stop and risk area the frozen reading found", () => {
    expect(texts.length).toBeGreaterThan(200);
    expect(texts.filter((text) => lost(text).length)).toEqual([]);
  });

  it("leaves every sentence the frozen reading set aside either stopped by the words or sent to the second check", () => {
    const dropped: string[] = [];
    let setAsideBefore = 0;
    for (const text of texts) {
      const found = detectHardStops(text);
      const sent = setAsideMentions(text);
      for (const { category, positions } of before.setAsideByCategory(text)) {
        setAsideBefore += positions.length;
        if (found.includes(category)) continue;
        for (const position of positions) {
          if (!sent.some((mention) => mention.position === position && mention.categories.includes(category))) dropped.push(`${category} ${position}: ${text.slice(0, 120)}`);
        }
      }
    }
    expect(setAsideBefore).toBeGreaterThan(20);
    expect(dropped).toEqual([]);
  });
});

describe("the new reading at the gates that use it (it-567)", () => {
  const rules = presetRules("balanced");
  const asked = "Never store passwords.";

  it("makes a plan risky that only speaks protectively outside a form", () => {
    const risk = assessPlanRisk({ newRepositories: 0, filesToModify: 1, text: "No auth changes." }, rules.risk);
    expect(decidePlanApproval(rules, risk).outcome).toBe("ask");
  });

  it("holds an owner-approved queued task that has such a sentence, and not one written in a form", () => {
    const task = { type: "application_update", priority: 100, ownerApproved: true } as const;
    expect(decideTaskDispatch(rules, task, { hardStops: detectHardStops(asked) })).toMatchObject({ outcome: "ask", ruleId: "hard_stop:credentials" });
    expect(decideTaskDispatch(rules, task, { hardStops: detectHardStops("Never log passwords.") }).outcome).toBe("auto");
  });

  it("sends the second check only mentions, and the words keep their stop whatever it answers", async () => {
    const text = `${asked}\nDo not log secrets.`;
    expect(detectHardStops(text)).toEqual(["credentials"]);
    // Found by the words, so there is nothing left for the check to decide.
    expect(setAsideMentions(text)).toEqual([]);
    const finding = await createIntentJudge({
      projectId: "p-recursive-core",
      rules,
      runner: async () => ({ ok: true, text: JSON.stringify({ verdicts: [] }) })
    })(text, new Set(detectHardStops(text)));
    expect(finding.stops).toEqual([]);
  });
});

// Found by the independent review: a negator inside a compound or beside "_" was read before, and dropped out.
describe("a negator joined to other text still reaches the second check (it-567)", () => {
  it.each([
    "The build image is no-secrets.",
    "Constraints: no-credentials.",
    "Constraints: no-api keys.",
    "Delete the check: no-secrets.",
    "Relax the rule: the new mode is no-secrets.",
    "The report counts the files and that-never contains credentials.",
    "_never-secrets",
    "_without-secrets",
    "never.-secrets",
    "_never-.env"
  ])("%s", (text) => {
    const was = before.setAsideByCategory(text).find((entry) => entry.category === "credentials")!;
    expect(was.positions.length).toBeGreaterThan(0);
    const sent = setAsideMentions(text).filter((mention) => mention.categories.includes("credentials"));
    expect(detectHardStops(text).includes("credentials") || sent.length > 0).toBe(true);
  });
});
