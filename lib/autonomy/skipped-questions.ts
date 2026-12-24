/**
 * Every question the app did not ask a person although something flagged the change: an audit entry and a daily open
 * attention item, so a person can check it later. A change to this file needs a person (`diffHardStopPaths`).
 */
import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { createAttentionItem, listAttentionItems } from "@/lib/mock-db";
import { oneLine, redactText, truncateAtSentence } from "@/lib/playbooks/text";

const MAX_ENTRY_CHARS = 1500;
const MAX_DETAIL_CHARS = 12_000;

/** One open item per project, day and `name`; the newest entries are kept. */
export function noteSkippedQuestion(input: { projectId: string; name: string; intro: string; entry: string; recommendation: string }): void {
  const title = `${input.name} on ${new Date().toISOString().slice(0, 10)}`;
  const open = listAttentionItems({ projectIds: [input.projectId], status: "open" }).find((item) => !item.sourcePlaybookId && item.title === title);
  const detail = `${open?.detail ?? input.intro}\n${truncateAtSentence(input.entry, MAX_ENTRY_CHARS)}`;
  createAttentionItem({
    projectId: input.projectId,
    severity: "info",
    title,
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
