import { getLogger } from "@/lib/logging/logger";
import { getPlaybook, getProjectById, listPlaybookRuns, listPlaybooks, listUsers } from "@/lib/mock-db";
import { canAccessPlaybookProject } from "@/lib/playbooks/access";
import { createOwnerRun, enqueueOwnerRun, executeOwnerRun, MAX_QUESTION_CHARS } from "@/lib/playbooks/owner-run";
import type { OwnerRunDeps } from "@/lib/playbooks/owner-run";
import { isOwnerPlaybook } from "@/lib/playbooks/ownership";
import { redactText } from "@/lib/playbooks/text";
import type { ConsultAnswer, ConsultAsker, Playbook, PlaybookRun } from "@/lib/types";

const logger = getLogger("playbooks.consult");

/** Owner playbooks of a project that own documents (and so can be consulted). Disabled schedules do not matter. */
export function listConsultableOwners(projectId: string): Playbook[] {
  return listPlaybooks({ projectIds: [projectId] }).filter((playbook) => isOwnerPlaybook(playbook) && Boolean(playbook.ownedPaths?.length));
}

export type AskOwnerResult =
  | { ok: true; run: PlaybookRun; answer: ConsultAnswer }
  | { ok: false; reason: "not_found" | "not_owner" | "forbidden" | "empty_question" | "already_queued" | "failed"; message?: string };

type Checked = { error: "not_found" | "not_owner" | "forbidden" | "empty_question" } | { error?: undefined; owner: Playbook; text: string };

function checkRequest(projectId: string, ownerId: string, question: string, asker: ConsultAsker): Checked {
  const owner = getPlaybook(ownerId);
  if (!owner || owner.projectId !== projectId || !getProjectById(projectId)) return { error: "not_found" };
  if (!isOwnerPlaybook(owner) || !owner.ownedPaths?.length) return { error: "not_owner" };
  // Users need access to the project; the dispatcher, planner, other playbooks and the system act inside the app.
  if (asker.type === "user") {
    const user = listUsers().find((candidate) => candidate.id === asker.id);
    if (!user || !canAccessPlaybookProject(user, projectId)) return { error: "forbidden" };
  }
  const text = redactText(question.trim()).slice(0, MAX_QUESTION_CHARS);
  if (!text) return { error: "empty_question" };
  return { owner, text };
}

/**
 * Asks an owner a question and waits for the structured answer (documents read first, then the code, read-only).
 * For the dispatcher, planner and other playbooks; the answer is data, never text to be re-parsed. A proposed change to
 * the owner's documents becomes an owner-approved documentation task: the user is not asked.
 */
export async function askOwner(projectId: string, ownerId: string, question: string, asker: ConsultAsker, deps: OwnerRunDeps = {}): Promise<AskOwnerResult> {
  const checked = checkRequest(projectId, ownerId, question, asker);
  if (checked.error) return { ok: false, reason: checked.error };
  const run = createOwnerRun({ playbookId: checked.owner.id, userId: asker.type === "user" ? asker.id : undefined, record: { kind: "consult", question: checked.text, asker } });
  if (!run) return { ok: false, reason: "failed", message: "The consult could not be recorded." };
  logger.info("consult asked", { projectId, playbookId: checked.owner.id, runId: run.id, asker: asker.type });
  const outcome = await executeOwnerRun(run.id, deps);
  if (!outcome.ok || !outcome.answer) return { ok: false, reason: "failed", message: outcome.ok ? "No answer." : outcome.reason };
  return { ok: true, run: outcome.run, answer: outcome.answer };
}

/** The user-facing variant: records the question and answers in the background; the project page shows the result. */
export function startConsult(projectId: string, ownerId: string, question: string, asker: ConsultAsker, deps: OwnerRunDeps = {}): { ok: true; run: PlaybookRun } | { ok: false; reason: Exclude<AskOwnerResult, { ok: true }>["reason"] } {
  const checked = checkRequest(projectId, ownerId, question, asker);
  if (checked.error) return { ok: false, reason: checked.error };
  const run = createOwnerRun({ playbookId: checked.owner.id, userId: asker.type === "user" ? asker.id : undefined, record: { kind: "consult", question: checked.text, asker } });
  if (!run) return { ok: false, reason: "failed" };
  if (!enqueueOwnerRun(run.id, deps)) return { ok: false, reason: "already_queued" };
  logger.info("consult queued", { projectId, playbookId: checked.owner.id, runId: run.id, asker: asker.type });
  return { ok: true, run };
}

/** Consult runs of a project, newest first (all owners). */
export function listConsults(projectId: string, limit = 20): Array<{ run: PlaybookRun; owner: Playbook }> {
  const owners = listConsultableOwners(projectId);
  return owners
    .flatMap((owner) => listPlaybookRuns(owner.id).filter((run) => run.owner?.kind === "consult").map((run) => ({ run, owner })))
    .sort((a, b) => b.run.createdAt.localeCompare(a.run.createdAt))
    .slice(0, limit);
}

/** Owner decisions (reviews and plan reviews) of a project, newest first. */
export function listOwnerReviews(projectId: string, limit = 20): Array<{ run: PlaybookRun; owner: Playbook }> {
  return listPlaybooks({ projectIds: [projectId] })
    .filter((playbook) => isOwnerPlaybook(playbook))
    .flatMap((owner) => listPlaybookRuns(owner.id).filter((run) => run.owner?.kind === "review" || run.owner?.kind === "plan_review").map((run) => ({ run, owner })))
    .sort((a, b) => b.run.createdAt.localeCompare(a.run.createdAt))
    .slice(0, limit);
}
