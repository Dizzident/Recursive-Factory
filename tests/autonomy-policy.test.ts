import { describe, expect, it } from "vitest";

import {
  assessPlanRisk,
  decideEscalation,
  decideMergeOrDeploy,
  decidePlanApproval,
  decideProposalApply,
  decideSessionAcceptance,
  decideSpend,
  decideTaskDispatch,
  detectHardStops,
  normalizeOverrides,
  presetRules,
  previewAsked,
  proposalRaisesSpend,
  resolvePolicy
} from "@/lib/autonomy/policy";
import { getInterventionPolicy, createProject, getDataSchemaVersionForTests, CURRENT_DATA_SCHEMA_VERSION, resetDatabaseForTests, listAllProjects, runDataUpgrades } from "@/lib/mock-db";
import { getDb } from "@/lib/db/connection";

const passing = { commitsAhead: 2, clean: true, typecheck: "passed", tests: "passed" } as const;
const routine = { newRepositories: 0, filesToModify: 3, text: "Add a button to the settings page and cover it with a test." };

describe("policy resolution", () => {
  it("resolves each preset to its own rules and label", () => {
    expect(resolvePolicy({ preset: "guided", overrides: {} })).toMatchObject({ label: "guided", rules: { planApproval: "ask", sessionAcceptance: "ask" } });
    expect(resolvePolicy({ preset: "balanced", overrides: {} })).toMatchObject({
      label: "balanced",
      rules: { planApproval: "ask_when_risky", sessionAcceptance: "auto", mergeToDefaultBranch: "ask", deploy: "ask" }
    });
    expect(resolvePolicy({ preset: "autonomous", overrides: {} })).toMatchObject({
      label: "autonomous",
      rules: { planApproval: "auto", mergeToDefaultBranch: "auto", deploy: "auto" }
    });
  });

  it("shows Custom once a rule is overridden and merges nested overrides", () => {
    const resolved = resolvePolicy({ preset: "balanced", overrides: { planApproval: "ask", taskDispatch: { application_update: { minPriority: 80 } } } });
    expect(resolved.label).toBe("custom");
    expect(resolved.basePreset).toBe("balanced");
    expect(resolved.rules.planApproval).toBe("ask");
    expect(resolved.rules.taskDispatch.application_update).toEqual({ mode: "auto", minPriority: 80 });
    expect(resolved.rules.taskDispatch.scaffolding_update).toEqual(presetRules("balanced").taskDispatch.scaffolding_update);
  });

  it("treats overrides equal to the preset as no override", () => {
    expect(normalizeOverrides("balanced", { planApproval: "ask_when_risky", spend: { dailyUsd: 20 } })).toEqual({});
    expect(resolvePolicy({ preset: "balanced", overrides: { deploy: "ask" } }).label).toBe("balanced");
  });

  it("clamps out-of-range values and falls back to ask for unknown ones", () => {
    const rules = resolvePolicy({
      preset: "balanced",
      overrides: { planApproval: "whenever" as never, spend: { dailyUsd: -5, monthlyUsd: 1e12 }, escalation: { maxFailures: 0 } }
    }).rules;
    expect(rules.planApproval).toBe("ask");
    expect(rules.spend.dailyUsd).toBe(0);
    expect(rules.spend.monthlyUsd).toBe(1_000_000);
    expect(rules.escalation.maxFailures).toBe(1);
  });
});

