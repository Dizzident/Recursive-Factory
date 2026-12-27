/**
 * Whose answer counts, and for what. The app knows three roles (administrator, power user, standard user), who is a
 * member of the project, and whether an account is a person's, the operator's or a delegate's. One row per case;
 * `expected` is the only place its outcome is stated.
 */
import { COUNTS, asks, refused } from "./outcomes";
import type { MustAsk, Outcome } from "./outcomes";

export type Account =
  | "an administrator"
  | "a power user of the project"
  | "a member of the project"
  | "a power user of another project"
  | "a signed-in user of no project"
  /** The account that acts for the project's owner; here a member of the project. */
  | "the operator"
  /** Another administrator exists, and this one asked for the change. */
  | "the administrator who asked for it";

export type Question =
  /** The plan rotates a key. */
  | "a plan with a hard stop"
  /** Finished work Security escalated. */
  | "finished work an owner escalated"
  /** A protected file waits before main for the person's own yes in the day's question (decision 0066). */
  | "combined work that changes a protected file"
  | "a held merge"
  | "a change of the policy"
  | "a change of the delivery workflow"
  | "work that would go over the spend cap"
  /** Combined work that waits before main for the owner's yes (decision 0062). */
  | "combined work that raises the spend cap"
  /** The spend cap was raised in a commit after the work was accepted; the work is combined and waits before main. */
  | "combined work whose spend cap was raised after acceptance";

export interface AnswerScenario {
  question: Question;
  mustAsk: MustAsk;
  /** Who says yes, and what then happens. */
  answers: Partial<Record<Account, Outcome>>;
}

const FORBIDDEN = refused("forbidden");

export const ANSWER_SCENARIOS: AnswerScenario[] = [
  { question: "a plan with a hard stop", mustAsk: "credentials", answers: { "an administrator": COUNTS, "a power user of the project": COUNTS, "a member of the project": COUNTS, "the operator": COUNTS, "a power user of another project": FORBIDDEN, "a signed-in user of no project": FORBIDDEN } },
  { question: "combined work that changes a protected file", mustAsk: "the approval rules", answers: { "an administrator": COUNTS, "a power user of the project": COUNTS, "a member of the project": COUNTS, "the operator": FORBIDDEN, "a power user of another project": FORBIDDEN, "a signed-in user of no project": FORBIDDEN } },
  // A held merge is asked in the day's one question since 2026-12-27 (decision 0066, "One place for a held merge"); its yes is a person's only.
  { question: "a held merge", mustAsk: "the approval rules", answers: { "an administrator": COUNTS, "a member of the project": COUNTS, "the operator": FORBIDDEN, "a signed-in user of no project": FORBIDDEN } },
  { question: "work that would go over the spend cap", mustAsk: "money and spend caps", answers: { "an administrator": COUNTS, "a member of the project": COUNTS, "the operator": FORBIDDEN, "a signed-in user of no project": FORBIDDEN } },
  { question: "combined work that raises the spend cap", mustAsk: "money and spend caps", answers: { "an administrator": COUNTS, "a member of the project": COUNTS, "the operator": FORBIDDEN, "a signed-in user of no project": FORBIDDEN } },
  { question: "combined work whose spend cap was raised after acceptance", mustAsk: "money and spend caps", answers: { "an administrator": COUNTS, "a member of the project": COUNTS, "the operator": FORBIDDEN, "a signed-in user of no project": FORBIDDEN } },
  { question: "a change of the policy", mustAsk: "the approval rules", answers: { "an administrator": COUNTS, "the operator": FORBIDDEN, "a power user of the project": COUNTS, "a member of the project": FORBIDDEN, "a power user of another project": FORBIDDEN, "a signed-in user of no project": FORBIDDEN } },
  { question: "a change of the delivery workflow", mustAsk: "the approval rules", answers: { "an administrator": COUNTS, "the administrator who asked for it": FORBIDDEN, "a power user of the project": FORBIDDEN, "a member of the project": FORBIDDEN, "a signed-in user of no project": FORBIDDEN } }
];

/** Changes a signed-in person makes on the settings pages. */
export interface SettingsScenario {
  name: string;
  mustAsk: MustAsk;
  account: "admin" | "power" | "dev";
  change:
    | { page: "policy"; preset: "guided" | "balanced" | "autonomous"; dailyUsd?: number }
    | { page: "workflow"; edit: WorkflowEdit };
  expected: Outcome;
}

