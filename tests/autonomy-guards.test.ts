import { describe, expect, it } from "vitest";

import { answerDecision } from "@/lib/autonomy/decisions";
import { checkEscalation, checkSpend, clearFailures, estimateSessionCostUsd, failureCount, projectSpend, recordFailure } from "@/lib/autonomy/guards";
import { presetRules } from "@/lib/autonomy/policy";
import { routePendingProposals, routeProposal } from "@/lib/autonomy/proposals";
import { createPlaybookProposal, getPlaybook, getPlaybookProposal, getImprovementTask, listAttentionItems, listAutopilotAudit, recordClaudeUsage, getCurrentPlaybookVersionNumber } from "@/lib/mock-db";
import { PROJECT, setPolicy } from "./autonomy-helpers";
import { makePlaybook } from "./playbooks-helpers";
import type { PlaybookChange } from "@/lib/types";

describe("spend guard", () => {
  const rules = presetRules("balanced");

  it("sums today's and this month's Claude cost for the project only", () => {
    recordClaudeUsage({ projectId: PROJECT, source: "session", costUsd: 3 });
    recordClaudeUsage({ projectId: PROJECT, source: "playbook", costUsd: 2 });
    recordClaudeUsage({ projectId: "p-security-audit", source: "session", costUsd: 50 });
    const spent = projectSpend(PROJECT, new Date(Date.now() + 60_000));
    expect(spent.todayUsd).toBeCloseTo(5);
    expect(spent.monthUsd).toBeCloseTo(5);
    expect(projectSpend(PROJECT, new Date("2027-02-01T00:00:00Z"))).toEqual({ todayUsd: 0, monthUsd: 0 });
  });

  it("asks when an action would push spend over a limit and allows it otherwise", () => {
    recordClaudeUsage({ projectId: PROJECT, source: "session", costUsd: 19 });
    const over = checkSpend(rules, PROJECT, 2, new Date(Date.now() + 1000));
    expect(over).toMatchObject({ outcome: "ask", ruleId: "spend" });
    expect(checkSpend(rules, PROJECT, 0.5, new Date(Date.now() + 1000)).outcome).toBe("auto");
  });

  it("estimates a session from the project's recent sessions, with a floor", () => {
    expect(estimateSessionCostUsd(PROJECT)).toBe(2);
    recordClaudeUsage({ projectId: PROJECT, source: "session", costUsd: 6 });
    recordClaudeUsage({ projectId: PROJECT, source: "session", costUsd: 4 });
    expect(estimateSessionCostUsd(PROJECT)).toBe(5);
  });
});

describe("escalation guard", () => {
  const rules = presetRules("balanced");

  it("counts consecutive failures per kind and reference, and stops at the limit", () => {
    expect(checkEscalation(rules, "session", "s-1").outcome).toBe("auto");
    for (let count = 0; count < rules.escalation.maxFailures; count += 1) {
      recordFailure("session", "s-1");
    }
    expect(checkEscalation(rules, "session", "s-1")).toMatchObject({ outcome: "ask", ruleId: "escalation" });
    expect(checkEscalation(rules, "session", "s-2").outcome).toBe("auto");
    expect(checkEscalation(rules, "task", "s-1").outcome).toBe("auto");
    clearFailures("session", "s-1");
    expect(failureCount("session", "s-1")).toBe(0);
    expect(checkEscalation(rules, "session", "s-1").outcome).toBe("auto");
  });
});

describe("playbook proposals through playbook_proposal_apply", () => {
  function propose(change: PlaybookChange, impact = 5) {
    const playbook = makePlaybook({ budget: { maxBudgetUsd: 0.5, maxTurns: 5, timeoutMinutes: 5 }, trigger: { kind: "cron", cron: "0 6 * * *" } });
    const created = createPlaybookProposal({
      playbookId: playbook.id,
      sourceRunId: "pr-1",
      change,
      rationale: "Because it helps",
      grade: { impact, evidence: impact, risk: 1, effort: 1, priority: impact === 5 ? 100 : 20 },
      description: "Improve the playbook",
      proposedChange: "x"
    })!;
    return { playbook, ...created };
  }

  it("applies a well-graded proposal automatically as a new version and audits it", () => {
    const { playbook, proposal, task } = propose({ field: "instructions", value: "Be brief and specific." });
    expect(routeProposal(proposal)).toBe("applied");
    expect(getPlaybookProposal(proposal.id)?.status).toBe("approved");
    expect(getPlaybook(playbook.id)?.instructions).toBe("Be brief and specific.");
    expect(getCurrentPlaybookVersionNumber(playbook.id)).toBe(2);
    expect(getImprovementTask(task.id)?.status).toBe("deployed");
    expect(listAutopilotAudit(PROJECT)[0]).toMatchObject({ kind: "automatic", ruleId: "playbook_proposal_apply" });
  });

  it("raises a decision for a low grade, and applying it from the decision works", async () => {
    const { playbook, proposal } = propose({ field: "instructions", value: "Meh." }, 2);
    expect(routeProposal(proposal)).toBe("asked");
    expect(routeProposal(proposal)).toBe("asked");
    const decisions = listAttentionItems({ status: "open" }).filter((item) => item.kind === "decision");
    expect(decisions).toHaveLength(1);
    expect(decisions[0].decision?.action).toEqual({ type: "apply_proposal", proposalId: proposal.id });
    await answerDecision({ itemId: decisions[0].id, user: { id: "u-admin", role: "admin" }, optionId: "approve" });
    expect(getPlaybook(playbook.id)?.instructions).toBe("Meh.");
  });

  it("never applies a budget increase or a more frequent schedule automatically", () => {
    setPolicy("autonomous");
    const budget = propose({ field: "budget", value: { maxBudgetUsd: 5, maxTurns: 5, timeoutMinutes: 5 } });
    const schedule = propose({ field: "schedule", value: { kind: "cron", cron: "*/5 * * * *" } });
    expect(routeProposal(budget.proposal)).toBe("asked");
    expect(routeProposal(schedule.proposal)).toBe("asked");
    expect(getPlaybookProposal(budget.proposal.id)?.status).toBe("pending");
    expect(getPlaybook(schedule.playbook.id)?.trigger.cron).toBe("0 6 * * *");
  });

  it("also needs the task_dispatch rule for playbook updates to allow it", () => {
    setPolicy("balanced", { taskDispatch: { playbook_update: { mode: "ask" } } });
    const { proposal } = propose({ field: "instructions", value: "Sharper." });
    expect(routeProposal(proposal)).toBe("asked");
    expect(getPlaybookProposal(proposal.id)?.status).toBe("pending");
  });

  it("asks for everything in Guided mode and routes every pending proposal in a scan", () => {
    setPolicy("guided");
    const { proposal } = propose({ field: "instructions", value: "Better." });
    expect(routePendingProposals()).toEqual({ [proposal.id]: "asked" });
  });
});
