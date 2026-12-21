import { isPolicyPreset } from "@/lib/autonomy/policy-store";
import { TASK_DISPATCH_TYPES } from "@/lib/autonomy/policy";
import type { PolicyOverrides, PolicyPreset, PolicyRules } from "@/lib/types";

export interface PolicyForm {
  preset: PolicyPreset;
  overrides: PolicyOverrides;
}

const text = (data: FormData, name: string) => String(data.get(name) ?? "").trim();
const number = (data: FormData, name: string): number | undefined => {
  const raw = text(data, name);
  if (!raw) {
    return undefined;
  }
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
};

/**
 * Reads the Autonomy form. `mode=preset` picks a preset and clears every override; `mode=custom` keeps the base
 * preset and records the rule table as overrides (values equal to the preset are dropped later, so unchanged tables
 * stay on the preset and only real differences show as Custom). Returns undefined for an invalid preset.
 */
export function parsePolicyForm(data: FormData): PolicyForm | undefined {
  const preset = text(data, "preset");
  if (!isPolicyPreset(preset)) {
    return undefined;
  }
  if (text(data, "mode") !== "custom") {
    return { preset, overrides: {} };
  }

  const overrides: PolicyOverrides = {};
  const planApproval = text(data, "planApproval") as PolicyRules["planApproval"];
  if (["auto", "ask", "ask_when_risky"].includes(planApproval)) overrides.planApproval = planApproval;
  const sessionAcceptance = text(data, "sessionAcceptance");
  if (sessionAcceptance === "auto" || sessionAcceptance === "ask") overrides.sessionAcceptance = sessionAcceptance;

  const taskDispatch: NonNullable<PolicyOverrides["taskDispatch"]> = {};
  for (const type of TASK_DISPATCH_TYPES) {
    const mode = text(data, `dispatch_${type}_mode`);
    const minPriority = number(data, `dispatch_${type}_min`);
    taskDispatch[type] = {
      ...(mode === "auto" || mode === "ask" ? { mode } : {}),
      ...(minPriority !== undefined ? { minPriority } : {})
    };
  }
  overrides.taskDispatch = taskDispatch;

  const proposalMode = text(data, "proposalMode");
  const proposalMin = number(data, "proposalMinGrade");
  overrides.playbookProposalApply = {
    ...(proposalMode === "auto" || proposalMode === "ask" ? { mode: proposalMode } : {}),
    ...(proposalMin !== undefined ? { minGrade: proposalMin } : {})
  };
  const merge = text(data, "mergeToDefaultBranch");
  if (merge === "auto" || merge === "ask") overrides.mergeToDefaultBranch = merge;
  const deploy = text(data, "deploy");
  if (deploy === "auto" || deploy === "ask") overrides.deploy = deploy;

  const dailyUsd = number(data, "dailyUsd");
  const monthlyUsd = number(data, "monthlyUsd");
  overrides.spend = { ...(dailyUsd !== undefined ? { dailyUsd } : {}), ...(monthlyUsd !== undefined ? { monthlyUsd } : {}) };
  const maxFailures = number(data, "maxFailures");
  overrides.escalation = maxFailures !== undefined ? { maxFailures } : {};
  const maxFiles = number(data, "maxFiles");
  const maxLines = number(data, "maxLines");
  overrides.risk = { ...(maxFiles !== undefined ? { maxFiles } : {}), ...(maxLines !== undefined ? { maxLines } : {}) };
  const delivery = text(data, "delivery");
  overrides.notifications = {
    ...(delivery === "immediate" || delivery === "digest" ? { delivery } : {}),
    feedbackCheckins: data.get("feedbackCheckins") === "on"
  };
  return { preset, overrides };
}
