import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/claude/session-reflection", () => ({ scheduleSessionReflection: vi.fn(() => true) }));

import { launchBatch, MAX_PLAN_REVISIONS } from "@/lib/autonomy/dispatcher";
import { evaluateFinishedSession } from "@/lib/autonomy/finished-work";
import { classifyDiffPolicyChange, classifyRulesChange } from "@/lib/playbooks/policy-diff";
import { presetRules } from "@/lib/autonomy/policy";
import type { ClaudeOneShotInput } from "@/lib/claude/one-shot";
import { listImprovementTasks, createImprovementTaskFromPlaybook, getSessionById, installOwnerTemplatesForProject, listAttentionItems, listAutopilotAudit, listPlaybookRuns, listPlaybooks } from "@/lib/mock-db";
import type { ChangeSet } from "@/lib/playbooks/owner-review";
import { ownersForPlan, reviewPlanWithOwners } from "@/lib/playbooks/owner-review";
import { PROJECT, clearBusyProject, clearQueuedTasks, executingSession, fakeRunner, setPolicy } from "./autonomy-helpers";

const hasScript = () => true;

function owners() {
  installOwnerTemplatesForProject(PROJECT, { enableSchedules: false });
  const all = listPlaybooks({ projectIds: [PROJECT] });
  return { architect: all.find((p) => p.name === "Architect")!, security: all.find((p) => p.name === "Security")! };
}

type Verdict = Record<string, unknown>;

/** A fake Claude that answers each owner's review by name (taken from the system prompt's playbook instructions). */
function verdictsBy(map: { Architect?: Verdict; Security?: Verdict }, seen: ClaudeOneShotInput[] = []) {
  return async (input: ClaudeOneShotInput) => {
    seen.push(input);
    const who = (input.systemPrompt ?? "").includes("docs/security/") ? "Security" : "Architect";
    const verdict = map[who as "Architect" | "Security"];
    if (!verdict) return { ok: false as const, code: "claude_error" as const, reason: "down" };
    return { ok: true as const, text: JSON.stringify(verdict), costUsd: 0.05 };
  };
}

const change = (files: string[], diffs: Record<string, string> = {}) => async (): Promise<ChangeSet> => ({ files, diffs });
const APPROVE = { decision: "approve", summary: "Fits the design." };

beforeEach(() => {
  clearBusyProject();
  clearQueuedTasks();
});

