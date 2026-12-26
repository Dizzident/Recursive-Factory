/**
 * How many notices of one playbook stand on their own in the inbox. The rest stay open and are listed, by severity, title
 * and link, by one notice of the app. Nothing is closed or merged: an older version of the app shows them all again.
 */
import { createHash } from "node:crypto";

import { changeNotice, createAttentionItem, getPlaybook, inTransaction, listAttentionItems, listOpenNotices, ROLLUP_KEY_PREFIX } from "@/lib/mock-db";
import { noteOver, SEVERITY_RANK } from "@/lib/notices/store";
import { oneLine } from "@/lib/playbooks/text";
import type { AttentionItem } from "@/lib/types";

/** As many as one run can raise, so a first run's findings all stand on their own. */
export const OPEN_NOTICES_PER_PLAYBOOK = 10;

const EMPTY = "Nothing is left in it: this playbook's other notices are closed or shown on their own.";
const rollupKey = (playbookId: string) => `${ROLLUP_KEY_PREFIX}${createHash("sha256").update(playbookId).digest("hex").slice(0, 16)}`;
export const isRollup = (item: Pick<AttentionItem, "key">) => Boolean(item.key?.startsWith(ROLLUP_KEY_PREFIX));

/** When it last said something new. A run adds at most as many as have a place, so what is new in it stands on its own before older ones as severe. */
const news = (item: AttentionItem) => item.textUpdatedAt ?? item.createdAt;
const mostSevereFirst = (a: AttentionItem, b: AttentionItem) => SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] || news(b).localeCompare(news(a));
const alwaysOnItsOwn = (item: AttentionItem) => item.severity === "critical" || item.high === true;

/** The notices a rollup lists, most severe first, then those with the latest news. */
export function rolledUpNotices(rollup: AttentionItem): AttentionItem[] {
  return listOpenNotices(rollup.projectId).filter((item) => item.rollupId === rollup.id).sort(mostSevereFirst);
}

/** Critical and high notices always stand on their own and take places first; the most severe of the others get what is left. */
export function rollUpNotices(projectId: string, playbookId: string, now: Date): void {
  inTransaction(() => {
    const open = listOpenNotices(projectId);
    const own = open.filter((item) => item.sourcePlaybookId === playbookId && !item.appNotice && !item.membersOnly);
    const others = own.filter((item) => !alwaysOnItsOwn(item)).sort(mostSevereFirst);
    const rest = others.slice(Math.max(0, OPEN_NOTICES_PER_PLAYBOOK - (own.length - others.length)));
    const key = rollupKey(playbookId);
    let rollup = open.find((item) => item.key === key && !item.sourcePlaybookId);
    if (rest.length) {
      const title = `More notices from ${oneLine(getPlaybook(playbookId)?.name ?? "a deleted playbook", 120)}`;
      const severity = rest[0]!.severity;
      if (!rollup || rollup.title !== title || SEVERITY_RANK[severity] > SEVERITY_RANK[rollup.severity]) {
        rollup = createAttentionItem({
          projectId,
          key,
          severity,
          title,
          detail: `This playbook has more than ${OPEN_NOTICES_PER_PLAYBOOK} open notices. Every critical or high one is shown on its own, and others up to that number. The rest are listed here: each is still open. This notice closes when nothing is left in it.`,
          recommendation: "Open the ones listed, and acknowledge or dismiss each."
        }).item;
      }
    }
    const listed = new Set(rest.map((item) => item.id));
    for (const item of own) {
      const rollupId = listed.has(item.id) ? rollup!.id : undefined;
      if (item.rollupId !== rollupId) changeNotice(item.id, (current) => ({ ...current, rollupId }));
    }
    if (!rest.length && rollup) noteOver(rollup.id, EMPTY, now, true);
  });
}

/** The same for every playbook with open notices, for what changed outside a run. */
export function rollUpAllNotices(now: Date): void {
  const seen = new Set<string>();
  for (const item of listAttentionItems({ status: "open" })) {
    const key = `${item.projectId} ${item.sourcePlaybookId}`;
    if (!item.sourcePlaybookId || seen.has(key)) continue;
    seen.add(key);
    rollUpNotices(item.projectId, item.sourcePlaybookId, now);
  }
  for (const item of listAttentionItems({ status: "open" })) {
    if (isRollup(item) && !rolledUpNotices(item).length) noteOver(item.id, EMPTY, now, true);
  }
}
