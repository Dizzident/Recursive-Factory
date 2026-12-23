// What fills the code volume, in total bytes by category, so disk work starts from measured figures. Each project's
// folder and home are walked by a helper running as that project's user (lib/project-files.ts `size`), one at a time.
// The result carries numbers only. The project's agents can falsify, stall or inflate their own figures
// (docs/security/threat-model.md).
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";

import { getLogger, serializeError } from "@/lib/logging/logger";
import { getSystemSettings } from "@/lib/mock-db";
import { FOLDER_SIZE_CATEGORIES, sizeProjectFolders } from "@/lib/project-files";
import type { FolderSizes } from "@/lib/project-files";
import { resolveProjectUnixIdentity } from "@/lib/project-user-runtime";
import { resolveUserHomeRoot } from "@/lib/runtime-paths";

const logger = getLogger("maintenance.code-volume");

export const PROJECT_DEADLINE_MS = 20_000;
export const PROJECT_MAX_ENTRIES = 2_000_000;
export const MEASUREMENT_BUDGET_MS = 90_000;

export interface CodeVolumeOptions {
  projectDeadlineMs?: number;
  maxEntries?: number;
  budgetMs?: number;
  size?: typeof sizeProjectFolders;
}

export interface CodeVolumeUsage {
  totals: FolderSizes;
  /** Projects that have a folder or a home; the three counts below are among them. */
  projects: number;
  partial: number;
  failed: number;
  notReached: number;
  /** Whether homes share the code root's filesystem; `undefined` when either cannot be read. */
  homesOnCodeFilesystem: boolean | undefined;
}

const inFlight = new Map<string, Promise<CodeVolumeUsage>>();

function sameFilesystem(first: string, second: string): boolean | undefined {
  try {
    return statSync(first).dev === statSync(second).dev;
  } catch {
    return undefined;
  }
}

async function measure(projectIds: string[], options: CodeVolumeOptions): Promise<CodeVolumeUsage> {
  const size = options.size ?? sizeProjectFolders;
  const codeRoot = getSystemSettings().sourceCodeRoot;
  const deadline = Date.now() + (options.budgetMs ?? MEASUREMENT_BUDGET_MS);
  const totals = Object.fromEntries(FOLDER_SIZE_CATEGORIES.map((key) => [key, { bytes: 0, partial: false }])) as FolderSizes;
  const usage: CodeVolumeUsage = { totals, projects: 0, partial: 0, failed: 0, notReached: 0, homesOnCodeFilesystem: sameFilesystem(codeRoot, resolveUserHomeRoot()) };
  for (const projectId of projectIds) {
    try {
      // Resolved, not ensured: measuring creates no user and no folder.
      const identity = resolveProjectUnixIdentity(projectId);
      const project = join(codeRoot, projectId);
      if (!existsSync(project) && !existsSync(identity.homeDir)) continue;
      usage.projects += 1;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        usage.notReached += 1;
        continue;
      }
      const sizes = await size(
        identity,
        { project, home: identity.homeDir },
        { deadlineMs: Math.min(options.projectDeadlineMs ?? PROJECT_DEADLINE_MS, remaining), maxEntries: options.maxEntries ?? PROJECT_MAX_ENTRIES }
      );
      for (const key of FOLDER_SIZE_CATEGORIES) {
        totals[key].bytes += sizes[key].bytes;
        totals[key].partial ||= sizes[key].partial;
      }
      if (FOLDER_SIZE_CATEGORIES.some((key) => sizes[key].partial)) usage.partial += 1;
    } catch (error) {
      // A project that could not be resolved was not counted above.
      usage.failed += 1;
      logger.warn("project folders not measured", { projectId, error: serializeError(error) });
    }
  }
  if (usage.failed || usage.notReached) {
    for (const key of FOLDER_SIZE_CATEGORIES) totals[key].partial = true;
  }
  return usage;
}

/** Sums the given projects. Callers asking for the same projects while a measurement runs share it. */
export function measureCodeVolume(projectIds: readonly string[], options: CodeVolumeOptions = {}): Promise<CodeVolumeUsage> {
  const ids = [...new Set(projectIds)].sort();
  const key = JSON.stringify(ids);
  let running = inFlight.get(key);
  if (!running) {
    running = measure(ids, options).finally(() => inFlight.delete(key));
    inFlight.set(key, running);
  }
  return running;
}