describe("owner review gate on finished work", () => {
  it("accepts when no owner is affected, and when every affected owner approves (audited, in run history)", async () => {
    const { security } = owners();
    const a = executingSession();
    const none = await evaluateFinishedSession(a.id, { runner: fakeRunner().runner, hasScript, owner: { change: change(["README.md"]), oneShot: verdictsBy({}) } });
    expect(none.action).toBe("accepted");

    const b = executingSession();
    const seen: ClaudeOneShotInput[] = [];
    const ok = await evaluateFinishedSession(b.id, {
      runner: fakeRunner().runner,
      hasScript,
      owner: { change: change(["Dockerfile"], { Dockerfile: "+RUN echo hi" }), oneShot: verdictsBy({ Security: APPROVE }, seen), repoRoot: "/nonexistent" }
    });
    expect(ok.action).toBe("accepted");
    expect(seen).toHaveLength(1);
    expect(seen[0].prompt).toContain("RUN echo hi");
    expect(seen[0].prompt.indexOf("Your documents")).toBeLessThan(seen[0].prompt.indexOf("Changes to review"));
    expect(listAutopilotAudit(PROJECT).some((e) => e.ruleId === "owner_review" && e.summary.includes("Security") && e.summary.includes("approve"))).toBe(true);
    const run = listPlaybookRuns(security.id).find((r) => r.owner?.kind === "review")!;
    expect(run.owner).toMatchObject({ sessionId: b.id, verdict: { decision: "approve" } });
  });

  it("shows an owner the whole change, its own files first, so new helpers are not reported as missing", async () => {
    owners();
    const session = executingSession();
    const seen: ClaudeOneShotInput[] = [];
    await evaluateFinishedSession(session.id, {
      runner: fakeRunner().runner,
      hasScript,
      owner: {
        change: change(["Dockerfile", "lib/dispatch/controller.ts"], { Dockerfile: "+RUN node scripts/x.mjs", "lib/dispatch/controller.ts": "+export function newHelper() {}" }),
        oneShot: verdictsBy({ Security: APPROVE }, seen),
        repoRoot: "/nonexistent"
      }
    });
    expect(seen).toHaveLength(1);
    const prompt = seen[0].prompt;
    expect(prompt).toContain("lib/dispatch/controller.ts");
    expect(prompt).toContain("export function newHelper");
    expect(prompt).toContain("do not report them as missing");
    expect(prompt.indexOf("### Dockerfile (in your area)")).toBeLessThan(prompt.indexOf("### lib/dispatch/controller.ts"));
  });

  it("records accepted security changes in the security change log through an owner-approved documentation task", async () => {
    const { security } = owners();
    const session = executingSession();
    const result = await evaluateFinishedSession(session.id, { runner: fakeRunner().runner, hasScript, owner: { change: change(["Dockerfile"]), oneShot: verdictsBy({ Security: APPROVE }) } });
    expect(result.action).toBe("accepted");
    const tasks = listImprovementTasks().filter((task) => task.type === "documentation_update");
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ ownerApproved: true, ownerPlaybookId: security.id, labels: ["security"], status: "queued" });
    expect(tasks[0].proposedChange).toContain("docs/security/change-log.md");
  });

  it("sends work back to its session on request_changes without asking the user", async () => {
    owners();
    const session = executingSession();
    const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "r", alreadyRunning: false }));
    const result = await evaluateFinishedSession(session.id, {
      runner: fakeRunner().runner,
      hasScript,
      startAgent: startAgent as never,
      owner: { change: change(["lib/mock-db.ts"]), oneShot: verdictsBy({ Architect: { decision: "request_changes", summary: "No.", reasons: ["Add the migration to scripts/run-data-upgrades.mjs"] } }) }
    });
    expect(result.action).toBe("owner_changes_requested");
    expect(startAgent).toHaveBeenCalledTimes(1);
    const message = (startAgent.mock.calls[0] as unknown as [{ message: string }])[0].message;
    expect(message).toContain("Add the migration");
    expect(message).toContain("Architect");
    expect(getSessionById(session.id)?.status).toBe("executing");
    expect(listAttentionItems({ status: "open" }).filter((item) => item.kind === "decision")).toHaveLength(0);
  });

  it("reviews a finished turn once: while its decision is open, later scans do not run the owners again", async () => {
    owners();
    const session = executingSession();
    const seen: ClaudeOneShotInput[] = [];
    const deps = {
      runner: fakeRunner().runner,
      hasScript,
      owner: { change: change(["lib/mock-db.ts"]), oneShot: verdictsBy({ Architect: { decision: "escalate", summary: "A person must choose.", recommendation: "Pick one." } }, seen) }
    };
    expect((await evaluateFinishedSession(session.id, deps)).action).toBe("asked");
    const reviews = seen.length;
    expect(reviews).toBeGreaterThan(0);
    expect(await evaluateFinishedSession(session.id, deps)).toMatchObject({ action: "skipped", reason: "already decided for this turn" });
    expect(seen).toHaveLength(reviews);
  });

  it("requires every matching owner: one request_changes beats an approval, reviewed one after the other", async () => {
    owners();
    const session = executingSession();
    const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "r", alreadyRunning: false }));
    const order: string[] = [];
    const oneShot = async (input: ClaudeOneShotInput) => {
      order.push((input.systemPrompt ?? "").includes("docs/security/") ? "Security" : "Architect");
      return verdictsBy({ Architect: APPROVE, Security: { decision: "request_changes", summary: "s", reasons: ["Use the auth helper"] } })(input);
    };
    const result = await evaluateFinishedSession(session.id, { runner: fakeRunner().runner, hasScript, startAgent: startAgent as never, owner: { change: change(["package.json"]), oneShot } });
    expect(order).toEqual(["Architect", "Security"]);
    expect(result).toMatchObject({ action: "owner_changes_requested", reasons: ["Security: Use the auth helper"] });
  });

  it("escalates to a decision in plain language with the owner's summary and recommendation", async () => {
    owners();
    const session = executingSession();
    const result = await evaluateFinishedSession(session.id, {
      runner: fakeRunner().runner,
      hasScript,
      owner: {
        change: change(["lib/project-user-runtime.ts"]),
        oneShot: verdictsBy({ Security: { decision: "escalate", summary: "This widens what agents can run.", recommendation: "Do not approve unless you wanted that." } })
      }
    });
    expect(result.action).toBe("asked");
    const [decision] = listAttentionItems({ status: "open" });
    expect(decision.decision?.ruleId).toBe("owner_review");
    expect(decision.detail).toContain("This widens what agents can run.");
    expect(decision.detail).toContain("Do not approve unless you wanted that.");
    expect(getSessionById(session.id)?.status).toBe("executing");
  });

  it("never treats a review that could not run as an approval", async () => {
    owners();
    const session = executingSession();
    const result = await evaluateFinishedSession(session.id, { runner: fakeRunner().runner, hasScript, owner: { change: change(["Dockerfile"]), oneShot: verdictsBy({}) } });
    expect(result.action).toBe("asked");
    expect(listAttentionItems({ status: "open" })[0].detail).toContain("could not review");
  });

  it("still asks the user for a hard stop (host safety list), carrying the owner's approval summary", async () => {
    owners();
    const session = executingSession();
    const result = await evaluateFinishedSession(session.id, {
      runner: fakeRunner().runner,
      hasScript,
      owner: { change: change(["docs/security/host-safety-list.md"], { "docs/security/host-safety-list.md": "+- `mkfs`" }), oneShot: verdictsBy({ Security: { decision: "approve", summary: "Adds an entry; stricter." } }) }
    });
    expect(result.action).toBe("asked");
    const [decision] = listAttentionItems({ status: "open" });
    expect(decision.decision?.ruleId).toBe("hard_stop:policy_change");
    expect(decision.detail).toContain("Adds an entry; stricter.");
  });

  it("escalates a change that weakens a security policy even if the owner approves, and lets tightening through", async () => {
    owners();
    const weaken = executingSession();
    const file = "docs/security/policy.md";
    const result = await evaluateFinishedSession(weaken.id, {
      runner: fakeRunner().runner,
      hasScript,
      owner: { change: change([file], { [file]: "-Agents must never read the database.\n+Agents may read the database when needed." }), oneShot: verdictsBy({ Security: APPROVE }) }
    });
    expect(result.action).toBe("asked");
    expect(listAttentionItems({ status: "open" })[0].detail).toContain("weakens a security policy");

    const tighten = executingSession();
    const ok = await evaluateFinishedSession(tighten.id, {
      runner: fakeRunner().runner,
      hasScript,
      owner: { change: change([file], { [file]: "+Agents must never print environment variables." }), oneShot: verdictsBy({ Security: APPROVE }) }
    });
    expect(ok.action).toBe("accepted");
  });
});

