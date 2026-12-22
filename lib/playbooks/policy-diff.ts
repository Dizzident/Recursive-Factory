import type { PolicyRules } from "@/lib/types";

/**
 * Tightening vs weakening. Owners may tighten their own policies without the user; anything that weakens a security
 * policy, or removes a host safety list entry, is escalated to a person. The classifier is deliberately conservative: when it
 * cannot tell, it says "weakens".
 */
export type PolicyDirection = "tightens" | "weakens" | "neutral";

export interface PolicyDiffResult {
  direction: PolicyDirection;
  reasons: string[];
}

const STRICT_WORDS = /\b(never|must not|may not|forbidden|prohibit(ed)?|not allowed|deny|denied|required|must|always)\b/i;
const RELAXING_WORDS = /\b(allow(ed|s)?|permit(ted|s)?|exception|no longer|disable[sd]?|relax(ed)?|optional|except|bypass|skip)\b/i;

/** Splits a unified diff (or a pair of texts) into removed and added lines, ignoring file headers. */
export function splitDiffLines(diff: string): { removed: string[]; added: string[] } {
  const removed: string[] = [];
  const added: string[] = [];
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("@@")) continue;
    if (line.startsWith("-")) removed.push(line.slice(1).trim());
    else if (line.startsWith("+")) added.push(line.slice(1).trim());
  }
  return { removed: removed.filter(Boolean), added: added.filter(Boolean) };
}

const normalize = (line: string) => line.toLowerCase().replace(/\s+/g, " ").replace(/[`*_]/g, "").trim();

export function classifyDocPolicyChange(path: string, removed: readonly string[], added: readonly string[]): PolicyDiffResult {
  const reasons: string[] = [];
  const addedSet = new Set(added.map(normalize));
  const isHostList = /host-safety-list/i.test(path);
  const dropped = removed.filter((line) => !addedSet.has(normalize(line)));
  if (isHostList) {
    const entries = dropped.filter((line) => /^[-*]\s+\S/.test(line));
    if (entries.length) reasons.push(`removes ${entries.length} host safety list entr${entries.length === 1 ? "y" : "ies"}: ${entries.slice(0, 3).map((e) => e.slice(0, 80)).join("; ")}`);
  }
  const removedRules = dropped.filter((line) => STRICT_WORDS.test(line));
  if (removedRules.length && !isHostList) reasons.push(`removes ${removedRules.length} rule line${removedRules.length === 1 ? "" : "s"} (${removedRules[0].slice(0, 80)})`);
  const relaxed = added.filter((line) => RELAXING_WORDS.test(line) && !/^#/.test(line) && !/\bnever\b|\bmust not\b|\bmay not\b|\bnot allowed\b/i.test(line));
  if (relaxed.length) reasons.push(`adds ${relaxed.length} line${relaxed.length === 1 ? "" : "s"} that allow or relax something (${relaxed[0].slice(0, 80)})`);
  if (reasons.length) return { direction: "weakens", reasons };
  const strengthened = added.some((line) => STRICT_WORDS.test(line) || (isHostList && /^[-*]\s+\S/.test(line)));
  return { direction: strengthened ? "tightens" : "neutral", reasons: strengthened ? ["adds rules or host safety list entries"] : [] };
}

/** Classifies a unified diff of one file of the owner's security documents. */
export function classifyDiffPolicyChange(path: string, diff: string): PolicyDiffResult {
  // A document that did not exist cannot relax an earlier rule: its first version describes the rules (and the known gaps)
  // as they are, and its owner reviews that content. Bootstrap documents were flagged as "weakening" for listing gaps.
  if (/^new file mode /m.test(diff) || /^--- \/dev\/null$/m.test(diff)) {
    return { direction: "neutral", reasons: [`${path} is a new document; its owner reviews its content`] };
  }
  const { removed, added } = splitDiffLines(diff);
  return classifyDocPolicyChange(path, removed, added);
}

const RANK_PLAN = { ask: 0, ask_when_risky: 1, auto: 2 } as const;
const RANK_MODE = { ask: 0, auto: 1 } as const;

/** Classifies a change of the intervention policy rules (more automatic or higher limits = weaker). */
export function classifyRulesChange(before: PolicyRules, after: PolicyRules): PolicyDiffResult {
  const weaker: string[] = [];
  const stronger: string[] = [];
  const note = (label: string, delta: number) => (delta > 0 ? weaker : delta < 0 ? stronger : []).push(label);
  note("plan approval", RANK_PLAN[after.planApproval] - RANK_PLAN[before.planApproval]);
  note("session acceptance", RANK_MODE[after.sessionAcceptance] - RANK_MODE[before.sessionAcceptance]);
  note("merge to the default branch", RANK_MODE[after.mergeToDefaultBranch] - RANK_MODE[before.mergeToDefaultBranch]);
  note("deploy", RANK_MODE[after.deploy] - RANK_MODE[before.deploy]);
  note("playbook proposal apply", RANK_MODE[after.playbookProposalApply.mode] - RANK_MODE[before.playbookProposalApply.mode] || before.playbookProposalApply.minGrade - after.playbookProposalApply.minGrade);
  for (const type of Object.keys(before.taskDispatch) as Array<keyof PolicyRules["taskDispatch"]>) {
    const b = before.taskDispatch[type];
    const a = after.taskDispatch[type];
    note(`dispatch of ${type}`, RANK_MODE[a.mode] - RANK_MODE[b.mode] || b.minPriority - a.minPriority);
  }
  note("daily spend limit", Math.sign(after.spend.dailyUsd - before.spend.dailyUsd));
  note("monthly spend limit", Math.sign(after.spend.monthlyUsd - before.spend.monthlyUsd));
  note("failure limit", Math.sign(after.escalation.maxFailures - before.escalation.maxFailures));
  note("risk size limits", Math.sign(after.risk.maxFiles - before.risk.maxFiles) + Math.sign(after.risk.maxLines - before.risk.maxLines));
  if (weaker.length) return { direction: "weakens", reasons: weaker.map((label) => `${label} is looser`) };
  return { direction: stronger.length ? "tightens" : "neutral", reasons: stronger.map((label) => `${label} is stricter`) };
}
