import { GATE_LABELS, HARD_STOPS } from "@/lib/autonomy/policy";
import type { GateId, HardStopCategory } from "@/lib/autonomy/policy";

/** Plain-language name of the policy rule that required a person, for the decision panel and the audit list. */
export function describeRule(ruleId: string): string {
  if (ruleId.startsWith("hard_stop:")) {
    const category = ruleId.slice("hard_stop:".length) as HardStopCategory;
    return `Always needs a person: ${HARD_STOPS[category]?.toLowerCase() ?? category}`;
  }
  if (ruleId === "agent_question") {
    return "The agent asked a question";
  }
  if (ruleId === "tool_permission") {
    return "A conversation is waiting for a tool permission";
  }
  if (ruleId === "owner_cleared_stop") {
    return "The owners cleared a safety stop on a plan";
  }
  if (ruleId === "owner_cleared_weakening") {
    return "Security cleared a weakening flag";
  }
  if (ruleId === "carried_acceptance") {
    return "Your earlier acceptance was carried forward";
  }
  if (ruleId === "give_way") {
    return "A plan that has not started is holding back more urgent work";
  }
  return GATE_LABELS[ruleId as GateId] ?? ruleId.replace(/_/g, " ");
}
