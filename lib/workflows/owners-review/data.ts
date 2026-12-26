/** What an owners' review run keeps in its step states, and how earlier runs are read back. */
import type { JointComment, JointFinding, JointOutput, JointReviewOutput, Stance } from "@/lib/playbooks/joint-review";
import type { FindingLevel, ShownLeftOut } from "@/lib/playbooks/filing-cap";
import { listRuns } from "@/lib/workflows/store";
import { OWNERS_REVIEW } from "@/lib/workflows/templates";
import type { WorkflowRun } from "@/lib/workflows/types";

export { OWNERS_REVIEW };
export const MAX_NEW_TASKS = 8;
export const MAX_PRIORITY_CHANGES = 15;
export const MIN_PARTICIPANTS = 2;

export interface Participant {
  id: string;
  name: string;
  templateKey?: string;
}

/** Only "ok" is taking part: a failed, refused, over-budget or interrupted call is never agreement. */
export interface OwnerResult {
  status: "ok" | "failed" | "refused" | "budget" | "interrupted";
  runId?: string;
  output?: JointOutput;
}

export interface ReviewItem {
  /** "F<n>" for a finding, "C<n>" for a comment on a queued task; assigned by the app. */
  ref: string;
  ownerId: string;
  finding?: JointFinding;
  comment?: JointComment;
}

export interface Objection {
  ref: string;
  ownerId: string;
  reason: string;
}

export interface Discussion {
  objections: Objection[];
  /** Items their author gave up after an objection. */
  conceded: string[];
  /** Other remarks (merge, order, concern), for the chair. */
  remarks: Array<{ ref: string; ownerId: string; stance: Stance; reason: string; mergeWith?: string }>;
}

export interface ReviewData {
  owners?: Participant[];
  personInfluenced?: boolean;
  head?: string;
  slice?: { index: number; total: number };
  reviews?: Record<string, OwnerResult>;
  items?: ReviewItem[];
  /** The left-out findings the owners were shown (lib/playbooks/filing-cap.ts). */
  leftOut?: ShownLeftOut[];
}

export interface DiscussData {
  replies1?: Record<string, OwnerResult>;
  replies2?: Record<string, OwnerResult>;
  discussion?: Discussion;
}

/** A high or critical finding the review ended without a task for, and who dropped it. A limit never does (`createTask` lists those). */
export interface DroppedFinding {
  ref: string;
  level: FindingLevel;
  owner: string;
  /** A clause: "Dropped by the chair, Architect". */
  by: string;
  /** Both left out when a person's message reached the run. */
  title?: string;
  why?: string;
}

export interface ReviewOutcome {
  created: string[];
  changed: Array<{ taskId: string; from: number; to: number }>;
  dropped?: DroppedFinding[];
  /** The ranked list; left out when a person's message reached the run. */
  list?: string[];
}

export interface PrioritiseData {
  chair?: Record<string, OwnerResult>;
  /** Tasks whose priority this run changed: the cap counts these. */
  changed?: ReviewOutcome["changed"];
  disputed?: import("@/lib/workflows/owners-review/apply").Resolved[];
  decisionId?: string;
  outcome?: ReviewOutcome;
}

export const stepData = <T>(run: WorkflowRun, stepId: string): T => (run.states[stepId]?.data ?? {}) as T;
export const reviewData = (run: WorkflowRun) => stepData<ReviewData>(run, "review");
export const discussData = (run: WorkflowRun) => stepData<DiscussData>(run, "discuss");
export const prioritiseData = (run: WorkflowRun) => stepData<PrioritiseData>(run, "prioritise");

export const tookPart = (results: Record<string, OwnerResult> | undefined, ownerId: string) => results?.[ownerId]?.status === "ok";

export const reviewOutput = (data: ReviewData, ownerId: string) => data.reviews?.[ownerId]?.output as JointReviewOutput | undefined;

/** Newest first. */
export function ownersReviewRuns(projectId: string): WorkflowRun[] {
  return listRuns(projectId).filter((run) => run.templateKey === OWNERS_REVIEW);
}

/** Earlier runs in which at least one owner reviewed, newest first. */
export function earlierReviews(run: WorkflowRun): WorkflowRun[] {
  return ownersReviewRuns(run.projectId).filter(
    (entry) => entry.id !== run.id && Object.values(reviewData(entry).reviews ?? {}).some((result) => result.status === "ok")
  );
}
