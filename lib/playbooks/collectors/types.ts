import type { Playbook, Project } from "@/lib/types";

export interface CollectorContext {
  project: Project;
  playbook: Pick<Playbook, "id" | "windowHours">;
  now: Date;
}

export type CollectorFn = (context: CollectorContext) => Promise<string> | string;

/** Per-collector size cap in characters; the prompt must stay small and predictable. */
export const COLLECTOR_MAX_CHARS = 6000;
