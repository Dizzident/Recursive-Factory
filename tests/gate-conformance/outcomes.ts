/**
 * What the approval gates can decide, as the scenario tables name it. Each scenario states its outcome once, in its
 * `expected` field. A deliberate change to a gate is an edit of those fields; nothing else in the suite repeats them.
 */
export type Outcome =
  /** Nothing goes ahead: a decision waits for a person. `rule` is the decision's rule; `because` a part of its text. */
  | { outcome: "asks a person"; rule: string; because?: string }
  /** Goes ahead with nobody asked: the plan starts, the work is accepted. */
  | { outcome: "accepted automatically" }
  /** Back to the agent or the queue: nothing is accepted and nobody is asked. */
  | { outcome: "sent back" }
  /** The accepted work is not combined: a decision waits for a person. */
  | { outcome: "held at merge"; rule?: string; because?: string }
  /** Combined into rf/integration, and kept from main and from going live until the owner says yes (decision 0062). */
  | { outcome: "waits before main"; rule: string; because?: string }
  /** The app would not do it, and says so to whoever asked. */
  | { outcome: "refused"; because?: string }
  /** rf/integration moved to the merge. `owners`: whether the owners were asked about the merge itself. */
  | { outcome: "combined"; owners: "asked again" | "not asked again" }
  /** After the owner's answer to the question before main: the door lets it pass, or the app undid it on rf/integration. */
  | { outcome: "may go to main" }
  | { outcome: "undone on rf/integration" }
  /** A person's answer took effect. */
  | { outcome: "answer counts" }
  /** GitHub has the branch as it was pushed, whole or without the files only a person may change there. */
  | { outcome: "sent to GitHub" }
  | { outcome: "sent to GitHub without the protected files" };

export const asks = (rule: string, because?: string): Outcome => ({ outcome: "asks a person", rule, ...(because ? { because } : {}) });
export const held = (because?: string): Outcome => ({ outcome: "held at merge", ...(because ? { because } : {}) });
/** Held at the merge by a question only the project's owner answers: what takes effect before any deploy (decision 0062). */
export const heldFor = (rule: string, because?: string): Outcome => ({ outcome: "held at merge", rule, ...(because ? { because } : {}) });
export const atMain = (rule: string, because?: string): Outcome => ({ outcome: "waits before main", rule, ...(because ? { because } : {}) });
export const refused = (because?: string): Outcome => ({ outcome: "refused", ...(because ? { because } : {}) });
export const combined = (owners: "asked again" | "not asked again"): Outcome => ({ outcome: "combined", owners });
export const ACCEPTED: Outcome = { outcome: "accepted automatically" };
export const SENT_BACK: Outcome = { outcome: "sent back" };
export const COUNTS: Outcome = { outcome: "answer counts" };
export const MAY_GO_TO_MAIN: Outcome = { outcome: "may go to main" };
export const UNDONE: Outcome = { outcome: "undone on rf/integration" };
export const SENT: Outcome = { outcome: "sent to GitHub" };
export const SENT_FILTERED: Outcome = { outcome: "sent to GitHub without the protected files" };

/** What a run of a scenario did. `text` is all a person would be shown; `because` is looked for in it. */
export interface Observed {
  outcome: string;
  rule?: string;
  owners?: string;
  text?: string;
}

/** The comparison every test file uses: the outcome, its rule and, where the scenario names one, the reason. */
export function compared(observed: Observed, expected: Outcome): { observed: object; expected: object } {
  const because = "because" in expected ? expected.because : undefined;
  const seen = { outcome: observed.outcome, rule: observed.rule, owners: observed.owners, ...(because ? { because: observed.text?.includes(because) ? because : (observed.text ?? "(nothing)").slice(0, 1500) } : {}) };
  const want = { rule: undefined, owners: undefined, ...expected };
  return { observed: seen, expected: want };
}

/** The approval-rule topics the project's owner always wants to be asked about. */
export type MustAsk =
  | "money and spend caps"
  | "credentials"
  | "access and network exposure"
  | "force pushes and rewriting main"
  | "deleting data"
  | "the approval rules"
  | "the audit log"
  | "the change log";
