import { createPlaybook, deletePlaybook, setPlaybookEnabled, updatePlaybook } from "@/lib/mock-db";
import type { PlaybookValidation } from "@/lib/mock-db";
import { syncPlaybookSchedules } from "@/lib/playbooks/schedule";
import type { PlaybookInput } from "@/lib/playbooks/validation";

/** Playbook mutations that keep the scheduler in step. UI code and actions go through these. */
export function createPlaybookAndSchedule(input: PlaybookInput): PlaybookValidation {
  const result = createPlaybook(input);
  if (result.ok) {
    syncPlaybookSchedules();
  }
  return result;
}

export function updatePlaybookAndSchedule(playbookId: string, input: Omit<PlaybookInput, "projectId">): PlaybookValidation | undefined {
  const result = updatePlaybook(playbookId, input);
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
