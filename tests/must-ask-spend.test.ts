/** Spending on the must-ask list: a playbook that would run more often, and the limits themselves, change only by a person's yes. */
import { beforeEach, describe, expect, it } from "vitest";

import { answerDecision } from "@/lib/autonomy/decisions";
import { proposalRaisesSpend } from "@/lib/autonomy/policy";
import { applyPolicyChange, loadPolicy } from "@/lib/autonomy/policy-store";
import { routeProposal } from "@/lib/autonomy/proposals";
import { countCronRuns } from "@/lib/cron";
import { getDb } from "@/lib/db/connection";
import { createPlaybookProposal, getPlaybook, inviteUser, listAttentionItems, listPlaybookProposals, runDataUpgrades } from "@/lib/mock-db";
import type { PlaybookTrigger } from "@/lib/types";

import { makeFactoryProject, makePlaybook } from "./playbooks-helpers";

const FACTORY = "p-recursive-factory";
const cron = (expression: string): PlaybookTrigger => ({ kind: "cron", cron: expression });
const DAILY = cron("0 6 * * *");
const MANUAL: PlaybookTrigger = { kind: "manual" };

/** [what, now, proposed]. The first three ran no more often in the one week that used to be counted (5 to 11 January 2026). */
const RAISES: Array<[string, PlaybookTrigger, PlaybookTrigger]> = [
  ["every five minutes on the first days of a month", DAILY, cron("*/5 * 1-4 * *")],
  ["every hour in the second half of a month", DAILY, cron("0 * 13-31 * *")],
  ["once a month, for one that only runs by hand", MANUAL, cron("0 0 1 * *")],
  ["every hour in one other month", cron("0 6 * 1 *"), cron("0 * * 7 *")],
  ["as often in a month, in more months", cron("0 6 * 1 *"), cron("0 6 * 1,3 *")],
  ["a leap day, for one that only runs by hand", MANUAL, cron("0 0 29 2 *")],
  ["less often in a year, but far more often in one month", DAILY, cron("0 */3 * 3 *")],
  ["a day of the month or of the week, whichever matches", cron("0 6 1 * *"), cron("0 6 1 * 1")],
  ["an expression that cannot be read", DAILY, cron("every day")],
  ["no expression at all", DAILY, { kind: "cron" }],
  ["a readable one in place of one that cannot be read", cron("@daily"), DAILY]
];
const LOWERS: Array<[string, PlaybookTrigger, PlaybookTrigger]> = [
  ["once a week instead of every day", DAILY, cron("0 6 * * 1")],
  ["once a month instead of every day", DAILY, cron("0 0 1 * *")],
  ["as often, at another time", DAILY, cron("30 2 * * *")],
  ["on some days of the month instead of all", cron("0 * * * *"), cron("0 * 13-31 * *")],
  ["only by hand", DAILY, MANUAL]
];

function propose(now: PlaybookTrigger, value: PlaybookTrigger) {
  const playbook = makePlaybook({ projectId: FACTORY, trigger: now });
  const { proposal } = createPlaybookProposal({ playbookId: playbook.id, sourceRunId: "r", change: { field: "schedule", value }, rationale: "why", grade: { impact: 5, evidence: 5, risk: 1, effort: 1, priority: 95 }, description: "d", proposedChange: "c" })!;
  return { playbookId: playbook.id, proposal };
}

beforeEach(() => {
  makeFactoryProject();
  // The upgrade to 33 makes the operator a member of the factory's own project.
  getDb().prepare("DELETE FROM records WHERE type = 'user' AND id = 'u-operator'").run();
  getDb().prepare("UPDATE metadata SET value = '32' WHERE key = 'data_schema_version'").run();
  runDataUpgrades();
});

