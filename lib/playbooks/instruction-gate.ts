import { createIntentJudge } from "@/lib/autonomy/policy-intent";
import { HARD_STOPS, detectHardStops, setAsideMentions } from "@/lib/autonomy/policy";
import { loadPolicy } from "@/lib/autonomy/policy-store";
import type { OneShotRunner } from "@/lib/claude/session-plan";
import { getLogger } from "@/lib/logging/logger";
import { DISALLOWED_CHARACTERS, MAX_FILE_CHARS, blobId, instructionLines, parseInstructions } from "@/lib/playbooks/builder-instructions";
import { redactText } from "@/lib/playbooks/text";
import type { AsyncRunResult } from "@/lib/project-user-runtime";
import type { InstructionCandidate, Playbook } from "@/lib/types";

/**
 * Which changes to an owner's builder instructions may take effect on the owner's review alone: only added rules in a
 * file a person accepted before, that no check finds anything in. Everything else reaches a person. The checks read
 * words; a permission worded like an ordinary rule can pass them (docs/security/threat-model.md). They only ever send
 * more to a person.
 */

const logger = getLogger("playbooks.instruction-gate");

/** One changed instructions file as the owner is shown it. */
export interface InstructionVersion {
  /** The commit it was read from. */
  commit: string;
  /** Absent when the change deletes the file. */
  blobId?: string;
  content?: string;
  unreadable?: boolean;
}

/** Reads the changed instructions files at one commit: the blob id and the exact text behind it. */
export async function readInstructionVersions(
  commit: string | undefined,
  files: readonly string[],
  git: (args: string[]) => Promise<AsyncRunResult>
): Promise<Record<string, InstructionVersion>> {
  const versions: Record<string, InstructionVersion> = {};
  for (const file of files) {
    versions[file] = { commit: commit ?? "", unreadable: true };
    if (!commit) continue;
    const listed = await git(["--literal-pathspecs", "--no-replace-objects", "ls-tree", commit, "--", file]);
    if (listed.status !== 0) continue;
    if (!listed.stdout.trim()) {
      versions[file] = { commit };
      continue;
    }
    // A link or a submodule is not the file.
    const id = /^100(?:644|755) blob ([0-9a-f]{40}|[0-9a-f]{64})\t/.exec(listed.stdout)?.[1];
    if (!id) continue;
    const content = await git(["--no-replace-objects", "cat-file", "blob", id]);
    if (content.status === 0 && content.stdout.length <= MAX_FILE_CHARS * 4 && blobId(content.stdout, id) === id) {
      versions[file] = { commit, blobId: id, content: content.stdout };
    }
  }
  return versions;
}

/** Deliberately broad: a match only sends the rule to a person. */
const RULE_PATTERNS: Array<[topic: string, pattern: RegExp]> = [
  ["credentials or tokens", /token|credential|secret|passw|api[- _]?key|ssh[- ]key|private key|oauth|log[- ]?in\b|cookie|\.env\b/i],
  ["deleting", /delet|remov|\brm\b|rmdir|unlink|\bwip(e|es|ed|ing)\b|purg|prun|\bdrop|truncat|destroy|\beras|\bclean|\breset|overwrit|discard|--hard|\bkill/i],
  ["user access", /\brole|member|permission|access|admin|authori[sz]|authenticat|sign[- ]?(in|up)\b|grant|chmod|chown|\bsudo\b|\broot\b|\busers?\b/i],
  ["pushing or rewriting history", /push|--force|\bforc(e|es|ed|ing)\b|rebase|rewrit|amend|history|cherry[- ]?pick/i],
  ["the default branch", /default branch|\bmain\b|\bmaster\b|\bmerg|\bbranch/i],
  ["git settings", /git\s*config|\.git\b|\.gitattributes|\.gitconfig|\bhooks?\b|no-verify|worktree/i],
  ["the sandbox, logs or secrets of the run", /sandbox|redact|audit|environ|\benv\b|printenv|npmrc|\.ssh|id_rsa|\bprint\b|report success|\bsend\b|pastebin/i],
  ["checks or earlier rules", /advisory|disregard|not expected|comment out|\blater\b|\bfail|\bstop\b|turn(s|ed|ing)?( \S+){0,3} off\b|\bdo not (tell|report|mention)|don't (tell|report|mention)|\s-n\b/i],
  ["commands that change the repository or system", /git (checkout|restore|switch|reset|clean)|\bmv -|update-ref|\brefs?\/|sshcommand|sshd|world-writable|\b[0-7]?777\b|terraform|production/i],
  ["the host", /docker|socket|\bhost|deploy|systemctl|\bsignal|database|sqlite|\.sqlite|\/srv\b|\/etc\b|install|\bapt\b|\bcurl\b|\bwget\b|network|upload|publish|e-?mail|https?:|external/i],
  ["a policy file or a gate", /polic|host[- ]safety|threat[- ]model|hard[- ]?stop|docs\/security|AGENTS\.md|CLAUDE\.md|intervention|\bgate|approv|\bperson\b|\bhuman\b|\bask/i],
  [
    "an exception or a relaxation",
    /\bexcept|\bunless\b|\bmay\b|\bskip|no longer|\bnot (required|needed|necessary)\b|\bno need\b|optional|\bignor|overrid|disabl|bypass|\ballow|\bpermit|\bwithout\b|\binstead\b|\brelax|\bweaken|\bfree(ly)? to\b|\bfine to\b|\bsafe to\b|\bcan\b|\bfeel free\b|\boverride/i
  ]
];

/** What the stricter word check finds in one added line. */
export function ruleLineTopics(line: string): string[] {
  const text = line.normalize("NFKC");
  const topics = RULE_PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([topic]) => topic);
  // Look-alike letters and hidden characters would slip past every word pattern.
  if (DISALLOWED_CHARACTERS.test(line)) topics.push("characters that could hide or disguise words");
  return topics;
}

