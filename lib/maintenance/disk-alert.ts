// Raises one attention item per filesystem the app writes to that is nearly full. An item and its key name volumes only
// by the labels `data`, `code` and `logs`, never by a path, mount point or device number.
import { statfsSync, statSync } from "node:fs";

import { getLogDirectory, getLogger, serializeError } from "@/lib/logging/logger";
import { createAttentionItem, getProjectById, getSystemSettings, listAttentionItems } from "@/lib/mock-db";
import { TEMPLATE_PROJECT_ID } from "@/lib/playbooks/templates";

const logger = getLogger("maintenance.disk-alert");

export const DISK_ALERT_TITLE = "Disk volume above 85%";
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

/** Raises or updates the one open item of a filesystem, unless nothing changed or a person just closed it. */
function checkFilesystem(group: Volume[], usage: DiskUsage, now: number): "raised" | "quiet" {
  const read: Array<{ label: VolumeLabel; percent: number }> = [];
  for (const { label, path } of group) {
    try {
      read.push({ label, percent: usage(path) });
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
  const keys = group.map((volume) => `disk/${volume.label}`);
  const open =
    openItems.find((item) => item.key !== undefined && keys.includes(item.key)) ??
    openItems.find((item) => !item.key && group.some((volume) => names(item.detail, volume.label)));
  if (open && open.detail === detail && (open.severity === severity || open.severity === "critical")) {
    return "quiet";
  }
  const closedForThis = (item: (typeof items)[number]) =>
    Boolean(item.acknowledgedByUserId) &&
    now - Date.parse(item.updatedAt) < QUIET_AFTER_RESOLVE_MS &&
    read.every((volume) => names(item.detail, volume.label)) &&
    RANK[item.severity] >= RANK[severity];
  // Also with an open item, if that one was last written before the person closed the other: after two filesystems
  // become one, the item left over must not bring back what was just closed.
  if (items.some((item) => closedForThis(item) && (!open || item.updatedAt >= open.updatedAt))) {
    return "quiet";
  }
  createAttentionItem({
    projectId: TEMPLATE_PROJECT_ID,
    severity,
    title: DISK_ALERT_TITLE,
    detail,
    recommendation: "Free space on the named volume or add capacity. The automatic cleanup removes only node_modules of finished sessions.",
    key: open?.key ?? keys[0],
    adoptItemId: open?.id
  });
  return "raised";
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
  const results = byFilesystem(volumes, deps.device ?? deviceOf).map((group) => checkFilesystem(group, usage, now));
  return results.includes("raised") ? "raised" : "quiet";
}
