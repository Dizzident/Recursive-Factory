import type { Playbook, Project } from "@/lib/types";

export interface CollectorContext {
  project: Project;
  playbook: Pick<Playbook, "id" | "windowHours" | "reviewTargets"> & Partial<Pick<Playbook, "ownedPaths" | "reviewPaths" | "builderInstructions">>;
  now: Date;
  /** Set when a workflow step started the run: collectors about "other runs" keep to that workflow run. */
  cycle?: { runId: string };
  /** Called by a collector that returns a note instead of data because it could read nothing. */
  markUnavailable?: () => void;
  /** Test seam: the repository to read instead of the project's shared checkout. */
  repoRoot?: string;
  /** Test seam: environment to inspect instead of process.env. */
  env?: Record<string, string | undefined>;
  /** Test seam: runs a command (e.g. npm audit) instead of spawning it. */
  runCommand?: (command: string, args: string[], cwd: string) => Promise<{ code: number; stdout: string; stderr: string }>;
}

export type CollectorFn = (context: CollectorContext) => Promise<string> | string;

/** Per-collector size cap in characters; the prompt must stay small and predictable. */
export const COLLECTOR_MAX_CHARS = 6000;

/** The review collector carries several playbooks' configuration, runs and grades, so it gets a larger (still fixed) cap. */
export const COLLECTOR_MAX_CHARS_BY_ID: Partial<Record<string, number>> = { playbook_review: 24_000, owned_documents: 40_000, quality_signals: 12_000 };
