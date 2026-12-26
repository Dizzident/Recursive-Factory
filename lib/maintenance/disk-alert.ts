// Raises one attention item per filesystem the app writes to that is nearly full. An item and its key name volumes only
// by the labels `data`, `code` and `logs`, never by a path, mount point or device number.
import { statfsSync, statSync } from "node:fs";

import { getLogDirectory, getLogger, serializeError } from "@/lib/logging/logger";
import { changeNotice, createAttentionItem, getProjectById, getSystemSettings, listAttentionItems } from "@/lib/mock-db";
import { closedByPerson, noteOver, noteStillThere, noteUnsure } from "@/lib/notices/store";
import { TEMPLATE_PROJECT_ID } from "@/lib/playbooks/templates";

const logger = getLogger("maintenance.disk-alert");

export const DISK_ALERT_TITLE = "Disk volume above 85%";
export const DISK_KEY_PREFIX = "disk/";
const WARNING_PERCENT = 85;
const CRITICAL_PERCENT = 95;
const QUIET_AFTER_RESOLVE_MS = 24 * 60 * 60_000;

export type VolumeLabel = "data" | "code" | "logs";
/** Percent used of the volume holding `path`, counted as `df` does (space reserved for root is not free). */
export type DiskUsage = (path: string) => number;

/** The filesystem holding `path`. */
export type DeviceOf = (path: string) => number;

const deviceOf: DeviceOf = (path) => statSync(path).dev;

const diskUsage: DiskUsage = (path) => {
  const stats = statfsSync(path);
  const used = stats.blocks - stats.bfree;
  return used + stats.bavail > 0 ? (100 * used) / (used + stats.bavail) : 0;
};

type Volume = { label: VolumeLabel; path: string };

const RANK = { info: 0, warning: 1, critical: 2 } as const;

/** Whether a stored disk detail (`data: 90% used, code: 90% used`) names the volume. */
const names = (detail: string, label: VolumeLabel) => detail.split(", ").some((part) => part.startsWith(`${label}: `));

/** Volumes on one filesystem together; one whose filesystem cannot be read stays on its own. */
function byFilesystem(volumes: Volume[], device: DeviceOf): Volume[][] {
  const groups = new Map<number | VolumeLabel, Volume[]>();
  for (const volume of volumes) {
    let id: number | VolumeLabel = volume.label;
    try {
      id = device(volume.path);
    } catch (error) {
      logger.warn("filesystem could not be read", { volume: volume.label, error: serializeError(error) });
    }
    groups.set(id, [...(groups.get(id) ?? []), volume]);
  }
  return [...groups.values()];
}

/**
 * Updates the filesystem's open item with the current readings, or raises one unless a person just closed it. A closed
 * item only stops a new one: it never holds back an update of an open one.
 */
