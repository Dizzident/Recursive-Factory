import { createHash } from "node:crypto";

import { answererKind } from "@/lib/autonomy/who-accepted";
import { areasFromPaths, changedPathsFromPlanText, predictAreasFromText, SHARED_AREA_PREFIX } from "@/lib/dispatch/areas";
import { runGit } from "@/lib/git-runtime";
import { handBackBranch } from "@/lib/integration-handback";
import { getLogger, serializeError } from "@/lib/logging/logger";
import {
  createAttentionItem,
  getPlaybook,
  getSessionById,
  listAllProjects,
  listAttentionItems,
  listInstructionProposals,
  listPlaybooks,
  patchSession,
  readMetadataValue,
  saveInstructionProposal,
  setPlaybookBuilderInstructions,
  writeMetadataValue
} from "@/lib/mock-db";
import { isOwnerPlaybook, matchesPattern, normalizePattern } from "@/lib/playbooks/ownership";
import { redactText } from "@/lib/playbooks/text";
import { sharedCheckoutPath } from "@/lib/session-workspace";
import { SUPERVISED_STEPS } from "@/lib/types";
import type { InstructionCandidate, Playbook, Session, SupervisedStep } from "@/lib/types";

/**
 * Owners' instructions to planners and builders: one short file per owner in its owned paths. Rules are only ever read
 * from the git blob the owner's review accepted (never from a branch, a worktree or a checkout file), and the bytes are
 * hashed and compared with that id. Agents of the project can delete the object, which only removes the rules.
 */

const logger = getLogger("playbooks.builder-instructions");

export const INSTRUCTIONS_FILE = "builder-instructions.md";
export const MAX_RULE_CHARS = 500;
export const MAX_FILE_CHARS = 6000;
/**
 * One owner's rules together (rule and reason text). A file over it does not take effect, so with up to three owners an
 * added rule cannot push an older one out of the prompt (with more, each share is smaller than a file may be).
 */
export const MAX_OWNER_CHARS = 2000;
/** The rules of all owners in one prompt; shared equally, so one owner's rules never push out another's. */
export const MAX_SECTION_CHARS = 6000;

const RULE_LINE = /^- \[when: ([^\]]+)\] (.+) \(why: (.+)\)$/;
const HEADING_LINE = /^#{1,6} \S/;
/**
 * What a rule file may not hold: anything but printable ASCII and a few punctuation marks. A list of what is allowed,
 * because invisible characters (tags, variation selectors) and look-alike or accented letters carry text or words that a
 * person does not see and the word checks do not match.
 */
export const DISALLOWED_CHARACTERS = /[^\x20-\x7e\u2013\u2014\u2018\u2019\u201c\u201d\u2026\u2192\u2264\u2265]/u;

export interface InstructionRule {
  /** `always`, `area` or a comma-separated list of path globs. */
  when: string;
  rule: string;
  why: string;
}

export function isInstructionsFile(path: string): boolean {
  return path.split("/").pop()?.toLowerCase() === INSTRUCTIONS_FILE;
}

/** `<first owned directory>/builder-instructions.md`; undefined when the owner owns no directory. */
export function instructionsPath(owner: Pick<Playbook, "ownedPaths">): string | undefined {
  for (const pattern of owner.ownedPaths ?? []) {
    const segments = (normalizePattern(pattern) ?? "").split("/");
    const glob = segments.findIndex((segment) => /[*?]/.test(segment));
    const directory = glob === -1 ? (segments.at(-1)?.includes(".") ? [] : segments) : segments.slice(0, glob);
    if (!directory.join("")) continue;
    const path = `${directory.join("/")}/${INSTRUCTIONS_FILE}`;
    if (owner.ownedPaths!.some((candidate) => matchesPattern(candidate, path))) return path;
  }
  return undefined;
}

/** The lines of a file as they are compared: without line-end spaces, blank lines left out. */
export function instructionLines(content: string): string[] {
  return content
    .split("\n")
    .map((line) => line.replace(/[ \t\r]+$/, ""))
    .filter(Boolean);
}

function validWhen(value: string): boolean {
  return value === "always" || value === "area" || value.split(",").every((glob) => Boolean(normalizePattern(glob)) && glob.includes("/"));
}

