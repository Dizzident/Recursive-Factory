import { createPlaybook, deletePlaybook, setPlaybookEnabled, updatePlaybook } from "@/lib/mock-db";
import type { PlaybookValidation } from "@/lib/mock-db";
import { approveProposal, rejectProposal } from "@/lib/playbooks/proposals";
import type { DecisionResult, ProposalDecider } from "@/lib/playbooks/proposals";
import { syncPlaybookSchedules } from "@/lib/playbooks/schedule";
import { restorePlaybookVersion } from "@/lib/playbooks/versions";
import type { PlaybookInput } from "@/lib/playbooks/validation";

/** Playbook mutations that keep the scheduler in step. UI code and actions go through these. */
export function createPlaybookAndSchedule(input: PlaybookInput, options?: { author?: string }): PlaybookValidation {
  const result = createPlaybook(input, options);
  if (result.ok) {
    syncPlaybookSchedules();
  }
  return result;
}

export function updatePlaybookAndSchedule(
  playbookId: string,
  input: Omit<PlaybookInput, "projectId">,
  options?: { author?: string; note?: string }
): PlaybookValidation | undefined {
  const result = updatePlaybook(playbookId, input, options);
  if (result?.ok) {
    syncPlaybookSchedules();
  }
  return result;
}

export function togglePlaybookAndSchedule(playbookId: string, enabled: boolean) {
  const result = setPlaybookEnabled(playbookId, enabled);
  if (result) {
    syncPlaybookSchedules();
  }
  return result;
}

export function deletePlaybookAndSchedule(playbookId: string): boolean {
  const deleted = deletePlaybook(playbookId);
  if (deleted) {
    syncPlaybookSchedules();
  }
  return deleted;
}

/** Restores an earlier version as a NEW version and re-syncs the schedule. */
export function restoreVersionAndSchedule(playbookId: string, versionNumber: number, userId: string): PlaybookValidation | undefined {
  const result = restorePlaybookVersion(playbookId, versionNumber, userId);
  if (result?.ok) {
    syncPlaybookSchedules();
  }
  return result;
}

/** Approving a proposal applies it as a new version; the schedule may have changed. */
export function approveProposalAndSchedule(proposalId: string, userId: string, decider: ProposalDecider = "automatic"): DecisionResult {
  const result = approveProposal(proposalId, userId, decider);
  if (result.ok) {
    syncPlaybookSchedules();
  }
  return result;
}

export { rejectProposal };
