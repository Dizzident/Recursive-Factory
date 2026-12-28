/**
 * What only the user can do, and the lines about notices in the daily digest. The user's list holds only the app's own
 * notices, with the instructions below; what an agent wrote never gets on it and is listed apart.
 */
import { getPlaybook, listAttentionItems, listOpenNotices } from "@/lib/mock-db";
import { DISK_KEY_PREFIX } from "@/lib/maintenance/disk-alert";
import { namesHeldBackWork } from "@/lib/notices/findings";
import { isRollup, rolledUpNotices } from "@/lib/notices/rollup";
import { laterReports } from "@/lib/notices/same-condition";
import { inQuotes, oneLine } from "@/lib/playbooks/text";
import { readState } from "@/lib/team-manager/store";
import type { AttentionItem } from "@/lib/types";

const MAX_LISTED = 10;
const DAY_MS = 24 * 60 * 60_000;

const OLD_KEY = "Or ask the person who looks after the server to give the app back the key it had before.";
/** Fixed text, by the start of the app's key. The notice itself names the setting or the account, never a value. */
const USER_INSTRUCTIONS: ReadonlyArray<readonly [string, string]> = [
  // The field names as the Projects page labels them, so that the person finds them there.
  ["secret/github-app-settings", `On the Projects page, enter the GitHub app settings again (GITHUB_CLIENT_ID, GITHUB_CLIENT_SECRET and the callback URL). ${OLD_KEY}`],
  ["secret/setting-", `Enter the setting named in the notice again. ${OLD_KEY}`],
  ["secret/github-", `Sign in as the account named in the notice and connect GitHub again on the Projects page. ${OLD_KEY}`],
  ["claude/login", "Open the project's page and sign it in to Claude again. If the server gives all projects one login, ask the person who looks after the server to renew it."],
  // Only once the app's own cleanup has nothing left to free (`needsPerson`).
  [DISK_KEY_PREFIX, "On the server, free space on the disk that holds the volumes named in the notice, or make it bigger. The app's own cleanup, which removes the downloaded libraries of sessions finished more than a day ago, freed nothing there in its last run."]
];

/** What the user has to do about this notice, or undefined when it is not one of the app's own that only they can settle. */
export function userActionOf(item: AttentionItem): string | undefined {
  if (item.kind === "decision" || item.appNotice || item.sourcePlaybookId || !item.key) return undefined;
  if (item.key.startsWith(DISK_KEY_PREFIX) && !item.needsPerson) return undefined;
  return USER_INSTRUCTIONS.find(([start]) => item.key!.startsWith(start))?.[1];
}

/** Open notices of the project that only the user can settle, most severe first. */
export function userActionNotices(projectId: string): AttentionItem[] {
  return listOpenNotices(projectId).filter((item) => userActionOf(item) !== undefined);
}

/** Where the inbox shows exactly this notice. */
export const noticeLink = (itemId: string) => `/dashboard?att_q=${itemId}#attention`;

/** The Team Manager's latest hints on notices that are still open: which look alike. The notices are unchanged. */
export function noticeHints(projectId: string): Map<string, { id: string; title: string }> {
  const sorted = readState(projectId).advice?.notices ?? [];
  if (!sorted.length) return new Map();
  const open = new Map(listOpenNotices(projectId).map((item) => [item.id, item]));
  return new Map(
    sorted.flatMap((entry): Array<[string, { id: string; title: string }]> => {
      const other = open.get(entry.sameAs);
      return open.has(entry.noticeId) && other ? [[entry.noticeId, { id: other.id, title: other.title }]] : [];
    })
  );
}

/** Who reported it, for a playbook's own finding. */
export function reportedBy(item: AttentionItem): string | undefined {
  if (!item.sourcePlaybookId || item.appNotice || item.kind === "decision") return undefined;
  return getPlaybook(item.sourcePlaybookId)?.name ?? "a deleted playbook";
}

const more = (count: number) => (count > 0 ? [`- …and ${count} more in the app's inbox`] : []);
const notQuoted = (count: number) => (count > 0 ? [`- ${count} ${count === 1 ? "is" : "are"} not quoted here (for project members only, or about work that is held back): see the inbox.`] : []);

/** For the daily digest. Administrators who are not members read it, so some notices are counted, never quoted. */
export function noticeDigestLines(projectId: string, now: Date): string[] {
  const quotable = (item: AttentionItem) => !item.membersOnly && !namesHeldBackWork(item);
  const open = listOpenNotices(projectId);
  const user = open.filter((item) => userActionOf(item) !== undefined);
  const all = open.filter((item) => reportedBy(item) !== undefined);
  const reported = all.filter((item) => !item.rollupId);
  const rollups = open.filter(isRollup);
  const userShown = user.filter(quotable);
  const reportedShown = reported.filter(quotable);
  const since = new Date(now.getTime() - DAY_MS).toISOString();
  const closed = listAttentionItems({ projectIds: [projectId], status: "cleared" }).filter((item) => (item.closed?.at ?? "") >= since && quotable(item));
  const seen = (item: AttentionItem) => {
    const later = laterReports(item).count;
    return `open since ${item.createdAt.slice(0, 10)}${(item.seenCount ?? 1) > 1 ? `, seen ${item.seenCount} times` : ""}${later ? `, ${later} later ${later === 1 ? "report" : "reports"} in other words` : ""}`;
  };
  return [
    // Always there, so that no other text can stand in for it, and never cut: at most one for each stored setting, connection,
    // login and disk.
    user.length ? `Only you can do these (${user.length} ${user.length === 1 ? "notice" : "notices"} of the app itself):` : "Only you can do these: nothing now.",
    ...userShown.map((item) => `- [${item.severity}] ${oneLine(item.title, 200)} (${seen(item)}). What to do: ${userActionOf(item)} ${noticeLink(item.id)}`),
    ...notQuoted(user.length - userShown.length),
    ...(all.length
      ? [
          `Reported by agents (${all.length} open; an agent wrote these titles and the app has not checked them):`,
          ...reportedShown.slice(0, MAX_LISTED).map((item) => `- [${item.severity}] ${oneLine(reportedBy(item)!, 80)} reported ${inQuotes(item.title, 150)} (${seen(item)}). ${noticeLink(item.id)}`),
          ...more(reportedShown.length - MAX_LISTED),
          ...notQuoted(reported.length - reportedShown.length),
          ...rollups.map((item) => `- [${item.severity}] ${oneLine(item.title, 150)}: ${rolledUpNotices(item).length} more, all open. ${noticeLink(item.id)}`)
        ]
      : []),
    ...(closed.length
      ? ["Notices the app closed in the last 24 hours, because its own check shows the condition is over:", ...closed.slice(0, MAX_LISTED).map((item) => `- ${oneLine(item.title, 150)}. ${oneLine(item.closed!.reason, 200)}`), ...more(closed.length - MAX_LISTED)]
      : [])
  ];
}
