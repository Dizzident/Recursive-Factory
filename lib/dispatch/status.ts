/** When the dispatcher last looked at a project, when it looks next and why it is waiting (project page). */
import type { ReasonCode } from "@/lib/dispatch/cadence";
import { readMetadataValue, writeMetadataValue } from "@/lib/mock-db";

export interface DispatcherStatus {
  lastCheckAt: string;
  nextCheckAt: string;
  intervalMs: number;
  code: ReasonCode;
  queueDepth: number;
}

const key = (projectId: string) => `dispatch_status:${projectId}`;

export function readDispatcherStatus(projectId: string): DispatcherStatus | undefined {
  try {
    const parsed = JSON.parse(readMetadataValue(key(projectId)) ?? "null") as DispatcherStatus | null;
    return parsed && typeof parsed.nextCheckAt === "string" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function writeDispatcherStatus(projectId: string, status: DispatcherStatus): void {
  writeMetadataValue(key(projectId), JSON.stringify(status));
}