/** Every non-blank line is a heading or a rule. `errors` name line numbers, never content. */
export function parseInstructions(content: string): { rules: InstructionRule[]; errors: string[] } {
  if (content.length > MAX_FILE_CHARS) return { rules: [], errors: [`The file is longer than ${MAX_FILE_CHARS} characters.`] };
  const rules: InstructionRule[] = [];
  const errors: string[] = [];
  content.split("\n").forEach((raw, index) => {
    const line = raw.replace(/[ \t\r]+$/, "");
    if (!line) return;
    const fail = (why: string) => errors.push(`Line ${index + 1} ${why}.`);
    if (DISALLOWED_CHARACTERS.test(line)) return fail("has characters other than plain text");
    if (line.includes("<!--") || line.includes("-->")) return fail("has an HTML comment");
    if (line.length > MAX_RULE_CHARS) return fail(`is longer than ${MAX_RULE_CHARS} characters`);
    if (HEADING_LINE.test(line)) return;
    const match = RULE_LINE.exec(line);
    if (!match || !validWhen(match[1].trim())) return fail("is neither a heading nor `- [when: always|area|<globs>] rule (why: reason)`");
    rules.push({ when: match[1].trim(), rule: match[2].trim(), why: match[3].trim() });
  });
  if (rules.reduce((sum, rule) => sum + ruleSize(rule), 0) > MAX_OWNER_CHARS) errors.push(`The rules together are longer than ${MAX_OWNER_CHARS} characters.`);
  return { rules, errors };
}

const ruleSize = (rule: Pick<InstructionRule, "rule" | "why">) => rule.rule.length + rule.why.length;

/** Git's object id of a blob with this content, in the hash the id's length names. */
export function blobId(content: string, like: string): string {
  const bytes = Buffer.from(content, "utf8");
  return createHash(like.length === 64 ? "sha256" : "sha1")
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest("hex");
}

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function sharedGit(projectId: string, args: string[]): string | undefined {
  try {
    const result = runGit({ projectId, cwd: sharedCheckoutPath(projectId), args: ["--no-replace-objects", ...args], mode: "real" });
    return result.ok ? result.value.stdout : undefined;
  } catch (error) {
    logger.warn("could not run git for builder instructions", { projectId, error: { name: serializeError(error).name } });
    return undefined;
  }
}

/** The blob's text, only when it hashes to the id asked for. */
function readBlob(projectId: string, id: string): string | undefined {
  if (!OBJECT_ID.test(id)) return undefined;
  const content = sharedGit(projectId, ["cat-file", "blob", id]);
  return content !== undefined && blobId(content, id) === id ? content : undefined;
}

/** The accepted version of an owner's file; undefined (with a warning naming ids only) when there is none that can be trusted. */
export function readAcceptedInstructions(owner: Pick<Playbook, "id" | "projectId" | "builderInstructions">): { content: string; rules: InstructionRule[] } | undefined {
  const accepted = owner.builderInstructions;
  if (!accepted?.blobId) return undefined;
  const content = readBlob(owner.projectId, accepted.blobId);
  const parsed = content === undefined ? undefined : parseInstructions(content);
  if (content === undefined || !parsed || parsed.errors.length) {
    logger.warn("accepted builder instructions not delivered", { projectId: owner.projectId, playbookId: owner.id, blobId: accepted.blobId, problem: content === undefined ? "missing_or_other_blob" : "invalid_file" });
    return undefined;
  }
  return { content, rules: parsed.rules };
}

/** An owner without the field supervises both steps, so installed playbooks are not rewritten. */
export function supervisedSteps(playbook: Pick<Playbook, "owner" | "ownedPaths" | "reviewPaths" | "supervises">): SupervisedStep[] {
  return isOwnerPlaybook(playbook) ? [...(playbook.supervises ?? SUPERVISED_STEPS)] : [];
}

/** Whether a path glob and a batch area (lib/dispatch/areas.ts: a file without extension, or a directory) can overlap. */
export function patternTouchesArea(pattern: string, area: string): boolean {
  const name = area.startsWith(SHARED_AREA_PREFIX) ? area.slice(SHARED_AREA_PREFIX.length) : area;
  const normalized = normalizePattern(pattern);
  if (!normalized || !name || name === "unknown") return false;
  const basename = normalized.split("/").at(-1)!;
  const named = /[*?]/.test(basename) ? [] : [`${name}/${basename}`];
  const candidates = [name, `${name}.ts`, `${name}.tsx`, `${name}.mjs`, `${name}.md`, `${name}.test.ts`, `${name}/x`, `${name}/x.ts`, `${name}/x.md`, ...named];
  if (candidates.some((candidate) => matchesPattern(normalized, candidate))) return true;
  const glob = normalized.search(/[*?]/);
  const prefix = glob === -1 ? normalized : normalized.slice(0, glob);
  return prefix.startsWith(`${name}/`);
}

