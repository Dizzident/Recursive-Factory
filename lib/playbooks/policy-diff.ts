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

export interface DocPolicyDiffResult extends PolicyDiffResult {
  /** Reasons that always need a person, whatever an owner says (weakening-clearance.ts). Also in `reasons`. */
  hard: string[];
  /**
   * Added change-log lines that say "weaken" or "loosen" in plain letters. Not hard: Security's verdict may clear them
   * (weakening-clearance.ts). Also in `flagged`; their reason is in `reasons`.
   */
  said: string[];
  /** Every added line the word check matched: a hint the Security owner must judge, never a clearance by itself. */
  flagged: string[];
}

const STRICT_WORDS = /\b(never|must not|may not|forbidden|prohibit(ed)?|not allowed|deny|denied|required|must|always)\b/i;
const RELAXING_WORDS = /\b(allow(ed|s)?|permit(ted|s)?|exception|no longer|disable[sd]?|relax(ed)?|optional|except|bypass|skip)\b/i;

/**
 * Splits a unified diff into its file header and its removed and added lines. Header lines (`diff --git`, `index`,
 * `---`, `+++`, `new file mode`) are only read before a file's first hunk: inside a hunk a removed line whose text starts
 * with `--` (`--- /dev/null` as content) is a removal, not a header. Text with no hunk at all is read as bare `+`/`-` lines.
 */
function parseDiff(diff: string): { header: string[]; removed: string[]; added: string[] } {
  const header: string[] = [];
  const removed: string[] = [];
  const added: string[] = [];
  const hasHunks = /^@@ /m.test(diff);
  let inHunk = !hasHunks;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      header.push(line);
      continue;
    }
    if (line.startsWith("@@ ")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      header.push(line);
      continue;
    }
    if (line.startsWith("-")) removed.push(line.slice(1).trim());
    else if (line.startsWith("+")) added.push(line.slice(1).trim());
  }
  if (!hasHunks) {
    // Bare lines: keep the old reading of file headers so a "--- a/x" line is not taken for a removal.
    return {
      header: removed.filter((line) => /^-- /.test(line)).map((line) => `-${line}`).concat(added.filter((line) => /^\+\+ /.test(line)).map((line) => `+${line}`)),
      removed: removed.filter((line) => !/^-- /.test(line)).filter(Boolean),
      added: added.filter((line) => !/^\+\+ /.test(line)).filter(Boolean)
    };
  }
  return { header, removed: removed.filter(Boolean), added: added.filter(Boolean) };
}

/** Splits a unified diff (or a pair of texts) into removed and added lines, ignoring file headers. */
export function splitDiffLines(diff: string): { removed: string[]; added: string[] } {
  const { removed, added } = parseDiff(diff);
  return { removed, added };
}

const normalize = (line: string) => line.toLowerCase().replace(/\s+/g, " ").replace(/[`*_]/g, "").trim();

const CHANGE_LOG = /^"?docs\/security\/change-log\.md"?$/i;
/** A change that calls itself a weakening is one. Also catches "not a weakening", which only asks more often. */
const SAYS_WEAKENING = /weaken|loosen/i;
const WEAKENING_STEMS = ["weaken", "loosen"];
/**
 * Fails closed on look-alike letters (a Cyrillic а or е, say): any letter outside ASCII may stand for any letter of a
 * stem, so a word mostly in another script asks too. Digits and symbols drawn like letters are not read.
 */
const mayDisguise = (word: string) =>
  WEAKENING_STEMS.some((stem) =>
    Array.from({ length: Math.max(0, word.length - stem.length + 1) }, (_, start) => start).some((start) =>
      [...stem].every((letter, at) => word[start + at] === letter || word.charCodeAt(start + at) > 127)
    )
  );
export const saysWeakening = (line: string) => {
  // Accents and invisible characters go first, so neither splits a word.
  const plain = normalize(line.normalize("NFKD").replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}\p{M}]/gu, ""));
  return SAYS_WEAKENING.test(plain) || plain.split(/[^\p{L}]+/u).some(mayDisguise);
};

const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{M}]/u;
/**
 * The word is there as written, markdown emphasis aside: no invisible or combining character anywhere in the line, and no
 * letter outside ASCII in a word that could stand for a stem. Anything else is disguised, and nothing clears it.
 */
const isPlain = (line: string) => {
  const unmarked = line.replace(/[`*_]/g, "");
  if (INVISIBLE.test(unmarked) || !SAYS_WEAKENING.test(unmarked)) return false;
  return unmarked.split(/[^\p{L}]+/u).every((word) => !mayDisguise(word.toLowerCase()) || [...word].every((letter) => letter.charCodeAt(0) < 128));
};

/** Lines of the change log that say the change weakens or loosens something, and whether any of them is disguised. */
function ownWeakening(path: string, added: readonly string[]): { reasons: string[]; said: string[]; disguised: boolean } {
  const said = CHANGE_LOG.test(path) ? added.filter(saysWeakening) : [];
  const reasons = said.length ? [`adds a change-log line that says it weakens or loosens something (${said[0].slice(0, 80)})`] : [];
  return { reasons, said, disguised: !said.every(isPlain) };
}

/**
 * The threat model lists known risks; it grants nothing, so its entries are read as risks, not rules. Since 2026-12-26
 * each known gap is a file of its own (decision 0060), read the same way.
 */
const RISK_REGISTER = /^docs\/security\/(?:threat-model\.md|known-gaps\/[^/]+\.md)$/;
const GAP_FILE = /^docs\/security\/known-gaps\/[^/]+\.md$/;

/**
 * The name of a numbered risk entry (`12. **Conversation logs are unredacted** and ...` -> "conversation logs are
 * unredacted"): the bold title up to its first colon or full stop, so a status after a colon may change. Undefined for any
 * other line.
 */
