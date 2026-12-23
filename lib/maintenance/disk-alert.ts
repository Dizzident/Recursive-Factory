// Raises an attention item when a volume the app writes to is nearly full. The item names volumes only by the labels
// `data`, `code` and `logs`, never by a path or mount point.
import { statfsSync } from "node:fs";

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

const diskUsage: DiskUsage = (path) => {
  const stats = statfsSync(path);
  const used = stats.blocks - stats.bfree;
  return used + stats.bavail > 0 ? (100 * used) / (used + stats.bavail) : 0;
};

export function checkDiskUsage(deps: { usage?: DiskUsage; now?: number } = {}): "raised" | "quiet" {
  const usage = deps.usage ?? diskUsage;
  const settings = getSystemSettings();
  const volumes: Array<[VolumeLabel, string]> = [
    ["data", settings.runtimeDataRoot],
    ["code", settings.sourceCodeRoot],
    ["logs", getLogDirectory()]
  ];
  const full: Array<{ label: VolumeLabel; percent: number }> = [];
  for (const [label, path] of volumes) {
    try {
      const percent = usage(path);
      if (percent >= WARNING_PERCENT) full.push({ label, percent });
    } catch (error) {
      // The error text holds the path: it goes to the server log only, never into the item.
      logger.warn("disk usage could not be read", { volume: label, error: serializeError(error) });
    }
  }
  if (!full.length || !getProjectById(TEMPLATE_PROJECT_ID)) {
    return "quiet";
  }

  const severity = full.some((volume) => volume.percent >= CRITICAL_PERCENT) ? "critical" : "warning";
  const detail = full.map((volume) => `${volume.label}: ${Math.floor(volume.percent)}% used`).join(", ");
  const now = deps.now ?? Date.now();
  const items = listAttentionItems({ projectIds: [TEMPLATE_PROJECT_ID] }).filter((item) => !item.sourcePlaybookId && item.title === DISK_ALERT_TITLE);
  const open = items.find((item) => item.status === "open");
  if (open && open.detail === detail && (open.severity === severity || open.severity === "critical")) {
    return "quiet";
  }
  if (!open && items.some((item) => item.acknowledgedByUserId && now - Date.parse(item.updatedAt) < QUIET_AFTER_RESOLVE_MS)) {
    return "quiet";
  }
  createAttentionItem({
    projectId: TEMPLATE_PROJECT_ID,
    severity,
    title: DISK_ALERT_TITLE,
    detail,
    recommendation: "Free space on the named volume or add capacity. The automatic cleanup removes only node_modules of finished sessions."
  });
  return "raised";
}