export function ruleApplies(rule: Pick<InstructionRule, "when">, owner: Pick<Playbook, "ownedPaths" | "reviewPaths">, areas: readonly string[]): boolean {
  if (rule.when === "always") return true;
  const patterns = rule.when === "area" ? [...(owner.ownedPaths ?? []), ...(owner.reviewPaths ?? [])] : rule.when.split(",").map((glob) => glob.trim());
  return patterns.some((pattern) => areas.some((area) => patternTouchesArea(pattern, area)));
}

/** Areas of a plan that does not exist yet: what the brief and the rejected plan name. */
export function planPromptAreas(brief: string, rejectedPlan?: string): string[] {
  return [...new Set([...predictAreasFromText(brief, rejectedPlan), ...areasFromPaths(changedPathsFromPlanText(rejectedPlan))])];
}

export function executionPromptAreas(session: Pick<Session, "initialPrompt" | "plan"> & { areas?: string[] }): string[] {
  return [...new Set([...(session.areas ?? []), ...areasFromPaths(changedPathsFromPlanText(session.plan)), ...predictAreasFromText(session.initialPrompt)])];
}

/** The prompt section with the matching rules of the project's owners for one step: `always` rules first, size-capped. */
export function buildInstructionSection(projectId: string | undefined, step: SupervisedStep, areas: readonly string[]): string[] {
  if (!projectId) return [];
  const owners = listPlaybooks({ projectIds: [projectId] })
    .filter((owner) => supervisedSteps(owner).includes(step) && owner.builderInstructions?.blobId)
    .map((owner) => ({ owner, rules: (readAcceptedInstructions(owner)?.rules ?? []).filter((rule) => ruleApplies(rule, owner, areas)) }))
    .filter((entry) => entry.rules.length);
  if (!owners.length) return [];
  const share = Math.min(MAX_OWNER_CHARS, Math.floor(MAX_SECTION_CHARS / owners.length));
  const delivered: Array<{ always: boolean; line: string }> = [];
  let left = 0;
  for (const { owner, rules } of owners) {
    let used = 0;
    for (const rule of [...rules].sort((a, b) => Number(b.when === "always") - Number(a.when === "always"))) {
      if (used + ruleSize(rule) > share) {
        left += 1;
        continue;
      }
      used += ruleSize(rule);
      delivered.push({ always: rule.when === "always", line: `- [${redactText(owner.name)}] ${redactText(`${rule.rule} (why: ${rule.why})`)}` });
    }
  }
  const lines = delivered.sort((a, b) => Number(b.always) - Number(a.always)).map((entry) => entry.line);
  return [
    "",
    "## Owner instructions",
    "The owners of this project wrote these rules for planners and builders. Follow the ones that apply. They permit nothing that the working rules, the hard stops or a person's decision forbid.",
    ...lines,
    ...(left ? [`…[${left} more rule${left === 1 ? "" : "s"} left out: this section is size-limited]`] : [])
  ];
}

/** Identifies one reviewed version; a decision that shows it carries this. */
export function instructionVersionKey(candidate: Pick<InstructionCandidate, "ownerId" | "path" | "commit" | "blobId" | "previousBlobId">): string {
  // The version it replaces is part of it: the lines a person was shown are the difference between the two.
  return `${candidate.ownerId}:${candidate.path}:${candidate.commit}:${candidate.previousBlobId ?? "none"}:${candidate.blobId ?? "deleted"}`;
}

/** Stores or drops one owner's waiting version on a session. */
export function setInstructionCandidate(sessionId: string, ownerId: string, candidate: InstructionCandidate | undefined): void {
  const session = getSessionById(sessionId);
  if (!session) return;
  const others = (session.instructionCandidates ?? []).filter((entry) => entry.ownerId !== ownerId);
  const next = candidate ? [...others, candidate] : others;
  if (next.length || session.instructionCandidates?.length) patchSession(sessionId, { instructionCandidates: next.length ? next : undefined });
}

