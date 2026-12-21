import { getPlaybook, getPlaybookRun, listPlaybooks, updatePlaybookRun } from "@/lib/mock-db";
import { GRADE_CRITERIA } from "@/lib/types";
import type { GradeCriterion, PlaybookRun, ReportedRunGrade, RunGrade } from "@/lib/types";

export const GRADE_CRITERION_LABELS: Record<GradeCriterion, string> = {
  groundedness: "Groundedness",
  actionability: "Actionability",
  signalToNoise: "Signal to noise",
  completeness: "Completeness",
  costEfficiency: "Cost efficiency"
};

export const MAX_JUSTIFICATION_CHARS = 300;

function isScore(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 5;
}

export type GradeValidation = { ok: true; value: Omit<RunGrade, "gradedBy" | "gradedAt"> } | { ok: false; errors: string[] };

/** Validates a rubric grade: five whole 1-5 scores, an overall 1-5 and a non-empty one-line justification. */
export function validateGradeInput(input: { scores?: Partial<Record<GradeCriterion, unknown>>; overall?: unknown; justification?: unknown }): GradeValidation {
  const errors: string[] = [];
  const scores = {} as Record<GradeCriterion, number>;
  for (const criterion of GRADE_CRITERIA) {
    const value = input.scores?.[criterion];
    if (isScore(value)) {
      scores[criterion] = value;
    } else {
      errors.push(`${GRADE_CRITERION_LABELS[criterion]} must be a whole number from 1 to 5.`);
    }
  }
  if (!isScore(input.overall)) {
    errors.push("Overall must be a whole number from 1 to 5.");
  }
  const justification = typeof input.justification === "string" ? input.justification.replace(/\s+/g, " ").trim() : "";
  if (!justification) {
    errors.push("A one-line justification is required.");
  }
  if (errors.length) {
    return { ok: false, errors };
  }
  return { ok: true, value: { scores, overall: input.overall as number, justification: justification.slice(0, MAX_JUSTIFICATION_CHARS) } };
}

/** Reads the grade form of the run page. */
export function parseGradeForm(data: FormData): Parameters<typeof validateGradeInput>[0] {
  const scores: Partial<Record<GradeCriterion, number>> = {};
  for (const criterion of GRADE_CRITERIA) {
    const raw = String(data.get(`score_${criterion}`) ?? "").trim();
    scores[criterion] = raw === "" ? Number.NaN : Number(raw);
  }
  const overall = String(data.get("overall") ?? "").trim();
  return { scores, overall: overall === "" ? Number.NaN : Number(overall), justification: String(data.get("justification") ?? "") };
}

const GRADABLE_STATUSES: PlaybookRun["status"][] = ["completed", "failed", "stopped_budget", "stopped_timeout"];

/** Sets or overrides the grade of a run as a human. Returns errors, or the updated run. */
export function setHumanGrade(runId: string, userId: string, input: Parameters<typeof validateGradeInput>[0]): { ok: true; run: PlaybookRun } | { ok: false; errors: string[] } {
  const run = getPlaybookRun(runId);
  if (!run) {
    return { ok: false, errors: ["Run not found."] };
  }
  if (!GRADABLE_STATUSES.includes(run.status)) {
    return { ok: false, errors: ["Only finished runs can be graded."] };
  }
  const validation = validateGradeInput(input);
  if (!validation.ok) {
    return validation;
  }
  const updated = updatePlaybookRun(runId, { grade: { ...validation.value, gradedBy: `user:${userId}`, gradedAt: new Date().toISOString() } });
  return updated ? { ok: true, run: updated } : { ok: false, errors: ["Run not found."] };
}

export interface AppliedGrades {
  applied: number;
  skipped: Array<{ runId: string; reason: string }>;
}

/**
 * Stores the reviewer's grades. Only runs of playbooks the reviewer is allowed to look at, that are finished and
 * not yet graded, are accepted: a grade given by a human (or an earlier review) is never overwritten by a model.
 */
export function applyReviewerGrades(reviewerRun: PlaybookRun, grades: ReportedRunGrade[], allowedPlaybookIds: ReadonlySet<string>): AppliedGrades {
  const result: AppliedGrades = { applied: 0, skipped: [] };
  for (const reported of grades.slice(0, 25)) {
    const run = getPlaybookRun(reported.runId);
    if (!run || run.projectId !== reviewerRun.projectId || !allowedPlaybookIds.has(run.playbookId) || !getPlaybook(run.playbookId)) {
      result.skipped.push({ runId: reported.runId, reason: "not a run this review covers" });
      continue;
    }
    if (!GRADABLE_STATUSES.includes(run.status)) {
      result.skipped.push({ runId: run.id, reason: "run not finished" });
      continue;
    }
    if (run.grade) {
      result.skipped.push({ runId: run.id, reason: "already graded" });
      continue;
    }
    const validation = validateGradeInput(reported);
    if (!validation.ok) {
      result.skipped.push({ runId: run.id, reason: validation.errors.join(" ") });
      continue;
    }
    updatePlaybookRun(run.id, { grade: { ...validation.value, gradedBy: `reviewer:${reviewerRun.id}`, gradedAt: new Date().toISOString() } });
    result.applied += 1;
  }
  return result;
}

/** Playbooks a review run covers, according to the reviewer's target selector (default: every playbook of the project). */
export function reviewTargetsOf(reviewer: { id: string; projectId: string; reviewTargets?: import("@/lib/types").PlaybookReviewTargets }) {
  const targets = reviewer.reviewTargets ?? { mode: "all" as const };
  return listPlaybooks({ projectIds: [reviewer.projectId] }).filter((playbook) => {
    if (targets.mode === "category") return playbook.category === targets.category;
    if (targets.mode === "ids") return targets.ids.includes(playbook.id);
    return true;
  });
}