describe("a schedule that runs more often raises spending", () => {
  const current = (trigger: PlaybookTrigger) => ({ budgetMaxUsd: 1, maxTurns: 10, timeoutMinutes: 10, trigger });
  it.each(RAISES)("%s", (_name, now, next) => {
    expect(proposalRaisesSpend({ field: "schedule", value: next }, current(now))).toBe(true);
  });
  it.each(LOWERS)("not %s", (_name, now, next) => {
    expect(proposalRaisesSpend({ field: "schedule", value: next }, current(now))).toBe(false);
  });
  it("counts every day of 28 years, whatever the fields", () => {
    expect(countCronRuns("0 0 * * *")).toEqual({ total: 28 * 365 + 7, busiestMonth: 31 });
    expect(countCronRuns("*/5 * 1-4 * *")).toEqual({ total: 28 * 12 * 4 * 288, busiestMonth: 4 * 288 });
    expect(countCronRuns("0 0 29 2 *").total).toBe(7);
  });
});

/** Schedules a playbook can hold; the unreadable ones are refused when they are saved. */
const STORED = RAISES.filter(([, now, next]) => [now, next].every((trigger) => trigger.kind === "manual" || /^[\d*/, -]+$/.test(trigger.cron ?? "")));

describe("both ways a schedule change is applied", () => {
  it.each(STORED)("neither the app nor the operator applies: %s", async (_name, now, next) => {
    applyPolicyChange(FACTORY, { preset: "autonomous", overrides: {} }, "u-admin");
    const { playbookId, proposal } = propose(now, next);
    expect(routeProposal(proposal)).toBe("asked");
    const [item] = listAttentionItems({ status: "open" }).filter((entry) => entry.decision?.action.type === "apply_proposal");
    expect(await answerDecision({ itemId: item.id, user: { id: "u-operator" }, optionId: "approve" })).toEqual({ ok: false, error: "forbidden" });
    expect(getPlaybook(playbookId)!.trigger).toEqual(now);
    expect(listPlaybookProposals({ projectId: FACTORY, status: "pending" })).toHaveLength(1);
    expect(await answerDecision({ itemId: item.id, user: { id: "u-admin" }, optionId: "approve" })).toMatchObject({ ok: true });
    expect(getPlaybook(playbookId)!.trigger).toEqual(next);
  });

  it("the app applies one that runs less often, without asking", () => {
    applyPolicyChange(FACTORY, { preset: "autonomous", overrides: {} }, "u-admin");
    const { playbookId, proposal } = propose(DAILY, cron("0 0 1 * *"));
    expect(routeProposal(proposal)).toBe("applied");
    expect(getPlaybook(playbookId)!.trigger).toEqual(cron("0 0 1 * *"));
  });

  it("the operator may apply one that runs less often", async () => {
    applyPolicyChange(FACTORY, { preset: "guided", overrides: {} }, "u-admin");
    const { playbookId, proposal } = propose(DAILY, cron("0 0 1 * *"));
    expect(routeProposal(proposal)).toBe("asked");
    const [item] = listAttentionItems({ status: "open" }).filter((entry) => entry.decision?.action.type === "apply_proposal");
    expect(await answerDecision({ itemId: item.id, user: { id: "u-operator" }, optionId: "approve" })).toMatchObject({ ok: true });
    expect(getPlaybook(playbookId)!.trigger).toEqual(cron("0 0 1 * *"));
  });
});

describe("the spending limits", () => {
  const raise = { preset: "balanced" as const, overrides: { spend: { dailyUsd: 5000 } } };
  it.each(["u-operator", "autopilot", "nobody"])("are not changed for %s", (actor) => {
    const before = loadPolicy(FACTORY).rules;
    expect(() => applyPolicyChange(FACTORY, raise, actor)).toThrow("Only a person can change the spending limits");
    expect(loadPolicy(FACTORY).rules).toEqual(before);
  });
  it("are changed for a person", () => {
    const { id } = inviteUser("owner@t.invalid", "admin");
    applyPolicyChange(FACTORY, raise, id);
    expect(loadPolicy(FACTORY).rules.spend.dailyUsd).toBe(5000);
  });
});
