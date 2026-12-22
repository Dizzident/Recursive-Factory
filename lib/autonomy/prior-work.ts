/**
 * Whether a queued improvement looks already done: compared with the project's deployed tasks, the ticked entries of its
 * IMPLEMENTATION_PLAN.md and recent commit subjects. It only informs (a verify-first note for the planner and the agent):
 * it never closes, skips or changes a task. Pure; matching is by words and named files or functions, so it can miss a
 * reworded duplicate or flag related work.
 */
import { descriptionOverlap, DUPLICATE_OVERLAP } from "@/lib/autonomy/task-similarity";
import { cleanRepositoryText } from "@/lib/plan-drift";
import { redactText } from "@/lib/playbooks/text";
import type { ImprovementTask, PriorWorkReference } from "@/lib/types";

export const MAX_PRIOR_REFERENCES = 3;
const MAX_EXCERPT_CHARS = 200;
/** Enough for a shared file or function name to count. */
const MODERATE_OVERLAP = 0.4;

type Described = Pick<ImprovementTask, "id" | "description" | "proposedChange">;

export interface PriorWorkSources {
  deployed: readonly Described[];
  planText?: string;
  commits: ReadonlyArray<{ sha: string; subject: string }>;
}

interface Candidate {
  ref: string;
  text: string;
  identifiers: Set<string>;
}

const APP_ID = /^[a-z]+-[0-9a-z-]{1,40}$/i;

/** Ids differ between a task and its earlier twin, and would make the two look unrelated. */
const withoutIds = (text: string) => text.replace(/\b(?:s|it|dec|pr)-[0-9a-z]+\b/gi, " ");

/** File names (by base name) and function, type or value names. */
function identifiers(text: string): Set<string> {
  const files = [...text.matchAll(/[\w.()[\]/-]*\.(?:tsx?|mjs|json|sh|yml)\b/g)].map((match) => match[0].split("/").at(-1)!);
  const names = text.match(/\b(?:[a-z][a-z0-9]*(?:[A-Z][a-z0-9]*)+|(?:[A-Z][a-z0-9]+){2,}|[a-z]+(?:_[a-z0-9]+)+)\b/g) ?? [];
  return new Set([...files.filter((file) => file !== "package.json"), ...names]);
}

function candidates(sources: PriorWorkSources): Candidate[] {
  const candidate = (ref: string, text: string, more = ""): Candidate => ({ ref, text: withoutIds(text), identifiers: identifiers(`${text}\n${more}`) });
  const deployed = sources.deployed.filter((task) => APP_ID.test(task.id)).map((task) => candidate(`task ${task.id}`, task.description, task.proposedChange));
  const ticked = (sources.planText ?? "").split("\n").flatMap((line, index) => {
    const entry = /^\s*- \[x\] (.*)$/.exec(line);
    return entry ? [candidate(`plan line ${index + 1}`, entry[1])] : [];
  });
  const commits = sources.commits.filter((commit) => /^[0-9a-f]{40,64}$/.test(commit.sha)).map((commit) => candidate(`commit ${commit.sha.slice(0, 12)}`, commit.subject));
  return [...deployed, ...ticked, ...commits];
}

/** At most `MAX_PRIOR_REFERENCES` references per queued task, best first. */
export function findPriorWork(queued: readonly Described[], sources: PriorWorkSources): PriorWorkReference[] {
  const earlier = candidates(sources);
  return queued.filter((task) => APP_ID.test(task.id)).flatMap((task) => {
    const description = withoutIds(task.description);
    const proposed = withoutIds(task.proposedChange);
    const named = identifiers(`${task.description}\n${task.proposedChange}`);
    return earlier
      .map((candidate) => {
        const overlap = descriptionOverlap(description, candidate.text);
        const sharesName = [...named].some((name) => candidate.identifiers.has(name));
        const matches = overlap >= DUPLICATE_OVERLAP || (sharesName && Math.max(overlap, descriptionOverlap(proposed, candidate.text)) >= MODERATE_OVERLAP);
        return { candidate, matches, score: overlap + (sharesName ? 1 : 0) };
      })
      .filter((entry) => entry.matches)
      .sort((a, b) => b.score - a.score)
      .slice(0, MAX_PRIOR_REFERENCES)
      .map(({ candidate }) => ({ taskId: task.id, ref: candidate.ref, excerpt: cleanRepositoryText(redactText(candidate.text), MAX_EXCERPT_CHARS) }));
  });
}
