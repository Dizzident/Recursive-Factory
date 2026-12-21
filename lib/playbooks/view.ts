import { nextCronRun } from "@/lib/cron";
import type { Playbook, PlaybookRunStatus } from "@/lib/types";

export const RUN_STATUS_LABELS: Record<PlaybookRunStatus, string> = {
  queued: "Queued",
  running: "Running",
  completed: "Completed",
  failed: "Failed",
  stopped_budget: "Stopped: budget",
  stopped_timeout: "Stopped: time/turn limit"
};

export const RUN_STATUS_STYLES: Record<PlaybookRunStatus, string> = {
  queued: "border border-warning bg-warning/20 text-warning",
  running: "border border-accentAlt bg-accentAlt/20 text-accentAlt",
  completed: "border border-success bg-success/20 text-success",
  failed: "border border-danger bg-danger/20 text-danger",
  stopped_budget: "border border-warning bg-warning/20 text-warning",
  stopped_timeout: "border border-warning bg-warning/20 text-warning"
};

export function formatUsd(value: number | undefined): string {
  return typeof value === "number" ? `$${value.toFixed(value < 1 ? 4 : 2)}` : "—";
}

export function formatTokens(value: number): string {
  return value >= 10_000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

export function describeTrigger(playbook: Pick<Playbook, "trigger">): string {
  return playbook.trigger.kind === "cron" ? `cron ${playbook.trigger.cron} (UTC)` : "manual";
}

/** Next scheduled run of an enabled cron playbook, or undefined. */
export function nextRunOf(playbook: Pick<Playbook, "trigger" | "enabled">, now: Date = new Date()): string | undefined {
  if (!playbook.enabled || playbook.trigger.kind !== "cron" || !playbook.trigger.cron) {
    return undefined;
  }
  try {
    return nextCronRun(playbook.trigger.cron, now).toISOString();
  } catch {
    return undefined;
  }
}

export function formatTimestamp(iso: string | undefined): string {
  return iso ? iso.slice(0, 16).replace("T", " ") + " UTC" : "—";
}