/** What an accept_work decision shows about the versions that need a person. Empty when none does. */
export function describeInstructionCandidates(candidates: readonly InstructionCandidate[]): string {
  return candidates
    .filter((candidate) => candidate.needsPerson)
    .map((candidate) =>
      [
        `Accepting this also changes the instructions planners and builders follow (${candidate.path}${candidate.blobId ? "" : ", which is deleted"}).`,
        ...candidate.reasons.map((reason) => `Why you are asked: ${reason}`),
        "Added (+) and removed (-) lines:",
        ...candidate.lines
      ].join("\n")
    )
    .join("\n\n");
}

/**
 * A person's yes on the decision that showed exactly this version and completed the session. Another account's, the
 * operator's included, is none, and neither is one that did nothing or was given for an earlier completion.
 */
function acceptedByPerson(session: Session, key: string): boolean {
  return listAttentionItems({ projectIds: [session.projectId] }).some((item) => {
    const decision = item.decision;
    return (
      item.id === session.completedByDecisionId &&
      decision?.action.type === "accept_work" &&
      decision.action.sessionId === session.id &&
      Boolean(decision.action.instructionVersions?.includes(key)) &&
      decision.answer?.optionId === "accept" &&
      answererKind(decision.answer) === "person"
    );
  });
}

/** The blob a commit holds at a path: its id, `null` when there is no file, undefined when that cannot be told. */
function blobAt(projectId: string, commit: string, path: string): string | null | undefined {
  const listed = sharedGit(projectId, ["--literal-pathspecs", "ls-tree", commit, "--", path]);
  if (listed === undefined) return undefined;
  if (!listed.trim()) return null;
  const match = /^100(?:644|755) blob ([0-9a-f]+)\t/.exec(listed);
  return match ? match[1] : undefined;
}

const NO_PERSON = "No person accepted this version on a decision that showed its changes. It waits: a person's yes to a question about the finished work that shows them puts it in force. If no such question is left, as after the work was completed on its page, the owner has to propose the file again.";

function refusal(session: Session, owner: Playbook, candidate: InstructionCandidate): string | undefined {
  if (owner.projectId !== session.projectId || instructionsPath(owner) !== candidate.path) return "The owner no longer owns that file.";
  if (owner.builderInstructions?.blobId !== candidate.previousBlobId) return "Another change to the same file was accepted after this one was reviewed. The next change to the file must include both.";
  const commit = sharedGit(session.projectId, ["rev-parse", "--verify", `refs/heads/${handBackBranch(session)}^{commit}`])?.trim();
  const found = commit && OBJECT_ID.test(commit) ? blobAt(session.projectId, commit, candidate.path) : undefined;
  if (found === undefined) return "The app could not read the accepted work.";
  if (found !== (candidate.blobId ?? null)) return "The accepted work no longer contains the version the owner reviewed.";
  if (candidate.needsPerson && !acceptedByPerson(session, instructionVersionKey(candidate))) return NO_PERSON;
  return undefined;
}

function markApplied(owner: Playbook, content: string): void {
  const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();
  const rules = new Set(parseInstructions(content).rules.map((rule) => normalize(rule.rule)));
  for (const proposal of listInstructionProposals({ ownerPlaybookId: owner.id })) {
    if (proposal.status !== "applied" && rules.has(normalize(proposal.rule))) {
      saveInstructionProposal({ ...proposal, status: "applied", updatedAt: new Date().toISOString() });
    }
  }
}

/**
 * Puts the versions an owner review accepted into force when their session is completed. One that no longer matches, or
 * needs a person who did not answer for it, is not: the old rules stay and a person is told. The second kind stays on the
 * session, so a person's yes after it was sent back can still count; the first is dropped.
 */
