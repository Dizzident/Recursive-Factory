/** The one list of notices only the user can act on, and the lines about notices in the daily digest. */
import { listAttentionItems } from "@/lib/mock-db";
import { namesHeldBackWork } from "@/lib/notices/findings";
import { oneLine } from "@/lib/playbooks/text";
import { readState } from "@/lib/team-manager/store";
import type { AttentionItem } from "@/lib/types";

const MAX_LISTED = 10;
const DAY_MS = 24 * 60 * 60_000;

const CREDENTIAL = "(?:secrets?|credentials?|passwords?|api[- ]?keys?|private keys?|tokens?(?! (?:usage|use|limits?|counts?|budgets?|spend))|log[- ]?ins?|github connections?|certificates?|encryption[- _]key)";
const TROUBLE =
  "(?:unreadable|cannot be (?:read|decrypted|used)|can(?:not|'t) (?:read|decrypt)|could not (?:read|decrypt)|not (?:readable|decryptable|logged in|signed in)|undecryptable|decrypt\\w* fail\\w*|expired|invalid|revoked|rejected|leaked|exposed|committed|re-?enter|rotate|renew|fail(?:s|ed|ing|ure)?|missing)";
/** A credential and what is wrong with it, near each other. */
const CREDENTIAL_TROUBLE = new RegExp(`\\b${CREDENTIAL}\\b[^\\n]{0,80}\\b${TROUBLE}\\b|\\b${TROUBLE}\\b[^\\n]{0,80}\\b${CREDENTIAL}\\b`, "i");

const FALLBACK = "Open the notice, find the setting it names, and enter or renew it in the app. No agent can do this.";

/** What the user has to do about this notice, or undefined when it is not only theirs. */
export function userActionOf(item: AttentionItem): string | undefined {
  if (item.kind === "decision" || item.appNotice) return undefined;
  if (item.userAction) return item.userAction;
  const text = `${item.title}\n${item.detail}`.replace(/_/g, " ");
  return CREDENTIAL_TROUBLE.test(text) ? item.recommendation?.trim() || FALLBACK : undefined;
}

/** Open notices of the project that only the user can act on, most severe first. */
export function userActionNotices(projectId: string): AttentionItem[] {
  return listAttentionItems({ projectIds: [projectId], status: "open" }).filter((item) => userActionOf(item) !== undefined);
}

export interface NoticeHint {
  /** An open notice the Team Manager thinks is about the same condition. */
  sameAs?: { id: string; title: string };
  nextStep?: string;
}

/** The Team Manager's latest sorting of notices that are still open. Suggestions only: the notices are unchanged. */
export function noticeHints(projectId: string): Map<string, NoticeHint> {
  const sorted = readState(projectId).advice?.notices ?? [];
  if (!sorted.length) return new Map();
  const open = new Map(listAttentionItems({ projectIds: [projectId], status: "open" }).filter((item) => item.kind !== "decision").map((item) => [item.id, item]));
  return new Map(
    sorted.flatMap((entry): Array<[string, NoticeHint]> => {
      const other = entry.sameAs ? open.get(entry.sameAs) : undefined;
      if (!open.has(entry.noticeId) || (!other && !entry.nextStep)) return [];
      return [[entry.noticeId, { ...(other ? { sameAs: { id: other.id, title: other.title } } : {}), ...(entry.nextStep ? { nextStep: entry.nextStep } : {}) }]];
    })
  );
}

const more = (count: number) => (count > 0 ? [`- …and ${count} more in the app's inbox`] : []);

/** For the daily digest. Members-only notices and held-back work are counted, never quoted: administrators who are not members read it. */
export function noticeDigestLines(projectId: string, now: Date): string[] {
  const user = userActionNotices(projectId);
  const quotable = (item: AttentionItem) => !item.membersOnly && !namesHeldBackWork(item);
  const shown = user.filter(quotable);
  const hidden = user.length - shown.length;
  const hints = noticeHints(projectId);
  const since = new Date(now.getTime() - DAY_MS).toISOString();
  const closed = listAttentionItems({ projectIds: [projectId], status: "cleared" }).filter((item) => quotable(item) && (item.closed?.at ?? "") >= since);
  const line = (item: AttentionItem) => {
    const same = hints.get(item.id)?.sameAs?.id;
    const seen = (item.seenCount ?? 1) > 1 ? `, seen ${item.seenCount} times` : "";
    return `- [${item.severity}] ${oneLine(item.title, 150)} (${item.id}, open since ${item.createdAt.slice(0, 10)}${seen}). What to do: ${oneLine(userActionOf(item)!, 300)}${same ? ` The Team Manager thinks it is the same as ${same}.` : ""}`;
  };
  return [
    ...(user.length ? [`Only you can do these (${user.length} ${user.length === 1 ? "notice" : "notices"}):`, ...shown.slice(0, MAX_LISTED).map(line), ...more(shown.length - MAX_LISTED)] : []),
    ...(hidden ? [`- ${hidden} of them ${hidden === 1 ? "is" : "are"} for project members only and not quoted here: see the inbox.`] : []),
    ...(closed.length ? ["Notices the app closed in the last 24 hours, because its own check shows the condition is over:", ...closed.slice(0, MAX_LISTED).map((item) => `- ${oneLine(item.title, 150)}. ${oneLine(item.closed!.reason, 200)}`), ...more(closed.length - MAX_LISTED)] : [])
  ];
}