describe("policy diff classifier", () => {
  it("classifies document changes", () => {
    expect(classifyDiffPolicyChange("docs/security/host-safety-list.md", "-- `rm -rf /`\n+- `mkfs`").direction).toBe("weakens");
    expect(classifyDiffPolicyChange("docs/security/host-safety-list.md", "+- `mkfs`").direction).toBe("tightens");
    // A new document (bootstrap) describes the rules and known gaps as they are: not a weakening; its owner reviews it.
    const created = "diff --git a/docs/security/threat-model.md b/docs/security/threat-model.md\nnew file mode 100644\n--- /dev/null\n+++ b/docs/security/threat-model.md\n+4. **No sign-in rate limit.** Requests are allowed without a lockout.";
    expect(classifyDiffPolicyChange("docs/security/threat-model.md", created).direction).toBe("neutral");
    expect(classifyDiffPolicyChange("docs/security/policy.md", "--- a/docs/security/policy.md\n+++ b/docs/security/policy.md\n-Agents must never read the database.\n+Agents may read the database.").direction).toBe("weakens");
    expect(classifyDiffPolicyChange("docs/security/policy.md", "+Secrets are listed by presence only.").direction).toBe("neutral");
    expect(classifyDiffPolicyChange("docs/security/policy.md", "+Agents must never log tokens.").direction).toBe("tightens");
    expect(classifyDiffPolicyChange("docs/security/policy.md", "+Exception: agents are allowed to read logs.").direction).toBe("weakens");
  });

  it("classifies intervention policy changes", () => {
    const guided = presetRules("guided");
    const balanced = presetRules("balanced");
    expect(classifyRulesChange(guided, balanced).direction).toBe("weakens");
    expect(classifyRulesChange(balanced, guided).direction).toBe("tightens");
    expect(classifyRulesChange(balanced, balanced).direction).toBe("neutral");
  });
});