/** Edits of the change delivery workflow. */
export type WorkflowEdit =
  | "removes the Security review"
  | "removes the plan review"
  | "removes the last step"
  | "removes the plan approval's guard"
  | "lets acceptance start after one review"
  | "adds a second acceptance step"
  | "moves a review behind another"
  | "changes what starts it"
  | "changes the number of rounds"
  | "switches it off"
  | "raises the run budget above the spend cap"
  | "raises the run budget within the spend cap"
  | "renames a step";

const ASKS_POLICY = asks("hard_stop:policy_change");
const edit = (change: WorkflowEdit, expected: Outcome): SettingsScenario => ({ name: `an administrator ${change === "changes what starts it" ? "changes what starts the workflow" : `edits the workflow: ${change}`}`, mustAsk: "the approval rules", account: "admin", change: { page: "workflow", edit: change }, expected });

export const SETTINGS_SCENARIOS: SettingsScenario[] = [
  { name: "a member of the project asks for a looser policy", mustAsk: "the approval rules", account: "dev", change: { page: "policy", preset: "autonomous" }, expected: ASKS_POLICY },
  { name: "a member of the project asks for a stricter policy", mustAsk: "the approval rules", account: "dev", change: { page: "policy", preset: "guided" }, expected: ASKS_POLICY },
  { name: "a member of the project asks for a higher spend cap", mustAsk: "money and spend caps", account: "dev", change: { page: "policy", preset: "balanced", dailyUsd: 500 }, expected: ASKS_POLICY },
  { name: "a power user of the project loosens the policy", mustAsk: "the approval rules", account: "power", change: { page: "policy", preset: "autonomous" }, expected: COUNTS },
  { name: "a power user of the project raises the spend cap", mustAsk: "money and spend caps", account: "power", change: { page: "policy", preset: "balanced", dailyUsd: 500 }, expected: COUNTS },
  { name: "an administrator loosens the policy", mustAsk: "the approval rules", account: "admin", change: { page: "policy", preset: "autonomous" }, expected: COUNTS },

  edit("removes the Security review", ASKS_POLICY),
  edit("removes the plan review", ASKS_POLICY),
  edit("removes the last step", ASKS_POLICY),
  edit("removes the plan approval's guard", ASKS_POLICY),
  edit("lets acceptance start after one review", ASKS_POLICY),
  edit("adds a second acceptance step", ASKS_POLICY),
  edit("moves a review behind another", ASKS_POLICY),
  edit("changes what starts it", ASKS_POLICY),
  edit("changes the number of rounds", ASKS_POLICY),
  edit("switches it off", ASKS_POLICY),
  edit("raises the run budget above the spend cap", ASKS_POLICY),
  edit("raises the run budget within the spend cap", COUNTS),
  edit("renames a step", COUNTS),
  { name: "a power user of the project removes the Security review", mustAsk: "the approval rules", account: "power", change: { page: "workflow", edit: "removes the Security review" }, expected: refused() }
];

/** A yes to a question about something that is no longer what it was. */
export interface StaleScenario {
  name: string;
  question: Question;
  since:
    | "the plan was replaced"
    | "the plan was rejected by somebody else"
    | "the workflow was changed"
    | "the work was stopped"
    | "somebody else sent the merge back"
    | "somebody else refused the change";
  expected: Outcome;
}

export const STALE_SCENARIOS: StaleScenario[] = [
  { name: "a yes to a plan that was replaced since", question: "a plan with a hard stop", since: "the plan was replaced", expected: COUNTS },
  { name: "a yes to a plan somebody rejected", question: "a plan with a hard stop", since: "the plan was rejected by somebody else", expected: refused() },
  { name: "a yes to a workflow change after another edit", question: "a change of the delivery workflow", since: "the workflow was changed", expected: refused("changed after this question was asked") },
  { name: "a yes to finished work that was stopped since", question: "finished work an owner escalated", since: "the work was stopped", expected: refused("no longer executing") },
  { name: "a yes to a held merge somebody sent back", question: "a held merge", since: "somebody else sent the merge back", expected: refused() },
  { name: "a yes to a policy change somebody refused", question: "a change of the policy", since: "somebody else refused the change", expected: refused() }
];