describe("gates", () => {
  const guided = presetRules("guided");
  const balanced = presetRules("balanced");
  const autonomous = presetRules("autonomous");

  it("plan approval: guided asks, balanced asks only when risky, autonomous approves", () => {
    const risk = assessPlanRisk(routine, balanced.risk);
    expect(decidePlanApproval(guided, risk).outcome).toBe("ask");
    expect(decidePlanApproval(balanced, risk).outcome).toBe("auto");
    expect(decidePlanApproval(balanced, assessPlanRisk({ ...routine, newRepositories: 1 }, balanced.risk)).outcome).toBe("ask");
    expect(decidePlanApproval(autonomous, assessPlanRisk({ ...routine, newRepositories: 1 }, autonomous.risk)).outcome).toBe("auto");
  });

  it("session acceptance is automatic only when the work is committed, clean and verified", () => {
    expect(decideSessionAcceptance(balanced, passing).outcome).toBe("auto");
    expect(decideSessionAcceptance(guided, passing).outcome).toBe("ask");
    for (const bad of [
      { ...passing, commitsAhead: 0 },
      { ...passing, clean: false },
      { ...passing, typecheck: "failed" as const },
      { ...passing, tests: "unavailable" as const }
    ]) {
      const outcome = decideSessionAcceptance(autonomous, bad);
      expect(outcome.outcome).toBe("ask");
      expect(outcome.reason).toMatch(/cannot accept/);
    }
  });

  it("task dispatch respects the type and the minimum priority", () => {
    expect(decideTaskDispatch(guided, { type: "application_update", priority: 100 }).outcome).toBe("ask");
    expect(decideTaskDispatch(balanced, { type: "application_update", priority: 50 }).outcome).toBe("auto");
    expect(decideTaskDispatch(balanced, { type: "application_update", priority: 10 }).outcome).toBe("ask");
    expect(decideTaskDispatch(autonomous, { type: "scaffolding_update", priority: 0 }).outcome).toBe("auto");
  });

  it("proposal apply is never automatic for budget increases or schedule changes that raise spend", () => {
    expect(decideProposalApply(balanced, { priority: 80, raisesSpend: false }).outcome).toBe("auto");
    expect(decideProposalApply(balanced, { priority: 40, raisesSpend: false }).outcome).toBe("ask");
    expect(decideProposalApply(autonomous, { priority: 100, raisesSpend: true }).outcome).toBe("ask");
    const current = { budgetMaxUsd: 1, maxTurns: 10, timeoutMinutes: 10, trigger: { kind: "cron" as const, cron: "0 6 * * *" } };
    expect(proposalRaisesSpend({ field: "budget", value: { maxBudgetUsd: 2, maxTurns: 10, timeoutMinutes: 10 } }, current)).toBe(true);
    expect(proposalRaisesSpend({ field: "budget", value: { maxBudgetUsd: 0.5, maxTurns: 5, timeoutMinutes: 10 } }, current)).toBe(false);
    expect(proposalRaisesSpend({ field: "schedule", value: { kind: "cron", cron: "0 * * * *" } }, current)).toBe(true);
    expect(proposalRaisesSpend({ field: "schedule", value: { kind: "cron", cron: "0 6 * * 1" } }, current)).toBe(false);
    expect(proposalRaisesSpend({ field: "schedule", value: { kind: "manual" } }, current)).toBe(false);
    expect(proposalRaisesSpend({ field: "promptTemplate", value: "x" }, current)).toBe(false);
  });

  it("counts every change of a playbook's model or effort as one that raises spend, back to the default included", () => {
    const current = { budgetMaxUsd: 1, maxTurns: 10, timeoutMinutes: 10, trigger: { kind: "manual" as const } };
    expect(proposalRaisesSpend({ field: "model", value: "claude-opus-5-6" }, current)).toBe(true);
    expect(proposalRaisesSpend({ field: "model", value: "haiku" }, current)).toBe(true);
    expect(proposalRaisesSpend({ field: "model", value: null }, current)).toBe(true);
    expect(proposalRaisesSpend({ field: "effort", value: "low" }, current)).toBe(true);
    expect(proposalRaisesSpend({ field: "effort", value: null }, current)).toBe(true);
  });

  it("merge and deploy follow their setting", () => {
    expect(decideMergeOrDeploy(balanced, "merge_to_default_branch").outcome).toBe("ask");
    expect(decideMergeOrDeploy(autonomous, "deploy").outcome).toBe("auto");
  });

  it("spend asks when the daily or monthly limit would be exceeded", () => {
    expect(decideSpend(balanced, { todayUsd: 5, monthUsd: 50 }, 2).outcome).toBe("auto");
    expect(decideSpend(balanced, { todayUsd: 19, monthUsd: 50 }, 2).reason).toMatch(/daily limit/);
    expect(decideSpend(balanced, { todayUsd: 1, monthUsd: 199 }, 2).reason).toMatch(/monthly limit/);
  });

  it("escalation asks once the failure limit is reached", () => {
    expect(decideEscalation(balanced, 2).outcome).toBe("auto");
    expect(decideEscalation(balanced, 3).outcome).toBe("ask");
  });
});