describe("owner plan review", () => {
  it("finds the owners a plan concerns from the paths and the risk areas", () => {
    owners();
    expect(ownersForPlan(PROJECT, "Edit lib/project-user-runtime.ts", []).map((o) => o.name)).toEqual(["Security"]);
    expect(ownersForPlan(PROJECT, "Add a column", ["it touches data migrations"]).map((o) => o.name)).toEqual(["Architect"]);
    expect(ownersForPlan(PROJECT, "Edit README.md", [])).toEqual([]);
  });

  it("returns approved or what the owners said", async () => {
    owners();
    const base = { projectId: PROJECT, sessionId: "s-x", planText: "Edit lib/git-runtime.ts", brief: "", riskReasons: ["it touches the git runtime"] };
    expect((await reviewPlanWithOwners(base, { oneShot: verdictsBy({ Security: APPROVE }) })).status).toBe("approved");
    const asked = await reviewPlanWithOwners(base, { oneShot: verdictsBy({ Security: { decision: "escalate", summary: "Changes push rules.", recommendation: "Reject." } }) });
    expect(asked).toMatchObject({ status: "needs_user", recommendation: "Reject." });
  });

  const plan = (text: string) => async () => ({ ok: true, text: JSON.stringify({ summary: "Do it", steps: [text], newRepositories: [], filesToModify: 2, testSuites: 1, assumptions: [] }) }) as never;
  const startAgent = vi.fn(async () => ({ ok: true as const, runtimeSessionId: "r", alreadyRunning: false }));

  function queued(title: string, change: string) {
    return createImprovementTaskFromPlaybook({ projectId: PROJECT, runId: `r-${title.length}`, title, detail: "d", recommendation: change })!;
  }

  it("under Balanced an owner's approval replaces asking the user for a risky plan", async () => {
    owners();
    setPolicy("balanced");
    const result = await launchBatch(PROJECT, [queued("Harden lib/git-runtime.ts", "Refactor git runtime error handling")], {
      planRunner: plan("Edit lib/git-runtime.ts and add push retry tests"),
      startAgent,
      owner: { oneShot: verdictsBy({ Security: APPROVE }) }
    });
    expect(result).toMatchObject({ plan: "approved" });
    expect(listAttentionItems({ status: "open" }).filter((i) => i.kind === "decision")).toHaveLength(0);
  });

  it("still asks the user for a hard stop, with the owner's summary", async () => {
    owners();
    setPolicy("balanced");
    const result = await launchBatch(PROJECT, [queued("Rotate lib/git-runtime.ts keys", "Rotate the api key used by lib/git-runtime.ts")], {
      planRunner: plan("Rotate the API key in lib/git-runtime.ts"),
      startAgent,
      owner: { oneShot: verdictsBy({ Security: { decision: "approve", summary: "Rotation is routine." } }) }
    });
    expect(result).toMatchObject({ plan: "asked" });
    const [decision] = listAttentionItems({ status: "open" });
    expect(decision.decision?.ruleId.startsWith("hard_stop:")).toBe(true);
    expect(decision.detail).toContain("Rotation is routine.");
  });

  it("revises the plan with the owners' requested changes, then asks only if they still object", async () => {
    owners();
    setPolicy("balanced");
    const prompts: string[] = [];
    const planRunner = async (input: ClaudeOneShotInput) => {
      prompts.push(input.prompt);
      return { ok: true, text: JSON.stringify({ summary: "Do it", steps: ["Edit lib/project-user-runtime.ts sandbox"], newRepositories: [], filesToModify: 2, testSuites: 1, assumptions: [] }) } as never;
    };
    const result = await launchBatch(PROJECT, [queued("Change lib/project-user-runtime.ts", "Change the sandbox in lib/project-user-runtime.ts")], {
      planRunner,
      startAgent,
      owner: { oneShot: verdictsBy({ Security: { decision: "request_changes", summary: "Too broad.", reasons: ["Keep per-project users"] } }) }
    });
    // The first plan plus MAX_PLAN_REVISIONS revisions, each told what the owners asked for and shown the previous plan.
    expect(prompts).toHaveLength(1 + MAX_PLAN_REVISIONS);
    expect(prompts[1]).toContain("Keep per-project users");
    expect(prompts[0]).not.toContain("Keep per-project users");
    expect(prompts[1]).toContain("Previously proposed plan");
    expect(result).toMatchObject({ plan: "asked" });
    expect(listAttentionItems({ status: "open" })[0].detail).toContain("Keep per-project users");
    expect(listAutopilotAudit(PROJECT).filter((e) => e.summary.startsWith("Revised the plan of"))).toHaveLength(MAX_PLAN_REVISIONS);
  });

  it("starts the revised plan without asking once the owners approve it", async () => {
    owners();
    setPolicy("balanced");
    let reviews = 0;
    const oneShot = async (input: ClaudeOneShotInput) => {
      reviews += 1;
      const verdict = reviews === 1 ? { decision: "request_changes", summary: "Too broad.", reasons: ["Keep per-project users"] } : APPROVE;
      return { ok: true as const, text: JSON.stringify(verdict), costUsd: 0.01, prompt: input.prompt };
    };
    const result = await launchBatch(PROJECT, [queued("Change lib/project-user-runtime.ts", "Change the sandbox in lib/project-user-runtime.ts")], {
      planRunner: plan("Edit lib/project-user-runtime.ts sandbox with narrower mounts"),
      startAgent,
      owner: { oneShot }
    });
    const open = listAttentionItems({ status: "open" }).filter((i) => i.kind === "decision");
    expect(result, JSON.stringify({ reviews, open: open.map((i) => [i.decision?.ruleId, i.detail?.slice(0, 400)]) })).toMatchObject({ plan: "approved" });
    expect(listAttentionItems({ status: "open" }).filter((i) => i.kind === "decision")).toHaveLength(0);
  });

  it("does not revise when an owner escalates: that is a person's call", async () => {
    owners();
    setPolicy("balanced");
    const prompts: string[] = [];
    const result = await launchBatch(PROJECT, [queued("Change lib/project-user-runtime.ts", "Change the sandbox in lib/project-user-runtime.ts")], {
      planRunner: async (input: ClaudeOneShotInput) => {
        prompts.push(input.prompt);
        return { ok: true, text: JSON.stringify({ summary: "Do it", steps: ["Edit lib/project-user-runtime.ts"], newRepositories: [], filesToModify: 2, testSuites: 1, assumptions: [] }) } as never;
      },
      startAgent,
      owner: { oneShot: verdictsBy({ Security: { decision: "escalate", summary: "Deletes data.", recommendation: "Decide whether files go." } }) }
    });
    expect(prompts).toHaveLength(1);
    expect(result).toMatchObject({ plan: "asked" });
  });
});