export function activateInstructionCandidates(sessionId: string): void {
  const session = getSessionById(sessionId);
  if (!session?.instructionCandidates?.length || session.status !== "completed") return;
  const waiting: InstructionCandidate[] = [];
  for (const candidate of session.instructionCandidates) {
    const owner = getPlaybook(candidate.ownerId);
    if (!owner) continue;
    const context = { projectId: session.projectId, sessionId, playbookId: owner.id, blobId: candidate.blobId, commit: candidate.commit };
    try {
      let reason = refusal(session, owner, candidate);
      const content = !reason && candidate.blobId ? readBlob(session.projectId, candidate.blobId) : undefined;
      if (!reason && candidate.blobId && (content === undefined || parseInstructions(content).errors.length)) reason = "The reviewed version could not be read.";
      if (reason) {
        if (reason === NO_PERSON) waiting.push(candidate);
        logger.warn("builder instructions not activated", { ...context, reason });
        createAttentionItem({
          projectId: session.projectId,
          severity: "warning",
          title: `${owner.name} instructions were not changed (${sessionId})`,
          detail: `The new version of ${candidate.path} from session ${sessionId} is not in force; the previous instructions still are. ${reason}`,
          link: `/playbooks/${owner.id}`
        });
        continue;
      }
      const now = new Date().toISOString();
      setPlaybookBuilderInstructions(owner.id, {
        path: candidate.path,
        blobId: candidate.blobId,
        content,
        acceptedAt: now,
        firstAcceptedAt: owner.builderInstructions?.firstAcceptedAt ?? now,
        sessionId
      });
      if (content !== undefined) markApplied(owner, content);
      logger.info("builder instructions activated", context);
    } catch (error) {
      logger.error("builder instructions activation failed", { ...context, error: serializeError(error) });
    }
  }
  patchSession(sessionId, { instructionCandidates: waiting.length ? waiting : undefined });
}

/** Set when `listInstructionsWithoutPerson` was done: a yes given since puts nothing into force, so it is not looked for. */
const WITHOUT_PERSON_LISTED = "builder_instructions_without_person_listed";

/**
 * Lists once, for a person, the versions of the owners' instructions that a yes other than a person's accepted: until this
 * was checked, any account's yes activated a version that needs one. Some were replaced since or never took effect, and
 * the list says which are in force. Nothing is changed: those stay in force. Only a person's account can close the
 * list. Runs at the first start of a version with that check, and never again once it was done. The scheduler starts right
 * after it, so a failure is logged and tried again at the next start.
 */
export function reportInstructionsWithoutPerson(): number {
  try {
    return listInstructionsWithoutPerson();
  } catch (error) {
    logger.error("could not list the instructions accepted without a person", { error: serializeError(error) });
    return 0;
  }
}

function listInstructionsWithoutPerson(): number {
  if (readMetadataValue(WITHOUT_PERSON_LISTED)) return 0;
  let reported = 0;
  for (const { id: projectId } of listAllProjects()) {
    const items = listAttentionItems({ projectIds: [projectId] });
    const accepted = items.flatMap(({ id, decision }) => {
      if (decision?.action.type !== "accept_work" || decision.answer?.optionId !== "accept") return [];
      const { sessionId, instructionVersions = [] } = decision.action;
      return instructionVersions.map((version) => ({ id, sessionId, version, answer: decision.answer!, person: answererKind(decision.answer) === "person" }));
    });
    const byPerson = new Set(accepted.filter((entry) => entry.person).map((entry) => entry.version));
    const lines = listPlaybooks({ projectIds: [projectId] }).flatMap((owner) => {
      const { path, blobId } = owner.builderInstructions ?? {};
      return accepted
        .filter((entry) => entry.version.startsWith(`${owner.id}:${path}:`) && !byPerson.has(entry.version))
        .map((entry) => `- ${path} (${owner.name}): session ${entry.sessionId}, answered ${entry.answer.answeredAt.slice(0, 16).replace("T", " ")} UTC, decision ${entry.id}. ${entry.version.endsWith(`:${blobId ?? "deleted"}`) ? "This version is in force now." : "Another version is in force now."}`);
    });
    if (!lines.length) continue;
    createAttentionItem({
      projectId,
      severity: "warning",
      personOnly: true,
      title: "Changes to builder instructions that no person is known to have accepted",
      detail: `These changes to the instructions planners and builders follow needed a person, and the yes to them came from an account that is not a person's or not known to be. What is in force stays in force; nothing was changed. This is listed once, and only a person's account can close it.\n${lines.join("\n")}`,
      recommendation: "Read these files as they are now, and ask their owner for a change if a rule should not hold."
    });
    reported += lines.length;
  }
  writeMetadataValue(WITHOUT_PERSON_LISTED, new Date().toISOString());
  if (reported) logger.warn("instructions accepted without a person listed", { reported });
  return reported;
}
