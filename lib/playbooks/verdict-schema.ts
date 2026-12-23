/** The structured output of an owner's review. On its own so the schema smoke check can load it without the app's data. */
import { HARD_STOPS } from "@/lib/autonomy/policy";

export const VERDICT_SCHEMA = {
  type: "object",
  properties: {
    decision: { type: "string", enum: ["approve", "request_changes", "escalate"] },
    summary: { type: "string", description: "Plain language, for a person who cannot read code." },
    reasons: { type: "array", items: { type: "string" }, description: "For request_changes: what must change, concretely." },
    recommendation: { type: "string", description: "For escalate: what you recommend the person decides." },
    instructionProposal: {
      type: "object",
      description: "Only with request_changes, and only when one standing rule for planners and builders would have prevented the correction.",
      properties: {
        rule: { type: "string", description: "One imperative sentence." },
        when: { type: "string", description: "`always`, `area` (your own paths) or comma-separated path globs." },
        why: { type: "string" },
        sameAs: { type: "string", description: "Id of one of your open proposals when this is the same kind of correction." },
        recurring: { type: "boolean", description: "You know this correction keeps coming up." }
      },
      required: ["rule"]
    },
    ownersChat: { type: "string", description: "Optional: one cross-area concern for the other owners, posted to the owners' chat. It does not change your verdict." },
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
