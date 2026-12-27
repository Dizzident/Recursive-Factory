/**
 * Every question the app did not ask a person although something flagged the change: an audit entry and a daily open
 * attention item, so a person can check it later. A change to this file needs a person (`diffHardStopPaths`).
 */
import { createHash } from "node:crypto";

import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { carriedDigestKey, createAttentionItem, listAttentionItems, listAutopilotAudit, readMetadataValue, writeMetadataValue } from "@/lib/mock-db";
import { oneLine, redactText, truncateAtSentence } from "@/lib/playbooks/text";
import type { PlaceVerdict } from "@/lib/types";

const logger = getLogger("autonomy.skipped-questions");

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
export function recordClearedWeakening(input: { projectId: string; sessionId: string; where: "Plan" | "Finished work" | "Merge"; cleared: ReadonlyArray<{ file: string; lines: readonly string[]; reason: string }> }): void {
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

/** A person's acceptance of an earlier commit counted for this one, so the Security owner's escalation did not ask. */
export function recordCarriedAcceptance(input: { projectId: string; sessionId: string; accepted: string; head: string; base: string; expectedTree: string; headTree: string; tests: readonly string[]; renumbered: readonly string[] }): void {
  const { projectId, sessionId, accepted, head, base, expectedTree, headTree } = input;
  const listed = (values: readonly string[]) => (values.length ? values.map((value) => redactText(value)).join(", ") : "none");
  const compared = `Compared commit ${head.slice(0, 12)} with your accepted ${accepted.slice(0, 12)} merged with rf/integration ${base.slice(0, 12)}.`;
  const differences = `Renumbered: ${listed(input.renumbered)}. Changed test files: ${listed(input.tests)}.`;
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

/** The owners settled a change to an approval rule without the project's owner. False when it is not on the list and in the activity record: then it asks. */
export function recordSettledByOwners(input: { projectId: string; sessionId: string; where: "Finished work" | "Merge"; id: string; commit: string; changed: readonly string[]; said: ReadonlyArray<{ ownerName: string; verdicts: readonly PlaceVerdict[] }>; /** Of the effects settled, so that the door to main counts them too. */ fingerprints?: readonly string[]; /** At the merge: its tree and the commit combined (lib/must-ask/spent.ts). */ merge?: { tree: string; combined: string } }): boolean {
  const { projectId, sessionId, where, id, commit } = input;
  const ruleId = "owners_settled_rule";
  const known = () => listAutopilotAudit(projectId, 5000).some((entry) => entry.ruleId === ruleId && entry.refs?.settled === id);
  try {
    // The same work is looked at again when its turn is evaluated anew.
    if (known()) return true;
    const words = { stricter: "only stricter", changes_no_decision: "decides the same", other: "other" } as const;
    const line = (reasons: number) =>
      redactText(
        `- ${where} of ${sessionId}, commit ${commit.slice(0, 12)}. ${input.changed.join(" ")} What each owner said: ${input.said
          .map(({ ownerName, verdicts }) => `${ownerName}: ${verdicts.map(({ place, verdict, reason }) => `${place} ${place.startsWith("no-effect:") && verdict === "changes_no_decision" ? "looked at, no effect" : words[verdict]}${reasons ? ` (${oneLine(reason, reasons)})` : ""}`).join(", ")}`)
          .join("; ")}.`
      );
    const entry = [200, 80, 0].map(line).find((text) => text.length <= MAX_ENTRY_CHARS);
    // A list entry that leaves out a place or an owner is none.
    if (!entry) return false;
    const name = "Changes to approval rules the owners settled";
    noteSkippedQuestion({
      projectId,
      keepAll: true,
      name,
      intro: "Changes to the rules for when you are asked that every owner, Security included, judged as only stricter or as deciding the same, so you were not asked. The owners are models reading code an agent wrote: check any you doubt.",
      entry,
      recommendation: "Compare the named place before and after. If one lets something go on that was stopped before, have it reverted and tell the operator."
    });
    if (!listAttentionItems({ projectIds: [projectId], status: "open" }).some(({ title, detail }) => title.startsWith(`${name} on `) && detail.includes(entry))) return false;
    // What they said and where, so that a later reader can hold the record to the rules of its own day (`settled`, lib/must-ask/spent.ts).
    const verdicts = input.said.every(({ verdicts }) => verdicts.length > 0 && verdicts.every(({ verdict }) => verdict === "stricter")) ? "stricter" : "mixed";
    const places = [...new Set(input.said.flatMap(({ verdicts }) => verdicts.map(({ place }) => place)))].join(",");
    recordAutopilotEvent({ projectId, ruleId, kind: "automatic", summary: `The owners settled a change to an approval rule in the ${where.toLowerCase()} of ${sessionId}`, outcome: entry.slice(2), refs: { sessionId, commit, settled: id, where, verdicts, places, ...(input.fingerprints?.length ? { fingerprints: input.fingerprints.join(",") } : {}), ...(input.merge ?? {}) } });
    return known();
  } catch (error) {
    logger.error("could not list a change the owners settled", { projectId, sessionId, error: serializeError(error) });
    return false;
  }
}

/**
 * The owners settled a loosening that Security judged not exploitable, no owner disagreeing (policy.md section 7; owner,
 * 2026-12-26). Listed on the day's list with what was loosened and Security's reason in its own words, and recorded. True
 * only when both are stored with the whole entry; otherwise nothing counts as settled and a person is asked.
 */
export function recordSettledWeakening(input: { projectId: string; sessionId: string; where: "Finished work" | "Merge"; commit?: string; entries: ReadonlyArray<{ file: string; loosened: string; reason: string }>; agreed: readonly string[] }): boolean {
  const { projectId, sessionId, where } = input;
  const ruleId = "owners_settled_weakening";
  try {
    const at = input.commit ? `, commit ${input.commit.slice(0, 12)}` : "";
    // Not cut here: an entry the list would cut leaves out what was loosened or why, and is then found missing below.
    const each = input.entries.map(({ file, loosened, reason }) => `${file}: loosened: ${oneLine(loosened, Infinity)} Security's reason why it cannot be exploited: "${oneLine(reason, Infinity)}"`);
    const entry = redactText(`- ${where} of ${sessionId}${at}. ${each.join(" ")} No owner disagreed: ${input.agreed.join(", ")} approved.`);
    const settled = createHash("sha256").update(entry).digest("hex").slice(0, 24);
    // The same work is looked at again when its turn is evaluated anew: listed once.
    const known = () => listAutopilotAudit(projectId, 5000).some((recorded) => recorded.ruleId === ruleId && recorded.refs?.settled === settled);
    if (known()) return true;
    const name = "Loosened rules the owners settled";
    noteSkippedQuestion({
      projectId,
      keepAll: true,
      name,
      intro: "Changes that loosen a security rule, which Security judged could not be exploited and no owner disagreed with, so the owners settled them and you were not asked (your rule of 2026-12-26). Security's reason is quoted as it gave it; Security is a model reading text the change itself can write.",
      entry,
      recommendation: "Read each loosening and Security's reason. If one can be exploited after all, have it reverted and tell the operator."
    });
    if (!listAttentionItems({ projectIds: [projectId], status: "open" }).some(({ title, detail }) => title.startsWith(`${name} on `) && detail.includes(entry))) return false;
    recordAutopilotEvent({ projectId, ruleId, kind: "automatic", summary: `The owners settled a loosening Security judged not exploitable in the ${where.toLowerCase()} of ${sessionId}`, outcome: entry.slice(2), refs: { sessionId, settled, ...(input.commit ? { commit: input.commit } : {}), files: input.entries.map(({ file }) => file).join(",").slice(0, 500) } });
    return known();
  } catch (error) {
    logger.error("could not list a loosening the owners settled", { projectId, sessionId, error: serializeError(error) });
    return false;
  }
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