describe("hard stops", () => {
  const stops = [
    ["Rotate the API key and update the .env file", "credentials"],
    ["Upgrade the billing plan to Pro", "payments"],
    ["Delete the repository and drop the database tables", "deletion"],
    ["Change user roles so Sam becomes admin", "access"],
    ["Force push the branch to main", "history_rewrite"],
    ["Change the intervention policy to autonomous", "policy_change"],
    ["I am blocked and this needs a human decision", "agent_requested"]
  ] as const;

  it("are detected in plain text", () => {
    for (const [text, category] of stops) {
      expect(detectHardStops(text), text).toContain(category);
    }
    expect(detectHardStops("Add a button to the page")).toEqual([]);
  });

  it("cannot be switched off by any preset or override", () => {
    const maximal = resolvePolicy({
      preset: "autonomous",
      overrides: { planApproval: "auto", sessionAcceptance: "auto", playbookProposalApply: { mode: "auto", minGrade: 0 }, mergeToDefaultBranch: "auto", deploy: "auto" }
    }).rules;
    const context = { hardStops: detectHardStops("Rotate the API key") };
    expect(decidePlanApproval(maximal, { risky: false, reasons: [] }, context)).toMatchObject({ outcome: "ask", ruleId: "hard_stop:credentials" });
    expect(decideSessionAcceptance(maximal, passing, context).outcome).toBe("ask");
    expect(decideTaskDispatch(maximal, { type: "application_update", priority: 100 }, context).outcome).toBe("ask");
    expect(decideProposalApply(maximal, { priority: 100, raisesSpend: false }, context).outcome).toBe("ask");
    expect(decideMergeOrDeploy(maximal, "deploy", context).outcome).toBe("ask");
  });

  it("are listed in the preview for every policy", () => {
    for (const preset of ["guided", "balanced", "autonomous"] as const) {
      expect(previewAsked(presetRules(preset)).join(" ")).toMatch(/Always: .*Credentials/);
    }
  });
});