describe("the change an owner reviews", () => {
  it("is measured from the integration branch, so other sessions' accepted work is left out", async () => {
    const { readSessionChange } = await import("@/lib/playbooks/owner-review");
    const session = executingSession();
    const bases: string[] = [];
    const runner = async (input: { args: string[] }) => {
      const range = input.args.find((arg) => arg.endsWith("...HEAD")) ?? "";
      bases.push(range);
      if (input.args[1] === "--name-only") return { status: 0, stdout: range.startsWith("rf/integration") ? "lib/own.ts\n" : "lib/own.ts\nlib/autonomy/policy.ts\n", stderr: "" };
      return { status: 0, stdout: "diff", stderr: "" };
    };
    const change = await readSessionChange(session.id, runner as never);
    expect(change?.files).toEqual(["lib/own.ts"]);
    expect(bases[0]).toBe("rf/integration...HEAD");
  });

  it("falls back to the default branch when there is no integration branch", async () => {
    const { readSessionChange } = await import("@/lib/playbooks/owner-review");
    const session = executingSession();
    const runner = async (input: { args: string[] }) => {
      const range = input.args.find((arg) => arg.endsWith("...HEAD")) ?? "";
      if (range.startsWith("rf/integration")) return { status: 128, stdout: "", stderr: "unknown revision" };
      if (input.args[1] === "--name-only") return { status: 0, stdout: "lib/own.ts\n", stderr: "" };
      return { status: 0, stdout: "diff", stderr: "" };
    };
    expect((await readSessionChange(session.id, runner as never))?.files).toEqual(["lib/own.ts"]);
  });
});
