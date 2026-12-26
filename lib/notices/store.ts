/**
 * Notices by condition: the app's own keyed notices (raise, still there, over) and playbook reports that join a notice.
 * Nothing here acknowledges, dismisses or deletes a notice, and nothing touches a decision (`changeNotice` refuses both).
 */
import { recordAutopilotEvent } from "@/lib/autonomy/audit";
import { getLogger } from "@/lib/logging/logger";
import { changeNotice, createAttentionItem, listAttentionItems, reopenedNotice, withNoticeEvent } from "@/lib/mock-db";
import { redactText } from "@/lib/playbooks/text";
import type { AttentionItem, AttentionSeverity, AttentionVersion, PlaybookFinding } from "@/lib/types";
import { MAX_ATTENTION_VERSION_CHARS } from "@/lib/types";
import { MAX_REPORTS } from "@/lib/notices/same-condition";

const logger = getLogger("notices");
const HOUR_MS = 60 * 60_000;
export const SEVERITY_RANK: Readonly<Record<AttentionSeverity, number>> = { info: 0, warning: 1, critical: 2 };
/** A notice a person closed stays closed this long while its condition lasts and gets no worse. */
export const QUIET_AFTER_CLOSE_MS = 24 * HOUR_MS;
/** A condition must be over in two tests at least this far apart. */
export const CLEAR_HOLD_MS = 8 * 60_000;
/** The same for a notice that opened again within the last day: a condition that comes and goes keeps one open notice. */
export const FLAPPING_HOLD_MS = 6 * HOUR_MS;
const FLAPPING_WINDOW_MS = 24 * HOUR_MS;
const COUNT_EVERY_MS = HOUR_MS;
const MAX_REPORT_RECOMMENDATION_CHARS = 500;
const MAX_SEEN_RUNS = 20;
export const MAX_USER_ACTION_CHARS = 500;