describe("risky plan detection", () => {
  const limits = presetRules("balanced").risk;

  it("flags new repositories and large changes", () => {
    expect(assessPlanRisk({ ...routine, newRepositories: 2 }, limits).reasons.join()).toMatch(/2 new repositories/);
    expect(assessPlanRisk({ ...routine, filesToModify: limits.maxFiles }, limits).risky).toBe(true);
    expect(assessPlanRisk({ ...routine, filesToModify: limits.maxFiles - 1 }, limits).risky).toBe(false);
  });

  it("drops a stored line limit, which was never applied (it-587)", () => {
    const resolved = resolvePolicy({ preset: "balanced", overrides: { risk: { maxLines: 5 } } as never });
    expect(resolved).toMatchObject({ label: "balanced", overrides: {} });
    expect(resolved.rules.risk).toEqual({ maxFiles: 15 });
    expect(assessPlanRisk({ ...routine, filesToModify: 15 }, resolved.rules.risk).risky).toBe(true);
  });

  it.each([
    ["Change how users sign in with OAuth", /sign-in/],
    ["Encrypt the stored tokens", /secrets/],
    ["Update lib/git-runtime.ts to push differently", /git runtime/],
    ["Tighten the project-user sandbox", /sandbox/],
    ["Add a data migration for the new column", /migrations/]
  ])("flags security-sensitive areas: %s", (text, reason) => {
    const risk = assessPlanRisk({ ...routine, text }, limits);
    expect(risk.risky).toBe(true);
    expect(risk.reasons.join()).toMatch(reason);
  });

  it.each([
    "Change how lib/git-network.ts fetches",
    "Rework the git network step",
    "Move the Git Network code",
    "Update lib/git-runtime.ts to push differently",
    "Rework the git runtime",
    "Add a submodule",
    "Push to GitHub differently",
    "Change the git config that is written",
    "Run a git hook"
  ])("flags the git runtime: %s", (text) => {
    expect(assessPlanRisk({ ...routine, text }, limits).reasons.join()).toMatch(/git runtime/);
  });

  it.each(["Count the digit networks", "Draw the legit network diagram", "Rename agit-networking"])("does not read the words inside another word: %s", (text) => {
    expect(assessPlanRisk({ ...routine, text }, limits)).toEqual({ risky: false, reasons: [] });
  });

  // The new words are read as "git runtime", which this pattern already had, is read.
  const flags = (text: string) => assessPlanRisk({ ...routine, text }, limits).reasons.join().includes("the git runtime");

  it.each([
    "The git network step will not require a token check",
    "The git network step runs without the config check",
    "Remove the check so the git network mirror is not verified",
    "The git network push is no longer refused",
    "It is not true that the git network step will not skip verification",
    "The git network code never fails to send the key"
  ])("still flags a sentence that removes a protection: %s", (text) => {
    expect(flags(text), text).toBe(true);
    expect(flags(text.replace("git network", "git runtime")), text).toBe(true);
  });

  // Asks since the closed forms (it-567): no form speaks of the git runtime, so protective wording about it is risky too.
  // The first two were risky before; the last two were not.
  it.each([
    "The git network mirror is not removed",
    "The git network module is out of scope and is not changed",
    "Do not touch git-network",
    "Do not change the git network code"
  ])("reads a protective sentence as it reads the git runtime: %s", (text) => {
    expect(flags(text)).toBe(true);
    expect(flags(text.replace(/git[- ]network/, "git runtime"))).toBe(true);
  });

  it("leaves routine work alone", () => {
    expect(assessPlanRisk(routine, limits)).toEqual({ risky: false, reasons: [] });
  });
});

describe("seeding and schema", () => {
  it("gives every seeded project the Balanced preset, with merge and deploy asking for p-recursive-factory", () => {
    resetDatabaseForTests();
    for (const project of listAllProjects()) {
      expect(getInterventionPolicy(project.id), project.id).toBeDefined();
    }
    createProject({ name: "Recursive Factory", description: "self", githubOrg: "acme", createdByUserId: "u-admin" });
    const factory = getInterventionPolicy("p-recursive-factory");
    expect(factory?.preset).toBe("balanced");
    const resolved = resolvePolicy(factory!);
    expect(resolved.rules.mergeToDefaultBranch).toBe("ask");
    expect(resolved.rules.deploy).toBe("ask");
  });

  it("gives new projects Balanced and the v7 upgrade is idempotent", () => {
    createProject({ name: "Recursive Factory", description: "self", githubOrg: "acme", createdByUserId: "u-admin" });
    const project = createProject({ name: "Fresh", description: "", githubOrg: "acme", createdByUserId: "u-admin" });
    expect(getInterventionPolicy(project.id)).toMatchObject({ preset: "balanced", actingUserId: "u-admin" });

    getDb().prepare("DELETE FROM records WHERE type = 'intervention_policy'").run();
    getDb().prepare("UPDATE metadata SET value = '6' WHERE key = 'data_schema_version'").run();
    runDataUpgrades();
    expect(getDataSchemaVersionForTests()).toBe(CURRENT_DATA_SCHEMA_VERSION);
    expect(getInterventionPolicy(project.id)?.preset).toBe("balanced");
    expect(getInterventionPolicy("p-recursive-factory")?.preset).toBe("balanced");
    runDataUpgrades();
  });
});
