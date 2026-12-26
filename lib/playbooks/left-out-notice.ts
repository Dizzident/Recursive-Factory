/**
 * Tells the members of a project about findings that got no task and that nobody judges: one rated high or critical (or
 * without a readable rating) that has waited two days for a finished review of its owner, and any other whose text the
 * owners are not shown (a person's chat message reached the review that wrote it) before it ends.
 */
import { getLogger, serializeError } from "@/lib/logging/logger";
import { createAttentionItem, getPlaybookRun, listAllProjects } from "@/lib/mock-db";
import { LEFT_OUT_DAYS, markNoticed, mustStay, noticedOn, ownerTasksPerDay, untoldLeftOut } from "@/lib/playbooks/filing-cap";
import type { LeftOutFinding } from "@/lib/playbooks/filing-cap";
import { oneLine } from "@/lib/playbooks/text";
import { MAX_NEW_TASKS } from "@/lib/workflows/owners-review/data";

const logger = getLogger("playbooks.left-out");
const DAY_MS = 24 * 60 * 60_000;
/** Told this long before the end, or, for one that has no end, after this long without a judgement. */
const NOTICE_DAYS = 2;

/** At most one notice a day (UTC) for the project, and one for each finding. It holds no text of a finding. */
export function noteUnjudged(projectId: string, now: Date = new Date()): boolean {
  const day = now.toISOString().slice(0, 10);
  if (noticedOn(projectId, day)) return false;
  const untold = untoldLeftOut(projectId, new Date(now.getTime() + NOTICE_DAYS * DAY_MS), new Date(now.getTime() - NOTICE_DAYS * DAY_MS));
  if (!untold.length) return false;
  const link = (entry: LeftOutFinding) => (getPlaybookRun(entry.runId) ? `/playbooks/${entry.ownerId}?run=${entry.runId}` : `/projects/${projectId}/workflows/${entry.runId}`);
  const count = `${untold.length} finding${untold.length === 1 ? "" : "s"}`;
  const fate = (entry: LeftOutFinding) => (mustStay(entry) ? (entry.personInfluenced ? "it stays listed, but only a person can read it" : "it stays listed until its owner's review has judged it") : `ends on ${new Date(Date.parse(entry.at) + LEFT_OUT_DAYS * DAY_MS).toISOString().slice(0, 10)}`);
  createAttentionItem({
    projectId,
    severity: "warning",
    title: `Owners' findings without a task (${day})`,
    detail: [
      `${count} of the owners' reviews got no task because a limit on the owners' tasks was reached: ${ownerTasksPerDay()} a day, or ${MAX_NEW_TASKS} for one run. No finished review has judged ${untold.length === 1 ? "it" : "them"} since.`,
      ...(untold.some((entry) => entry.personInfluenced) ? ["Where the text is held back, a person's chat message had reached the review, so the owners' later reviews are not shown it and cannot raise it again."] : []),
      "",
      ...untold.map((entry) => `- [${entry.level}] ${oneLine(entry.owner, 80)}, left out on ${(entry.since ?? entry.at).slice(0, 10)}, ${fate(entry)}${entry.personInfluenced ? " (text held back from the owners)" : ""}: ${link(entry)}`)
    ].join("\n"),
    recommendation: "Open the run and read the finding. If it matters, file it as feedback or start a session for it. If an owner has had no finished review for days, look at why on the Playbooks page.",
    link: link(untold[0]),
    membersOnly: true
  });
  markNoticed(projectId, untold, day);
  return true;
}

export function noteUnjudgedFindings(): void {
  for (const project of listAllProjects()) {
    try {
      noteUnjudged(project.id);
    } catch (error) {
      logger.error("telling a project about unjudged findings failed", { projectId: project.id, error: serializeError(error) });
    }
  }
}