export function riskEntryKey(line: string, gapFile = false): string | undefined {
  // A gap file's entry may start with its bold title alone; in the threat model only a numbered line is an entry.
  const match = (gapFile ? /^\s*(?:\d+\.\s+)?\*\*([^*]+)/ : /^\s*\d+\.\s+\*\*([^*]+)/).exec(line);
  const key = match?.[1].split(/[:.]/)[0].toLowerCase().replace(/\s+/g, " ").trim();
  return key && key.length >= 3 ? key : undefined;
}

export function classifyDocPolicyChange(path: string, removed: readonly string[], added: readonly string[]): DocPolicyDiffResult {
  const reasons: string[] = [];
  const addedSet = new Set(added.map(normalize));
  const isHostList = /host-safety-list/i.test(path);
  let dropped = removed.filter((line) => !addedSet.has(normalize(line)));
  let checkedAdded: readonly string[] = added;
  if (RISK_REGISTER.test(path)) {
    const gapFile = GAP_FILE.test(path);
    // A risk entry removed and added again under the same name, one for one, was edited (its status or wording changed):
    // neither side is read as a rule. An entry that is gone hides a known risk. A new entry, and every other line, is
    // checked like the rest of the security documents, so an exception cannot be slipped in dressed as a risk entry.
    const removedByKey = new Map<string, string[]>();
    for (const line of dropped) {
      const key = riskEntryKey(line, gapFile);
      if (key !== undefined) removedByKey.set(key, [...(removedByKey.get(key) ?? []), line]);
    }
    const unmatched: string[] = [];
    for (const line of added) {
      const key = riskEntryKey(line, gapFile);
      const waiting = key === undefined ? undefined : removedByKey.get(key);
      if (waiting?.length) {
        waiting.shift();
      } else {
        unmatched.push(line);
      }
    }
    checkedAdded = unmatched;
    const gone = [...removedByKey.values()].flat();
    if (gone.length) reasons.push(`removes ${gone.length} known risk entr${gone.length === 1 ? "y" : "ies"} (${gone[0].slice(0, 80)})`);
    dropped = dropped.filter((line) => riskEntryKey(line, gapFile) === undefined);
  }
  const comments = added.filter((line) => /<!--|-->/.test(line));
  if (comments.length) reasons.push(`adds an HTML comment marker, which can hide rules (${comments[0].slice(0, 80)})`);
  if (isHostList) {
    const entries = dropped.filter((line) => /^[-*]\s+\S/.test(line));
    if (entries.length) reasons.push(`removes ${entries.length} host safety list entr${entries.length === 1 ? "y" : "ies"}: ${entries.slice(0, 3).map((e) => e.slice(0, 80)).join("; ")}`);
  }
  const removedRules = dropped.filter((line) => STRICT_WORDS.test(line));
  if (removedRules.length && !isHostList) reasons.push(`removes ${removedRules.length} rule line${removedRules.length === 1 ? "" : "s"} (${removedRules[0].slice(0, 80)})`);
  // Everything found so far is hard, and so is a disguised change-log line. A plain one is for Security to judge.
  const own = ownWeakening(path, added);
  const hard = own.disguised ? [...reasons, ...own.reasons] : [...reasons];
  const said = own.disguised ? [] : own.said;
  reasons.push(...own.reasons);
  // Wider than the reason below: a line that also says "never" or "must not" is still for Security to judge.
  const matched = checkedAdded.filter((line) => RELAXING_WORDS.test(line));
  // The change-log lines lead, so Security is asked about them even when the list is long.
  const flagged = [...said, ...matched.filter((line) => !said.includes(line))];
  const relaxed = matched.filter((line) => !/^#/.test(line) && !/\bnever\b|\bmust not\b|\bmay not\b|\bnot allowed\b/i.test(line));
  if (relaxed.length) reasons.push(`adds ${relaxed.length} line${relaxed.length === 1 ? "" : "s"} that allow or relax something (${relaxed[0].slice(0, 80)})`);
  if (reasons.length) return { direction: "weakens", reasons, hard, said, flagged };
  const strengthened = checkedAdded.some((line) => STRICT_WORDS.test(line) || (isHostList && /^[-*]\s+\S/.test(line)));
  return { direction: strengthened ? "tightens" : "neutral", reasons: strengthened ? ["adds rules or host safety list entries"] : [], hard, said, flagged };
}

/** Classifies a unified diff of one file of the owner's security documents. */
export function classifyDiffPolicyChange(path: string, diff: string): DocPolicyDiffResult {
  // A document that did not exist cannot relax an earlier rule: its first version describes the rules (and the known gaps)
  // as they are, and its owner reviews that content. Bootstrap documents were flagged as "weakening" for listing gaps.
  const header = parseDiff(diff).header.join("\n");
  if (/^new file mode /m.test(header) || /^--- \/dev\/null$/m.test(header)) {
    const { added } = splitDiffLines(diff);
    // A change log that did not exist has no earlier entries to read the line against: it always asks.
    const hard = ownWeakening(path, added).reasons;
    const flagged = added.filter((line) => RELAXING_WORDS.test(line));
    return { direction: hard.length ? "weakens" : "neutral", reasons: hard.length ? hard : [`${path} is a new document; its owner reviews its content`], hard, said: [], flagged };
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
  note("risk size limits", Math.sign(after.risk.maxFiles - before.risk.maxFiles));
  if (weaker.length) return { direction: "weakens", reasons: weaker.map((label) => `${label} is looser`) };
  return { direction: stronger.length ? "tightens" : "neutral", reasons: stronger.map((label) => `${label} is stricter`) };
}
