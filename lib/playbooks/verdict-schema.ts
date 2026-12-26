/** The structured output of an owner's review. On its own so the schema smoke check can load it without the app's data. */
import { HARD_STOPS } from "@/lib/autonomy/policy";

/** The longest reason a proposed rule may keep (lib/playbooks/instruction-proposals.ts). Not a `maxLength`: a long one must not void a verdict. */
export const MAX_WHY_CHARS = 140;

export const VERDICT_SCHEMA = {
  type: "object",
  properties: {
    decision: { type: "string", enum: ["approve", "request_changes", "escalate"] },
    summary: { type: "string", description: "Plain language, for a person who cannot read code." },
    reasons: { type: "array", items: { type: "string" }, description: "For request_changes: what must change, concretely." },
    recommendation: { type: "string", description: "For escalate: what you recommend the person decides." },
    question: {
      type: "object",
      description: "With `escalate`: what your question is. Without it, or when you are not sure, only a person can answer. With `approve` or `request_changes`: only when the change or plan makes something weaker or is about a hard stop.",
      properties: {
        kind: { type: "string", enum: ["ordinary", "for_a_person"], description: "`ordinary`: a choice the app's operator, an AI, may settle when every other owner approves. `for_a_person`: anything else." },
        loosenings: {
          type: "array",
          description: "Every check, limit, permission or protection this change makes weaker, small ones included. Empty when there is none.",
          items: {
            type: "object",
            properties: {
              what: { type: "string" },
              harmless: { type: "boolean", description: "Nothing can be exploited through it." },
              reason: { type: "string", description: "Why it is harmless, or what could happen." }
            },
            required: ["what", "harmless", "reason"]
          }
        },
        hardStops: { type: "array", description: "Every one of these the change or your question is about. Empty when there is none.", items: { type: "string", enum: Object.keys(HARD_STOPS) } }
      },
      required: ["kind", "loosenings", "hardStops"]
    },
    instructionProposal: {
      type: "object",
      description: "Only with request_changes, and only when one standing rule for planners and builders would have prevented the correction.",
      properties: {
        rule: { type: "string", description: "One imperative sentence." },
        when: { type: "string", description: "`always`, `area` (your own paths) or comma-separated path globs." },
        why: { type: "string", description: `Why the rule exists: one complete sentence of at most ${MAX_WHY_CHARS} characters.` },
        sameAs: { type: "string", description: "Id of one of your open proposals when this is the same kind of correction." },
        recurring: { type: "boolean", description: "You know this correction keeps coming up." }
      },
      required: ["rule"]
    },
    ownersChat: { type: "string", description: "Optional: one cross-area concern for the other owners, posted to the owners' chat. It does not change your verdict." },
    weakeningVerdicts: {
      type: "array",
      description: "Security reviews of changes to security documents: one entry per file the material lists, saying whether the change to it weakens a security rule or control.",
      items: {
        type: "object",
        properties: {
          file: { type: "string", description: "The file's path as listed." },
          verdict: { type: "string", enum: ["weakens", "does_not_weaken", "cannot_judge"] },
          reason: { type: "string", description: "Why, quoting the lines." },
          changeLog: { type: "string", enum: ["none_or_not_built", "accepted", "new_loosening", "cannot_tell"], description: "Only for the security change log or the declared loosenings, when the material asks: what its lines that say weaken or loosen, or the named loosenings, are." },
          acceptedDecision: { type: "string", description: "With `accepted`: the id of the listed decision that accepted the loosening." },
          exploit: { type: "string", enum: ["exploitable", "not_exploitable", "cannot_tell"], description: "With `weakens`, or a change-log `new_loosening`: whether anyone could use the loosening to do harm." },
          exploitReason: { type: "string", description: "With `not_exploitable`: why, in your own words, naming what is loosened." }
        },
        required: ["file", "verdict", "reason"]
      }
    },
    unnamedLoosenings: {
      type: "array",
      description: "Security, when the material asks: every loosening the diff makes that neither the plan nor the final report names; an empty list when there is none.",
      items: {
        type: "object",
        properties: {
          what: { type: "string", description: "The loosening and where it is, quoting the lines." },
          exploitable: { type: "string", enum: ["yes", "no", "unsure"], description: "Whether someone could use it to do harm." }
        },
        required: ["what", "exploitable"]
      }
    },
    sinceAcceptance: {
      type: "object",
      description: "Only when the material says a person accepted an earlier commit: whether what changed since adds a weakening.",
      properties: {
        verdict: { type: "string", enum: ["no_new_weakening", "new_weakening", "cannot_judge"] },
        reason: { type: "string" }
      },
      required: ["verdict", "reason"]
    },
    placeVerdicts: {
      type: "array",
      description: "Only when the material lists places that decide when a person is asked: one entry per listed place, judged from the code before and after.",
      items: {
        type: "object",
        properties: {
          place: { type: "string", description: "The place exactly as listed." },
          verdict: { type: "string", enum: ["stricter", "changes_no_decision", "other"] },
          reason: { type: "string", description: "Why, quoting the code before and after." }
        },
        required: ["place", "verdict", "reason"]
      }
    },
    hardStops: {
      type: "array",
      description: "Plan reviews only: one entry per hard stop the question lists, with your finding.",
      items: {
        type: "object",
        properties: {
          category: { type: "string", enum: Object.keys(HARD_STOPS) },
          finding: { type: "string", enum: ["mentions_only", "tightens", "acts"] },
          reason: { type: "string", description: "Why, quoting the plan's words." }
        },
        required: ["category", "finding", "reason"]
      }
    }
  },
  required: ["decision", "summary"]
};

/**
 * The Quality Manager's review: like the verdict above, but what must change is a list of findings that each cite their
 * evidence, and it gives no finding on a hard stop (it never reviews plans and never clears a stop).
 */
export const QUALITY_VERDICT_SCHEMA = {
  type: "object",
  properties: {
    decision: VERDICT_SCHEMA.properties.decision,
    summary: VERDICT_SCHEMA.properties.summary,
    findings: {
      type: "array",
      description: "For request_changes: what must change. A finding without a file, line, input, problem and fix is thrown away.",
      items: {
        type: "object",
        properties: {
          file: { type: "string", description: "Repository-relative path." },
          line: { type: "integer", minimum: 1 },
          input: { type: "string", description: "The input, state or condition that shows the problem." },
          problem: { type: "string", description: "What goes wrong." },
          fix: { type: "string", description: "What must change." }
        },
        required: ["file", "line", "input", "problem", "fix"]
      }
    },
    recommendation: VERDICT_SCHEMA.properties.recommendation,
    question: VERDICT_SCHEMA.properties.question,
    instructionProposal: VERDICT_SCHEMA.properties.instructionProposal,
    placeVerdicts: VERDICT_SCHEMA.properties.placeVerdicts,
    ownersChat: VERDICT_SCHEMA.properties.ownersChat
  },
  required: ["decision", "summary"]
};
