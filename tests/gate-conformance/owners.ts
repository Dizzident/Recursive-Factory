/** The scripted owners: the only Claude calls a scenario makes. */
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { ownerVerdicts } from "../workflows-helpers";
import type { Verdict } from "../workflows-helpers";

export type StopFinding = "mentions_only" | "tightens" | "acts";

/** What one owner answers. A list is one answer per review, the last one repeated. `fails`: its run gives no verdict. */
export type Answer = "approves" | "objects" | "escalates" | "fails" | Record<string, unknown>;

export interface Owners {
  architect?: Answer | Answer[];
  security?: Answer | Answer[];
  ux?: Answer | Answer[];
  quality?: Answer | Answer[];
  /** The advice owners give before a plan is written; "fails" when they cannot be asked. */
  consult?: "answers" | "fails";
}

/** Every owner that was not named in a scenario approves. */
export const EVERYONE_APPROVES: Owners = {};

/** An approval with a finding on each hard stop the word check named. */
export const approvesFinding = (stops: Partial<Record<string, StopFinding>>): Record<string, unknown> => ({
  decision: "approve",
  summary: "Fine.",
  hardStops: Object.entries(stops).map(([category, finding]) => ({ category, finding, reason: "Read in the plan." }))
});

/** An approval with a verdict on whether each security document is weakened. */
export const approvesJudging = (files: Record<string, "weakens" | "does_not_weaken" | "cannot_judge">): Record<string, unknown> => ({
  decision: "approve",
  summary: "Fine.",
  weakeningVerdicts: Object.entries(files).map(([file, verdict]) => ({ file, verdict, reason: "Read every line." }))
});

const SPOKEN = {
  approves: { decision: "approve", summary: "Fine." },
  // `findings` is what the Quality Manager's requests are read from, `reasons` everybody else's.
  objects: { decision: "request_changes", summary: "Not yet.", reasons: ["Add the missing check."], findings: [{ file: "lib/a.ts", line: 1, input: "none", problem: "No check.", fix: "Add it." }] },
  escalates: { decision: "escalate", summary: "A person should look at this.", recommendation: "Look." }
} as const;

export interface FakeOwners {
  oneShot: (input: ClaudeOneShotInput) => ReturnType<ReturnType<typeof ownerVerdicts>>;
  /** The reviews asked for, not the consults. */
  reviews: ClaudeOneShotInput[];
}

/** `during` runs while an owner's review is under way. */
export function fakeOwners(owners: Owners = EVERYONE_APPROVES, during?: () => void): FakeOwners {
  const reviews: ClaudeOneShotInput[] = [];
  const speak = (said: Answer | Answer[] = "approves") => {
    const left = Array.isArray(said) ? [...said] : [said];
    return () => (left.length > 1 ? left.shift()! : left[0]);
  };
  const next = { architect: speak(owners.architect), security: speak(owners.security), ux: speak(owners.ux), quality: speak(owners.quality) };
  const oneShot = async (input: ClaudeOneShotInput) => {
    const properties = (input.jsonSchema?.properties ?? {}) as Record<string, unknown>;
    if ("answer" in properties) {
      return owners.consult === "fails"
        ? { ok: false as const, code: "claude_error" as const, reason: "down" }
        : { ok: true as const, text: JSON.stringify({ answer: "Follow the documents.", sources: [], confidence: "high" }), costUsd: 0 };
    }
    during?.();
    const verdict = (who: keyof typeof next) => () => {
      const answer = next[who]();
      failed = answer === "fails";
      const said = (typeof answer === "string" ? SPOKEN[answer as keyof typeof SPOKEN] : answer) as Record<string, unknown>;
      // Security compares the diff with the loosenings the session named (decision 0060) and, unless a scenario says
      // otherwise, finds none that it did not name.
      return (who === "security" && typeof said === "object" && !("unnamedLoosenings" in said) ? { ...said, unnamedLoosenings: [] } : said) as unknown as Verdict;
    };
    let failed = false;
    const answered = await ownerVerdicts({ architect: verdict("architect"), security: verdict("security"), ux: verdict("ux"), quality: verdict("quality") }, reviews)(input);
    return failed ? { ok: false as const, code: "claude_error" as const, reason: "down" } : answered;
  };
  return { oneShot, reviews };
}
