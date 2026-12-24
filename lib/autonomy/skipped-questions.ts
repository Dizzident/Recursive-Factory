/**
 * Every question the app did not ask a person although something flagged the change: an audit entry and a daily open
 * attention item, so a person can check it later. A change to this file needs a person (`diffHardStopPaths`).
 */
import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { carriedDigestKey, createAttentionItem, listAttentionItems, listAutopilotAudit, readMetadataValue, writeMetadataValue } from "@/lib/mock-db";
import { oneLine, redactText, truncateAtSentence } from "@/lib/playbooks/text";

const MAX_ENTRY_CHARS = 1500;
const MAX_DETAIL_CHARS = 12_000;

/**
 * One open item per project, day and `name`. When it is full the oldest text is cut; with `keepAll`, it is left as it is
 * and another item is started, so no entry is dropped.
 */
export function noteSkippedQuestion(input: { projectId: string; name: string; intro: string; entry: string; recommendation: string; keepAll?: boolean }): void {
  const day = `${input.name} on ${new Date().toISOString().slice(0, 10)}`;
  const titled = (part: number) => (part > 1 ? `${day} (${part})` : day);
  const items = listAttentionItems({ projectIds: [input.projectId], status: "open" }).filter((item) => !item.sourcePlaybookId);
  let part = 1;
  while (items.some((item) => item.title === titled(part + 1))) part += 1;
  let open = items.find((item) => item.title === titled(part));
  const entry = truncateAtSentence(input.entry, MAX_ENTRY_CHARS);
  if (input.keepAll && open && `${open.detail}\n${entry}`.length > MAX_DETAIL_CHARS) {
    part += 1;
    open = undefined;
  }
  const detail = `${open?.detail ?? input.intro}\n${entry}`;
  createAttentionItem({
    projectId: input.projectId,
    severity: "info",
    title: titled(part),
    detail: detail.length > MAX_DETAIL_CHARS ? `…[earlier entries omitted]\n${detail.slice(-MAX_DETAIL_CHARS)}` : detail,
    recommendation: input.recommendation,
    link: `/projects/${input.projectId}/autonomy`
  });
}

/** Security judged flagged lines of security documents as not weakening, so the word match did not ask a person. */
export function recordClearedWeakening(input: { projectId: string; sessionId: string; where: "Plan" | "Finished work"; cleared: ReadonlyArray<{ file: string; lines: readonly string[]; reason: string }> }): void {
  const { projectId, sessionId, where, cleared } = input;
  if (!cleared.length) return;
  // Redacted before every cut, so a cut cannot leave half a secret that no pattern recognises.
  const said = cleared.map(({ file, lines, reason }) => {
    const shown = lines.slice(0, 3).map((line) => `"${oneLine(redactText(line), 160)}"`).join(", ");
    return `${redactText(file)}: ${shown}${lines.length > 3 ? ` and ${lines.length - 3} more` : ""}. Security: ${oneLine(redactText(reason), 300)}`;
  });
  recordAutopilotEvent({
    projectId,
    ruleId: "owner_cleared_weakening",
    kind: "automatic",
    summary: `Security cleared a weakening flag on the ${where.toLowerCase()} of ${sessionId}`,
    outcome: said.join(" | "),
    refs: { sessionId, files: cleared.map((entry) => entry.file).join(",").slice(0, 500) }
  });
  noteSkippedQuestion({
    projectId,
    name: "Weakening flags Security cleared",
    intro: "Changes to security documents whose words suggested a weakening, which Security judged not to be one, so that flag alone did not ask you. Security is a model reading text the change itself can write: check any you doubt.",
    entry: `- ${where} of ${sessionId}: ${said.join("; ")}`,
    recommendation: "Read the flagged lines. If one does weaken a rule, have it reverted and tell the operator."
  });
}

/** A person's acceptance of an earlier commit counted for this one, so neither the owners' concern nor a protected file asked. */
export function recordCarriedAcceptance(input: { projectId: string; sessionId: string; accepted: string; head: string; base: string; expectedTree: string; headTree: string; tests: readonly string[]; renumbered: readonly string[]; askedFor?: readonly string[] }): void {
  const { projectId, sessionId, accepted, head, base, expectedTree, headTree } = input;
  const listed = (values: readonly string[]) => (values.length ? values.map((value) => redactText(value)).join(", ") : "none");
  const compared = `Compared commit ${head.slice(0, 12)} with your accepted ${accepted.slice(0, 12)} merged with rf/integration ${base.slice(0, 12)}.`;
  const owners = (input.askedFor ?? []).map((said) => oneLine(redactText(said), 300));
  const differences = `${owners.length ? `Owners who asked for a person on this commit: ${owners.join(" | ")} ` : ""}Renumbered: ${listed(input.renumbered)}. Changed test files: ${listed(input.tests)}.`;
  recordAutopilotEvent({
    projectId,
    ruleId: "carried_acceptance",
    kind: "automatic",
    summary: `Carried your acceptance of ${accepted.slice(0, 12)} over to ${head.slice(0, 12)} for ${sessionId}`,
    outcome: `${compared} ${differences}`,
    refs: { sessionId, accepted, head, base, expectedTree, headTree }
  });
  noteSkippedQuestion({
    projectId,
    keepAll: true,
    name: "Acceptances carried forward",
    intro: "Finished work that was not put to you again because it is what you accepted earlier, apart from merges of rf/integration, tests and the session's own renumbering, and Security found nothing newly weakened.",
    entry: `- ${sessionId}: ${compared} ${differences}`,
    recommendation: "Compare the two commits if you doubt one; stop or revert the work and tell the operator if it should have asked."
  });
}

interface DigestMark {
  day: string;
  from: string;
  to: string;
}

function digestMark(projectId: string): DigestMark | undefined {
  try {
    return JSON.parse(readMetadataValue(carriedDigestKey(projectId)) ?? "null") ?? undefined;
  } catch {
    return undefined;
  }
}

/** Where this digest starts: after the last day's digest. A later run of one day replaces its item, so it lists them again. */
const digestFrom = (mark: DigestMark | undefined, now: Date) => (mark?.day === now.toISOString().slice(0, 10) ? mark.from : (mark?.to ?? ""));

export function carriedAcceptanceDigestLines(projectId: string, now: Date = new Date()): string[] {
  const from = digestFrom(digestMark(projectId), now);
  const entries = listAutopilotAudit(projectId, 5000).filter((entry) => entry.ruleId === "carried_acceptance" && entry.createdAt > from && entry.createdAt <= now.toISOString());
  if (!entries.length) return [];
  return ["Acceptances carried forward:", ...entries.map((entry) => `- ${entry.summary}`)];
}

/** Called only once a digest that lists them has been written. */
export function markCarriedAcceptancesListed(projectId: string, now: Date = new Date()): void {
  const from = digestFrom(digestMark(projectId), now);
  writeMetadataValue(carriedDigestKey(projectId), JSON.stringify({ day: now.toISOString().slice(0, 10), from, to: now.toISOString() } satisfies DigestMark));
}