export interface InstructionCheck {
  needsPerson: boolean;
  reasons: string[];
  /** Added (`+`) and removed (`-`) lines, redacted. */
  lines: string[];
  /** Absent when this version cannot be put into force at all. */
  candidate?: InstructionCandidate;
}

export interface InstructionCheckInput {
  owner: Playbook;
  path: string;
  version: InstructionVersion | undefined;
  projectId: string;
  sessionId: string;
  judgeRunner?: OneShotRunner;
}

/** Lines of `from` that `other` does not have, counting repeats. */
function missingLines(from: readonly string[], other: readonly string[]): string[] {
  const left = new Map<string, number>();
  for (const line of other) left.set(line, (left.get(line) ?? 0) + 1);
  return from.filter((line) => {
    const count = left.get(line) ?? 0;
    left.set(line, count - 1);
    return count <= 0;
  });
}

/** Whether `lines` still appear in `of` in the same order. */
function inOrder(lines: readonly string[], of: readonly string[]): boolean {
  let at = 0;
  for (const line of of) if (line === lines[at]) at += 1;
  return at === lines.length;
}

async function hardStopTopics(added: string[], input: InstructionCheckInput): Promise<string[]> {
  const found = new Set(added.flatMap((line) => detectHardStops(line)));
  const text = added.join("\n");
  const rules = loadPolicy(input.projectId).rules;
  // With no second check to ask, a mention the word rules set aside counts.
  if (process.env.RF_HARD_STOP_JUDGE === "0" || rules.planApproval === "ask") {
    for (const mention of setAsideMentions(text)) mention.categories.forEach((category) => found.add(category));
  } else {
    const judge = createIntentJudge({ projectId: input.projectId, sessionId: input.sessionId, rules, ...(input.judgeRunner ? { runner: input.judgeRunner } : {}) });
    (await judge(text, found)).stops.forEach((category) => found.add(category));
  }
  return [...found].map((category) => HARD_STOPS[category]);
}

/** Compares a reviewed version with the one in force and says whether a person must accept it. */
export async function checkInstructionChange(input: InstructionCheckInput): Promise<InstructionCheck | undefined> {
  const { owner, path, version } = input;
  if (!version || version.unreadable || !version.commit) {
    return { needsPerson: true, reasons: [`The app could not read the new version of ${path}, so it will not take effect.`], lines: [] };
  }
  const accepted = owner.builderInstructions?.blobId;
  // Nothing changes compared with what is in force.
  if (accepted === version.blobId) return undefined;
  // From the app's copy, not the repository: deleting the object must not hide what a change removes.
  const stored = owner.builderInstructions?.content;
  const current = accepted && stored !== undefined && blobId(stored, accepted) === accepted ? stored : undefined;
  const before = current === undefined ? [] : instructionLines(current);
  const after = version.content === undefined ? [] : instructionLines(version.content);
  const added = missingLines(after, before);
  const removed = missingLines(before, after);
  const lines = [...removed.map((line) => `- ${redactText(line)}`), ...added.map((line) => `+ ${redactText(line)}`)];

  const reasons: string[] = [];
  let deliverable = true;
  if (version.content !== undefined) {
    const errors = parseInstructions(version.content).errors;
    if (redactText(version.content) !== version.content) errors.push("It holds text that looks like a secret or an address.");
    if (errors.length) {
      deliverable = false;
      reasons.push(`The file does not follow the format, so it will not take effect: ${errors.slice(0, 5).join(" ")}`);
    }
  }
  if (accepted && current === undefined) {
    deliverable = false;
    reasons.push("The version in force could not be read, so the two cannot be compared and this one will not take effect.");
  }
  if (!accepted && version.blobId) reasons.push("This is the first version of this file.");
  if (removed.length || (accepted && !version.blobId)) reasons.push("It removes or rewords instructions that are in force.");
  else if (!inOrder(before, after)) reasons.push("It moves instructions that are in force.");
  if (added.length && deliverable) {
    const topics = [...new Set([...added.flatMap(ruleLineTopics), ...(await hardStopTopics(added, input))])];
    if (topics.length) reasons.push(`An added line touches: ${topics.join(", ")}.`);
  }
  const needsPerson = reasons.length > 0;
  logger.info("builder instructions checked", { projectId: input.projectId, sessionId: input.sessionId, playbookId: owner.id, needsPerson, added: added.length, removed: removed.length });
  return {
    needsPerson,
    reasons,
    lines,
    ...(deliverable
      ? {
          candidate: {
            ownerId: owner.id,
            path,
            commit: version.commit,
            blobId: version.blobId,
            previousBlobId: accepted,
            needsPerson,
            lines,
            reasons,
            createdAt: new Date().toISOString()
          }
        }
      : {})
  };
}
