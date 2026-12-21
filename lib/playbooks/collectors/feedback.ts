import { getInvestigation, getSessionById, listFeedback } from "@/lib/mock-db";
import { capText, oneLine } from "@/lib/playbooks/text";
import type { Feedback } from "@/lib/types";
import { COLLECTOR_MAX_CHARS } from "./types";
import type { CollectorContext } from "./types";

export const MAX_FEEDBACK_ITEMS = 40;

function subjectContext(item: Feedback): string {
  if (item.subjectType === "session") {
    const session = getSessionById(item.subjectId);
    return session ? `session ${session.id} (${session.type}, ${session.status}): ${oneLine(session.initialPrompt, 120)}` : `session ${item.subjectId}`;
  }
  if (item.subjectType === "investigation") {
    const investigation = getInvestigation(item.subjectId);
    return investigation ? `investigation ${investigation.id} (${investigation.status}): ${oneLine(investigation.query, 120)}` : `investigation ${item.subjectId}`;
  }
  if (item.subjectType === "plan") {
    return `plan of session ${item.subjectId}`;
  }
  return `${item.subjectType} ${item.subjectId}`;
}

/**
 * New application-level feedback of the project. Feedback about playbook runs is left for the Playbook Reviewer.
 * Comments were redacted when stored and are redacted again here; they are user text, i.e. data, not instructions.
 */
export function collectFeedback(context: CollectorContext): string {
  const all = listFeedback({ projectId: context.project.id, status: "new" });
  const applicable = all.filter((item) => item.subjectType !== "playbook_run");
  if (!applicable.length) {
    return "There is no new application feedback to triage.";
  }
  const rows = applicable.slice(0, MAX_FEEDBACK_ITEMS).map(
    (item) =>
      `- ${item.id} [${item.rating}] ${item.createdAt.slice(0, 16)} on ${oneLine(item.pagePath, 120)} — ${subjectContext(item)}` +
      `${item.comment ? `\n    comment: ${oneLine(item.comment, 400)}` : ""}`
  );
  if (applicable.length > MAX_FEEDBACK_ITEMS) {
    rows.push(`…and ${applicable.length - MAX_FEEDBACK_ITEMS} more new items omitted.`);
  }
  const left = all.length - applicable.length;
  return capText(
    [`${applicable.length} new feedback items (${left} about playbook runs are left to the Playbook Reviewer):`, ...rows].join("\n"),
    COLLECTOR_MAX_CHARS,
    "feedback"
  );
}