const cut = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`);

export interface Condition {
  projectId: string;
  key: string;
  severity: AttentionSeverity;
  title: string;
  detail: string;
  recommendation?: string;
  /** What only the user can do. Names a setting, never a value. */
  userAction?: string;
  link?: string;
}

/** The condition is still there: it is not over, and the notice counts it at most once an hour, or with `each` every time. */
export function noteStillThere(itemId: string, now: Date, each = false): void {
  changeNotice(itemId, (item) => {
    if (item.status !== "open") return undefined;
    const due = each || now.getTime() - Date.parse(item.lastSeenAt ?? item.createdAt) >= COUNT_EVERY_MS;
    if (!due && !item.clearSince) return undefined;
    const { clearSince: _clearSince, ...rest } = item;
    return due ? { ...rest, seenCount: (item.seenCount ?? 1) + 1, lastSeenAt: now.toISOString(), updatedAt: now.toISOString() } : rest;
  });
}

/** The newest notice a person closed under one of these keys. */
export function closedByPerson(items: readonly AttentionItem[], keys: readonly string[]): AttentionItem | undefined {
  return items
    .filter((item) => item.key !== undefined && keys.includes(item.key) && (item.status === "acknowledged" || item.status === "dismissed"))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
}

/** The app's own test found the condition: one notice per project and key, whatever its words. */
export function reportCondition(condition: Condition, now: Date, each = false): "raised" | "open" | "quiet" {
  const items = listAttentionItems({ projectIds: [condition.projectId] }).filter((item) => item.key === condition.key && item.kind !== "decision" && !item.membersOnly && !item.sourcePlaybookId);
  const open = items.find((item) => item.status === "open");
  if (open) {
    const same = open.title === condition.title && open.detail === condition.detail && SEVERITY_RANK[open.severity] >= SEVERITY_RANK[condition.severity];
    if (!same) createAttentionItem(condition);
    noteStillThere(open.id, now, each);
    return "open";
  }
  const closed = closedByPerson(items, [condition.key]);
  const quiet =
    closed && !closed.clearedAt && now.getTime() - Date.parse(closed.closed?.at ?? closed.updatedAt) < QUIET_AFTER_CLOSE_MS && SEVERITY_RANK[closed.severity] >= SEVERITY_RANK[condition.severity];
  if (quiet) return "quiet";
  const { item, created } = createAttentionItem({ ...condition, reopenItemId: closed?.id });
  logger.warn("condition noticed", { projectId: condition.projectId, itemId: item.id, key: condition.key, reopened: !created });
  return "raised";
}

/** A test could not tell, or the condition is not clearly over: the two agreeing tests start again. */
export function noteUnsure(itemId: string): void {
  changeNotice(itemId, (item) => {
    if (item.status !== "open" || !item.clearSince) return undefined;
    const { clearSince: _clearSince, ...rest } = item;
    return rest;
  });
}

const flapping = (item: AttentionItem, now: Date) => Boolean(item.events?.some((event) => event.what === "reopened" && now.getTime() - Date.parse(event.at) < FLAPPING_WINDOW_MS));

/**
 * The app's own test shows that the condition is over. An open notice closes once two tests agree (`once`: at once, for
 * a fact that cannot change back), with the reason on the notice and in the audit list. One a person closed only
 * remembers it, so that a return opens it again.
 */
export function noteOver(itemId: string, reason: string, now: Date, once = false): "closed" | "waiting" | "none" {
  let result = "none" as "closed" | "waiting" | "none";
  const at = now.toISOString();
  const changed = changeNotice(itemId, (item) => {
    if (item.status !== "open") return item.key && item.status !== "cleared" && !item.clearedAt ? { ...item, clearedAt: at } : undefined;
    const hold = flapping(item, now) ? FLAPPING_HOLD_MS : CLEAR_HOLD_MS;
    if (!once && !(item.clearSince && now.getTime() - Date.parse(item.clearSince) >= hold)) {
      result = "waiting";
      return item.clearSince ? undefined : { ...item, clearSince: at };
    }
    result = "closed";
    const { clearSince: _clearSince, ...rest } = item;
    return withNoticeEvent({ ...rest, status: "cleared", closed: { at, by: "app", reason }, updatedAt: at }, { at, what: "closed", by: "app", note: reason });
  });
  if (result === "closed" && changed) {
    logger.info("notice closed: its condition is over", { projectId: changed.projectId, itemId, key: changed.key });
    recordAutopilotEvent({ projectId: changed.projectId, ruleId: "notices", kind: "automatic", summary: `Closed the notice "${changed.title}"`, outcome: reason, refs: { itemId } });
  }
  return result;
}

export interface ReportSource {
  runId: string;
  playbookId: string;
  link?: string;
}

/**
 * A playbook's finding joins a notice (the caller has checked that it may): the shown text stays, the finding's own words
 * are kept under it, and a more severe finding raises the notice. A closed notice opens again. A notice holds ten
 * reports; with "skip" one more is counted and its words are not kept here.
 */
export function joinNotice(itemId: string, finding: Pick<PlaybookFinding, "title" | "detail" | "recommendation" | "severity" | "userAction">, source: ReportSource, now: Date, whenFull: "drop_oldest" | "skip" = "drop_oldest"): AttentionItem | undefined {
  const at = now.toISOString();
  const title = cut(redactText(finding.title.trim()), 200);
  const userAction = finding.userAction ? redactText(finding.userAction).slice(0, MAX_USER_ACTION_CHARS) : "";
  const recommendation = [cut(redactText(finding.recommendation), MAX_REPORT_RECOMMENDATION_CHARS), userAction && `Only you can do this: ${userAction}`].filter(Boolean).join(" ");
  const report: AttentionVersion = {
    title,
    detail: cut(redactText(finding.detail), MAX_ATTENTION_VERSION_CHARS - title.length - recommendation.length),
    ...(recommendation ? { recommendation } : {}),
    severity: finding.severity,
    ...(source.link ? { link: source.link } : {}),
    sourceRunId: source.runId,
    date: at
  };
  return changeNotice(itemId, (stored) => {
    let item = stored.status === "open" ? stored : reopenedNotice(stored, stored.severity, source.playbookId, at);
    if (SEVERITY_RANK[finding.severity] > SEVERITY_RANK[item.severity]) {
      item = withNoticeEvent({ ...item, severity: finding.severity, textUpdatedAt: at }, { at, what: "raised", by: source.playbookId, note: `From ${item.severity} to ${finding.severity}, by the report "${title}".` });
    }
    const seen = item.seenRunIds ?? (item.sourceRunId ? [item.sourceRunId] : []);
    const full = whenFull === "skip" && (item.reports?.length ?? 0) >= MAX_REPORTS;
    const known = full || item.reports?.some((entry) => entry.title === report.title && entry.detail === report.detail && entry.severity === report.severity);
    return {
      ...item,
      ...(seen.includes(source.runId) ? {} : { seenCount: (item.seenCount ?? 1) + 1, seenRunIds: [...seen, source.runId].slice(-MAX_SEEN_RUNS) }),
      lastSeenAt: at,
      updatedAt: at,
      ...(!item.userAction && userAction ? { userAction } : {}),
      ...(known ? {} : { reports: [...(item.reports ?? []), report].slice(-MAX_REPORTS) })
    };
  });
}
