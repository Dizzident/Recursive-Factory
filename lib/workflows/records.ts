/** The storage the workflow layer uses (kept in lib/mock-db.ts with the other records). */
import { listAllProjects } from "@/lib/mock-db";

export { getWorkflowChangeCounter, getWorkflowRecord, listWorkflowMessages, listWorkflowRecords, putWorkflowRecord } from "@/lib/mock-db";

export function listProjectsForWorkflows(): string[] {
  return listAllProjects().map((project) => project.id);
}
