import { GATE_LABELS, HARD_STOPS } from "@/lib/autonomy/policy";
import type { GateId, HardStopCategory } from "@/lib/autonomy/policy";
import { MUST_ASK_ITEMS } from "@/lib/must-ask/items";
import type { MustAskItem } from "@/lib/must-ask/items";
import type { AccountKind, ActorKind, AutopilotAuditEntry, DecisionRecord } from "@/lib/types";

/** Shown in the list of accounts. */
export const ACCOUNT_KIND_LABELS: Record<AccountKind, string> = {
  person: "Person",
  operator: "Operator (an AI acting for the owner)",
  delegate: "Assistant (an AI in the app)"
};

const DECIDED: Record<ActorKind, string> = {
  person: "A person decided",
  operator: "The operator decided",
  delegate: "The app's assistant decided",
  app: "The app decided",
  unknown: "An unknown account decided"
};

const WHO: Record<Exclude<ActorKind, "app">, string> = {
  person: "a person",
  operator: "the operator, an AI acting for the owner",
  delegate: "the app's assistant, an AI",
  unknown: "not an account of this app"
};

/** Heading of an answered question. An entry from before the kind was recorded names nobody. */
export function decidedLabel(kind: ActorKind | undefined): string {
  return kind ? DECIDED[kind] : "Decided";
}

/** Who made an audit entry: the account's name and what kind of account it is. `names` maps account ids to names. */
export function describeActor(entry: Pick<AutopilotAuditEntry, "actor" | "actorKind">, names: ReadonlyMap<string, string>): string {
  if (entry.actor === "autopilot") {
    return "Autopilot";
  }
  const kind = entry.actorKind;
  return `${names.get(entry.actor) ?? entry.actor} (${kind === undefined ? "recorded before the app tracked whether a person or the operator acted" : kind === "app" ? "the app" : WHO[kind]})`;
}

/** One sentence on who answered a question, for example "The operator approved this plan." `did` starts with a verb. */
export function answeredSentence(answer: Pick<NonNullable<DecisionRecord["answer"]>, "answeredByKind"> | undefined, did: string): string {
  const kind = answer?.answeredByKind;
  if (!kind) {
    return `Someone ${did} (answered before the app recorded who answers).`;
  }
  return `${DECIDED[kind].replace(/ decided$/, "")} ${did}.`;
}

/** Plain-language name of the policy rule that required a person, for the decision panel and the audit list. */
export function describeRule(ruleId: string): string {
  if (ruleId.startsWith("hard_stop:")) {
    const category = ruleId.slice("hard_stop:".length) as HardStopCategory;
    return `Always needs a person: ${HARD_STOPS[category]?.toLowerCase() ?? category}`;
  }
  if (ruleId.startsWith("must_ask:")) {
    return `You decide this yourself: ${MUST_ASK_ITEMS[ruleId.slice("must_ask:".length) as MustAskItem] ?? "your must-ask list"}`;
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
  if (ruleId === "owners_settled_rule") {
    return "The owners settled a change to an approval rule";
  }
  if (ruleId === "carried_acceptance") {
    return "Your earlier acceptance was carried forward";
  }
  if (ruleId === "give_way") {
    return "A plan that has not started is holding back more urgent work";
  }
  return GATE_LABELS[ruleId as GateId] ?? ruleId.replace(/_/g, " ");
}
