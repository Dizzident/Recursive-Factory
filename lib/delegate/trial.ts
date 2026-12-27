/**
 * The delegate's trial: a Claude call that says how it would answer a routine question, kept beside the real answer to
 * measure how often the two agree (docs/decisions/0058-delegate-trial.md). It only proposes. There is no setting,
 * account or code path that lets it answer; that would be a separate decision by the project's owner.
 *
 * This file is the switch and the small hook that other code calls; the work is in shadow.ts, loaded only when it is on.
 */
import { enqueueBackgroundJob } from "@/lib/claude/background-jobs";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { getProjectById, listAllProjects } from "@/lib/mock-db";

const logger = getLogger("delegate.trial");

/** Off unless a person switched it on for this project; anything but `true` counts as off. */
export function isDelegateTrialOn(projectId: string): boolean {
  const project = getProjectById(projectId);
  return project?.status === "active" && project.delegateTrial?.on === true;
}

/**
 * Looks at the project's open questions in the background. Called when a question is raised and every five minutes, so a
 * restart loses nothing. One job makes one call at most, and the next look is a job of its own behind everything else
 * that waits. Never throws: a question is asked whether or not the trial works.
 */
export function offerToDelegate(projectId: string): boolean {
  try {
    if (!isDelegateTrialOn(projectId)) return false;
    return enqueueBackgroundJob(
      `delegate:${projectId}`,
      async () => {
        // The caller may still be writing what the question is about.
        await new Promise((resolve) => setImmediate(resolve));
        const { scanProject } = await import("@/lib/delegate/shadow");
        const { again } = await scanProject(projectId);
        // After this job has ended: until then its key is taken. Another project may have been waiting for its turn.
        if (again) setImmediate(offerToDelegateEverywhere);
      },
      { projectId, priority: -1 }
    );
  } catch (error) {
    logger.warn("could not start the assistant's trial scan", { projectId, error: serializeError(error) });
    return false;
  }
}

/** False also when the projects could not be read: the regular look asks again. */
export function isDelegateTrialOnAnywhere(): boolean {
  return withProjects((projects) => projects.some((project) => isDelegateTrialOn(project.id))) ?? false;
}

/** The five-minute look at every project whose trial is on. Never throws: after a call nothing would catch it. */
export function offerToDelegateEverywhere(): number {
  return withProjects((projects) => projects.filter((project) => offerToDelegate(project.id)).length) ?? 0;
}

function withProjects<T>(read: (projects: ReturnType<typeof listAllProjects>) => T): T | undefined {
  try {
    return read(listAllProjects());
  } catch (error) {
    logger.warn("could not look at the projects for the assistant's trial", { error: serializeError(error) });
    return undefined;
  }
}