function checkFilesystem(group: Volume[], usage: DiskUsage, now: number, readings: Map<VolumeLabel, number>): "raised" | "quiet" {
  const read: Array<{ label: VolumeLabel; percent: number }> = [];
  for (const { label, path } of group) {
    try {
      const percent = usage(path);
      read.push({ label, percent });
      readings.set(label, percent);
    } catch (error) {
      // The error text holds the path: it goes to the server log only, never into the item.
      logger.warn("disk usage could not be read", { volume: label, error: serializeError(error) });
    }
  }
  const full = read.filter((volume) => volume.percent >= WARNING_PERCENT);
  if (!full.length || !getProjectById(TEMPLATE_PROJECT_ID)) {
    return "quiet";
  }

  const severity = full.some((volume) => volume.percent >= CRITICAL_PERCENT) ? "critical" : "warning";
  const detail = full.map((volume) => `${volume.label}: ${Math.floor(volume.percent)}% used`).join(", ");
  // Read again for every filesystem: the one before may have taken over an item from before keys existed.
  const items = listAttentionItems({ projectIds: [TEMPLATE_PROJECT_ID] }).filter(
    (item) => !item.sourcePlaybookId && !item.appNotice && !item.membersOnly && item.kind !== "decision" && item.title === DISK_ALERT_TITLE
  );
  const openItems = items.filter((item) => item.status === "open");
  const keys = group.map((volume) => `${DISK_KEY_PREFIX}${volume.label}`);
  const open =
    openItems.find((item) => item.key !== undefined && keys.includes(item.key)) ??
    openItems.find((item) => !item.key && group.some((volume) => names(item.detail, volume.label)));
  if (open && open.detail === detail && (open.severity === severity || open.severity === "critical")) {
    noteStillThere(open.id, new Date(now));
    return "quiet";
  }
  const closedForThis = (item: (typeof items)[number]) =>
    Boolean(item.acknowledgedByUserId) &&
    !item.clearedAt &&
    now - Date.parse(item.updatedAt) < QUIET_AFTER_RESOLVE_MS &&
    read.every((volume) => names(item.detail, volume.label)) &&
    RANK[item.severity] >= RANK[severity];
  if (!open && items.some(closedForThis)) {
    return "quiet";
  }
  const closed = open ? undefined : closedByPerson(items, keys);
  const { item } = createAttentionItem({
    projectId: TEMPLATE_PROJECT_ID,
    severity,
    title: DISK_ALERT_TITLE,
    detail,
    recommendation: "Free space on the named volume or add capacity. The automatic cleanup removes only node_modules of finished sessions.",
    key: open?.key ?? closed?.key ?? keys[0],
    adoptItemId: open?.id,
    reopenItemId: closed?.id
  });
  noteStillThere(item.id, new Date(now));
  return "raised";
}

/** Notes the notices whose every volume was read just now and is below the warning line; one unread volume keeps them open. */
function noteFreedVolumes(readings: ReadonlyMap<VolumeLabel, number>, now: number): void {
  const labels: VolumeLabel[] = ["data", "code", "logs"];
  for (const item of listAttentionItems({ projectIds: [TEMPLATE_PROJECT_ID] })) {
    if (item.title !== DISK_ALERT_TITLE || item.sourcePlaybookId || item.appNotice || item.membersOnly || item.kind === "decision" || item.status === "cleared") continue;
    const named = labels.filter((label) => names(item.detail, label) || item.key === `${DISK_KEY_PREFIX}${label}`);
    if (!named.length || named.some((label) => (readings.get(label) ?? 100) >= WARNING_PERCENT)) {
      noteUnsure(item.id);
      continue;
    }
    noteOver(item.id, `Below ${WARNING_PERCENT}% again (${named.map((label) => `${label}: ${Math.floor(readings.get(label)!)}% used`).join(", ")}).`, new Date(now));
  }
}

/**
 * After a cleanup: whether the app can still free space by itself. When a pass freed nothing, or could not run, only a
 * person can, and the open disk notices say so (`userActionOf`, lib/notices/user-list.ts).
 */
export function noteCleanup(freed: number): void {
  for (const item of listAttentionItems({ projectIds: [TEMPLATE_PROJECT_ID], status: "open" })) {
    if (!item.key?.startsWith(DISK_KEY_PREFIX) || item.sourcePlaybookId) continue;
    // All it deletes is on the code volume.
    const needsPerson = freed === 0 || !names(item.detail, "code");
    if (Boolean(item.needsPerson) === needsPerson) continue;
    changeNotice(item.id, (current) => ({ ...current, needsPerson }));
  }
}

export function checkDiskUsage(deps: { usage?: DiskUsage; device?: DeviceOf; now?: number } = {}): "raised" | "quiet" {
  const usage = deps.usage ?? diskUsage;
  const settings = getSystemSettings();
  const volumes: Volume[] = [
    { label: "data", path: settings.runtimeDataRoot },
    { label: "code", path: settings.sourceCodeRoot },
    { label: "logs", path: getLogDirectory() }
  ];
  const now = deps.now ?? Date.now();
  const readings = new Map<VolumeLabel, number>();
  const results = byFilesystem(volumes, deps.device ?? deviceOf).map((group) => checkFilesystem(group, usage, now, readings));
  noteFreedVolumes(readings, now);
  return results.includes("raised") ? "raised" : "quiet";
}
