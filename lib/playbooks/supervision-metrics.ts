import { answererKind } from "@/lib/autonomy/who-accepted";
import { listAttentionItems, listAutopilotAudit, listPlaybooks, listSessionsForProject } from "@/lib/mock-db";
import { noticeDigestLines } from "@/lib/notices/user-list";
import { supervisedSteps } from "@/lib/playbooks/builder-instructions";

/**
 * How often work has to be corrected, before and after the owners' first accepted instructions. Counted from the app's
 * own records, so it needs no model. A before/after comparison shows no cause.
 */

const WEEK_MS = 7 * 24 * 60 * 60_000;
/** Higher than any project's audit list: the counts must cover the whole period. */
const ALL_AUDIT_ENTRIES = 1_000_000;

export interface SupervisionCounts {
  sessions: number;
  planRevisions: number;
  sendBacks: number;
  personDecisions: number;
}

export function countSupervision(projectId: string, from: string, to: string): SupervisionCounts {
  const within = (at: string | undefined) => Boolean(at) && at! >= from && at! < to;
  const audit = listAutopilotAudit(projectId, ALL_AUDIT_ENTRIES).filter((entry) => entry.ruleId === "owner_review" && within(entry.createdAt));
  return {
    sessions: listSessionsForProject(projectId).filter((session) => within(session.createdAt)).length,
    planRevisions: audit.filter((entry) => entry.summary.startsWith("Revised the plan of ")).length,
    sendBacks: audit.filter((entry) => entry.summary.startsWith("Sent ") && entry.summary.endsWith("back to the owners' requested changes")).length,
    personDecisions: listAttentionItems({ projectIds: [projectId] }).filter(
      (item) => item.kind === "decision" && answererKind(item.decision?.answer) === "person" && within(item.decision!.answer!.answeredAt)
    ).length
  };
}

function describe(label: string, counts: SupervisionCounts): string {
  const each = (value: number) => (counts.sessions ? ` (${(value / counts.sessions).toFixed(2)} per session)` : "");
  return `- ${label}: ${counts.sessions} sessions; ${counts.planRevisions} plan revisions${each(counts.planRevisions)}, ${counts.sendBacks} finished-work send-backs${each(counts.sendBacks)}, ${counts.personDecisions} person decisions${each(counts.personDecisions)}.`;
}

/**
 * What the orchestrator's daily digest ends with: first what only the user can do and what the app closed, then, for a
 * project with supervising owners, how often work had to be corrected.
 */
export function supervisionDigestLines(projectId: string, now: Date = new Date()): string[] {
  return [...noticeDigestLines(projectId, now), ...correctionDigestLines(projectId, now)];
}

function correctionDigestLines(projectId: string, now: Date): string[] {
  const owners = listPlaybooks({ projectIds: [projectId] }).filter((playbook) => supervisedSteps(playbook).length);
  if (!owners.length) return [];
  const end = new Date(now.getTime() + 1).toISOString();
  const first = owners.flatMap((owner) => owner.builderInstructions?.firstAcceptedAt ?? []).sort()[0];
  const weekAgo = new Date(now.getTime() - WEEK_MS).toISOString();
  return first
    ? [
        `Corrections before and after the owners' first accepted instructions (${first.slice(0, 10)}):`,
        describe("Before", countSupervision(projectId, "", first)),
        describe("Since", countSupervision(projectId, first, end))
      ]
    : [
        "Corrections (no owner instructions are in force yet):",
        describe("7 days before", countSupervision(projectId, new Date(now.getTime() - 2 * WEEK_MS).toISOString(), weekAgo)),
        describe("Last 7 days", countSupervision(projectId, weekAgo, end))
      ];
}
