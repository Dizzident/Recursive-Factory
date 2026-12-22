import { randomBytes } from "node:crypto";

import { getWorkflowRecord, listProjectsForWorkflows, listWorkflowRecords, putWorkflowRecord } from "@/lib/workflows/records";
import { workflowTemplate, WORKFLOW_TEMPLATES } from "@/lib/workflows/templates";
import { validateDefinition } from "@/lib/workflows/validate";
import type { WorkflowDefinition, WorkflowRun, WorkflowVersion } from "@/lib/workflows/types";

export const definitionId = (projectId: string, templateKey: string) => `wf-${templateKey}-${projectId}`;

export function builtinDefinition(projectId: string, templateKey: string): WorkflowDefinition | undefined {
  const template = workflowTemplate(templateKey);
  if (!template) return undefined;
  const timestamp = new Date().toISOString();
  return { ...structuredClone(template), id: definitionId(projectId, templateKey), projectId, version: 1, createdAt: timestamp, updatedAt: timestamp };
}

/** The project's copy, or the built-in template when the project has none yet. */
export function getDefinition(projectId: string, templateKey: string): WorkflowDefinition | undefined {
  return getWorkflowRecord<WorkflowDefinition>("workflow_definition", definitionId(projectId, templateKey)) ?? builtinDefinition(projectId, templateKey);
}

export function getDefinitionById(id: string): WorkflowDefinition | undefined {
  return getWorkflowRecord<WorkflowDefinition>("workflow_definition", id);
}

export function listDefinitions(projectId: string): WorkflowDefinition[] {
  return WORKFLOW_TEMPLATES.map((template) => getDefinition(projectId, template.templateKey)!);
}

export function listStoredDefinitions(): WorkflowDefinition[] {
  return listWorkflowRecords<WorkflowDefinition>("workflow_definition");
}

function recordVersion(definition: WorkflowDefinition, author: string, note: string): void {
  putWorkflowRecord<WorkflowVersion>("workflow_version", {
    id: `${definition.id}@${definition.version}`,
    workflowId: definition.id,
    projectId: definition.projectId,
    number: definition.version,
    definition,
    author,
    note,
    createdAt: new Date().toISOString()
  });
}

export function listVersions(workflowId: string): WorkflowVersion[] {
  return listWorkflowRecords<WorkflowVersion>("workflow_version")
    .filter((version) => version.workflowId === workflowId)
    .sort((a, b) => b.number - a.number);
}

/**
 * Installs the templates for every project that lacks them. Never overwrites a stored copy. `enabledFor` decides the
 * initial switch (the daily cycle is on only where the Daily Orchestrator already is).
 */
export function installWorkflows(enabledFor: (projectId: string, templateKey: string, templateDefault: boolean) => boolean = (_p, _k, value) => value): number {
  let created = 0;
  for (const projectId of listProjectsForWorkflows()) {
    for (const template of WORKFLOW_TEMPLATES) {
      if (getDefinitionById(definitionId(projectId, template.templateKey))) continue;
      const definition = { ...builtinDefinition(projectId, template.templateKey)!, enabled: enabledFor(projectId, template.templateKey, template.enabled) };
      putWorkflowRecord("workflow_definition", definition);
      recordVersion(definition, "system", "Initial version.");
      created += 1;
    }
  }
  return created;
}

export type SaveDefinitionResult = { ok: true; value: WorkflowDefinition } | { ok: false; errors: string[] };

/** Validates and stores a new version. Policy checks (loosening, roles) belong to the caller. */
export function saveDefinition(definition: WorkflowDefinition, author: string, note: string): SaveDefinitionResult {
  const errors = validateDefinition(definition);
  if (errors.length) return { ok: false, errors };
  const existing = getDefinitionById(definition.id);
  if (!existing) recordVersion(getDefinition(definition.projectId, definition.templateKey)!, "system", "Initial version.");
  const version = (existing?.version ?? 1) + 1;
  const value = { ...definition, version, updatedAt: new Date().toISOString() };
  putWorkflowRecord("workflow_definition", value);
  recordVersion(value, author, note);
  return { ok: true, value };
}

export function getRun(runId: string): WorkflowRun | undefined {
  return getWorkflowRecord<WorkflowRun>("workflow_run", runId);
}

/** Newest first. */
export function listRuns(projectId?: string): WorkflowRun[] {
  return listWorkflowRecords<WorkflowRun>("workflow_run")
    .filter((run) => !projectId || run.projectId === projectId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
}

let runSequence = 0;

export function newRunId(): string {
  runSequence = (runSequence + 1) % 46_656;
  return `wr-${Date.now().toString(36).padStart(9, "0")}${runSequence.toString(36).padStart(3, "0")}${randomBytes(2).toString("hex")}`;
}

export function saveRun(run: WorkflowRun): WorkflowRun {
  return putWorkflowRecord("workflow_run", { ...run, updatedAt: new Date().toISOString() });
}

/** Read, change and write in one synchronous step, so parallel steps of a run never overwrite each other's state. */
export function updateRun(runId: string, change: (run: WorkflowRun) => void): WorkflowRun | undefined {
  const run = getRun(runId);
  if (!run) return undefined;
  change(run);
  return saveRun(run);
}
