/**
 * Tells the members of a project when a finding that got no task ends without any review having read it: its text is held
 * back from the owners (a person's chat message reached the review that wrote it), so only a person can say if it matters.
 */
import { getLogger, serializeError } from "@/lib/logging/logger";
import { createAttentionItem, listAllProjects } from "@/lib/mock-db";
import { LEFT_OUT_DAYS, markNoticed, noticedOn, unreadEnding } from "@/lib/playbooks/filing-cap";
import { oneLine } from "@/lib/playbooks/text";

const logger = getLogger("playbooks.left-out");
const DAY_MS = 24 * 60 * 60_000;
/** Told this long before the end. */
const NOTICE_DAYS = 2;

/** At most one notice a day (UTC) for the project, and one for each finding. It holds no text of a finding. */
export function noteUnreadEnding(projectId: string, now: Date = new Date()): boolean {
  const day = now.toISOString().slice(0, 10);
  if (noticedOn(projectId, day)) return false;
  const ending = unreadEnding(projectId, new Date(now.getTime() + NOTICE_DAYS * DAY_MS));
  if (!ending.length) return false;
  const href = (runId: string) => `/projects/${projectId}/workflows/${runId}`;
  const count = `${ending.length} finding${ending.length === 1 ? "" : "s"}`;
  createAttentionItem({
    projectId,
    severity: "warning",
    title: `Owners' findings that end unread (${day})`,
    detail: [
      `${count} of the owners' reviews got no task because a daily limit was reached. A person's chat message had reached the review, so the owners' later reviews are not shown the text and cannot raise it again.`,
      "",
      ...ending.map((entry) => `- [${entry.level}] ${oneLine(entry.owner, 80)}, left out on ${entry.at.slice(0, 10)}, ends on ${new Date(Date.parse(entry.at) + LEFT_OUT_DAYS * DAY_MS).toISOString().slice(0, 10)}: ${href(entry.runId)}`)
    ].join("\n"),
    recommendation: "Open the run and read the finding. If it still matters, file it as feedback or start a session for it. Otherwise do nothing: it ends by itself.",
    link: href(ending[0].runId),
    membersOnly: true
  });
  markNoticed(projectId, ending, day);
  return true;
}

export function noteUnreadFindings(): void {
  for (const project of listAllProjects()) {
    try {
      noteUnreadEnding(project.id);
    } catch (error) {
      logger.error("telling a project about unread findings failed", { projectId: project.id, error: serializeError(error) });
    }
  }
}
