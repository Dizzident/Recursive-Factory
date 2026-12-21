import { getPlaybook, getPlaybookVersion, updatePlaybook } from "@/lib/mock-db";
import type { PlaybookValidation } from "@/lib/mock-db";
import { sameConfig, snapshotPlaybook } from "@/lib/playbooks/snapshot";
import type { PlaybookConfigSnapshot } from "@/lib/types";

export { applyChangeToConfig, changedConfigFields, diffConfigs, diffForChange, diffLines, sameConfig, snapshotPlaybook } from "@/lib/playbooks/snapshot";

/**
 * Applies a configuration to a playbook, which records a new version (updatePlaybook does that for every change).
 * Fails without writing anything when the configuration is invalid or identical to the current one.
 */
export function applyPlaybookConfig(
  playbookId: string,
  config: PlaybookConfigSnapshot,
  options: { author: string; note: string }
): PlaybookValidation | undefined {
  const playbook = getPlaybook(playbookId);
  if (!playbook) {
    return undefined;
  }
  if (sameConfig(snapshotPlaybook(playbook), config)) {
    return { ok: false, errors: ["The playbook already has this configuration."] };
  }
  const { id: _id, createdAt: _c, updatedAt: _u, templateKey: _t, projectId: _p, ...editable } = playbook;
  return updatePlaybook(
    playbookId,
    {
      ...editable,
      instructions: config.instructions,
      promptTemplate: config.promptTemplate,
      budget: config.budget,
      trigger: config.trigger,
      model: config.model,
      effort: config.effort,
      collectors: config.collectors,
      windowHours: config.windowHours,
      reviewTargets: config.reviewTargets,
      includeReferenceExample: config.includeReferenceExample
    },
    options
  );
}

/** Restores an earlier version by creating a NEW version with its configuration (history is never rewritten). */
export function restorePlaybookVersion(playbookId: string, versionNumber: number, author: string): PlaybookValidation | undefined {
  const version = getPlaybookVersion(playbookId, versionNumber);
  if (!version) {
    return undefined;
  }
  return applyPlaybookConfig(playbookId, version.config, { author, note: `Restored version ${versionNumber}.` });
}
