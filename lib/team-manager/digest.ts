/** The "Team Manager" section of the Daily Orchestrator's digest: what was stuck, what was done, what needs a person. */
import { getAttentionItem, getImprovementTask, listPlaybooks } from "@/lib/mock-db";
import { TEAM_MANAGER_KEYS } from "@/lib/team-manager/gates";
import { capText, inQuotes, oneLine } from "@/lib/playbooks/text";
import { namesHeldBackWork } from "@/lib/notices/findings";
import { noticeHints } from "@/lib/notices/user-list";
import type { Finding } from "@/lib/team-manager/detect";
import { readState } from "@/lib/team-manager/store";
import type { PolicyProposalRecord } from "@/lib/team-manager/store";

const MAX_LINES_PER_PART = 8;
const MAX_DIGEST_CHARS = 4000;

export type ProposalState = "open" | "accepted" | "rejected" | "removed";

/** A proposal is tracked until its task is decided. */
export function proposalState(proposal: Pick<PolicyProposalRecord, "taskId">): ProposalState {
  const task = getImprovementTask(proposal.taskId);
  if (!task) return "removed";
  return task.status === "deployed" ? "accepted" : task.status === "rejected" ? "rejected" : "open";
}

const part = (heading: string, lines: string[]) => {
  if (!lines.length) return [];
  const more = lines.length - MAX_LINES_PER_PART;
  return [heading, ...lines.slice(0, MAX_LINES_PER_PART), ...(more > 0 ? [`- …and ${more} more`] : [])];
};

/** None for a project without an enabled Team Manager, or before its first run. */
export function teamManagerDigestLines(projectId: string, now: Date = new Date()): string[] {
  if (!listPlaybooks({ projectIds: [projectId] }).some((playbook) => playbook.enabled && TEAM_MANAGER_KEYS.has(playbook.templateKey ?? ""))) return [];
  const state = readState(projectId);
  if (!state.updatedAt) return [];
  const since = new Date(now.getTime() - 24 * 60 * 60_000).toISOString();
  const done = state.actions.filter((action) => action.at >= since);
  // Left to the app only when this run did what the finding itself asks for: any other or earlier action may not have helped.
  const handled = (finding: Finding) => state.actions.some((action) => action.at === state.updatedAt && action.operation === finding.operation && action.targetId === finding.targetId);
  // What a model wrote stands in quotation marks, so it cannot pass for the app's own words.
  const causeOf = (finding: Finding) => {
    const guess = state.advice?.causes.find((entry) => entry.findingId === finding.id)?.cause;
    return guess ? `A model thinks: ${inQuotes(guess, 250)}` : finding.cause;
  };
  const open = state.policy.filter((proposal) => proposalState(proposal) === "open");
  const lines = [
    `Team Manager (as of ${state.updatedAt.slice(0, 16).replace("T", " ")} UTC):`,
    ...(state.findings.length
      ? part(`Stuck (${state.findings.length}):`, state.findings.map((finding) => `- ${finding.title}. ${causeOf(finding)}`))
      : ["Nothing is stuck."]),
    ...part("Done in the last 24 hours:", done.map((action) => `- ${action.summary}`)),
    ...part("Needs a person:", [
      ...state.findings.filter((finding) => !handled(finding)).map((finding) => `- ${finding.title}. Recommendation: ${finding.recommendation}`),
      ...open.map((proposal) => `- ${proposal.title} (${proposal.taskId}). Recommendation: the ${proposal.area} owner decides it.`),
      ...state.duplicates.map((note) => `- ${note.taskIds.join(", ")} look like the same work. Recommendation: close all but one (${note.reason ? `a model thinks: ${inQuotes(note.reason, 200)}` : "same text"}).`)
    ]),
    ...part(
      "Open notices that look alike to a model (a hint; none was changed):",
      [...noticeHints(projectId)].flatMap(([id, other]) => {
        const notices = [getAttentionItem(id), getAttentionItem(other.id)];
        // This digest is also read by administrators who are not members.
        return notices.some((notice) => !notice || notice.membersOnly || namesHeldBackWork(notice)) ? [] : [`- ${inQuotes(notices[0]!.title, 150)} (${id}) and ${inQuotes(other.title, 150)} (${other.id})`];
      })
    )
  ];
  return capText(lines.map((line) => oneLine(line, 400)).join("\n"), MAX_DIGEST_CHARS, "Team Manager section").split("\n");
}
