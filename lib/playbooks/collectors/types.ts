import type { Playbook, Project } from "@/lib/types";

export interface CollectorContext {
  project: Project;
  playbook: Pick<Playbook, "id" | "windowHours" | "reviewTargets">;
  now: Date;
}

export type CollectorFn = (context: CollectorContext) => Promise<string> | string;

/** Per-collector size cap in characters; the prompt must stay small and predictable. */
export const COLLECTOR_MAX_CHARS = 6000;

/** The review collector carries several playbooks' configuration, runs and grades, so it gets a larger (still fixed) cap. */
export const COLLECTOR_MAX_CHARS_BY_ID: Partial<Record<string, number>> = { playbook_review: 24_000 };
