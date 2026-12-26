/** The high and critical findings an owners' review ended without a task for: in its result and in the daily digest. */
import { mustBeFiled, readLevel } from "@/lib/playbooks/filing-cap";
import { inQuotes, oneLine, redactText, truncateAtSentence } from "@/lib/playbooks/text";
import type { Playbook } from "@/lib/types";
import type { Resolved } from "@/lib/workflows/owners-review/apply";
import { ownersReviewRuns, prioritiseData } from "@/lib/workflows/owners-review/data";
import type { DroppedFinding, ReviewItem } from "@/lib/workflows/owners-review/data";

/** What the review's own result says. */
export const droppedText = (dropped: readonly DroppedFinding[]): string[] => (dropped.length ? ["High or critical findings that got no task:", ...dropped.map((entry) => droppedLine(entry))] : []);

/** The same for a review that ended before anything was ranked: no owner dropped them, the review did not get to them. */
export function unrankedFindings(items: readonly ReviewItem[], owners: readonly Playbook[], why: string, personInfluenced: boolean): DroppedFinding[] {
  return items.flatMap((item) => {
    const level = readLevel(item.finding?.severity);
    if (!item.finding || !mustBeFiled(level)) return [];
    const owner = owners.find((entry) => entry.id === item.ownerId)?.name ?? item.ownerId;
    return [{ ref: item.ref, level, owner, by: "Not ranked, because the review ended first", ...(personInfluenced ? {} : { title: oneLine(redactText(item.finding.title), 180), why }) }];
  });
}

/** Two days, so a digest that failed loses nothing. */
const SINCE_MS = 48 * 60 * 60_000;
const MAX_LINES = 20;

/** The high and critical findings the list leaves out, with who left each out and why. It changes nothing about that. */
export function droppedFindings(entries: readonly Resolved[], owners: readonly Playbook[], chair: Pick<Playbook, "name">, personInfluenced: boolean): DroppedFinding[] {
  const name = (id: string) => owners.find((owner) => owner.id === id)?.name ?? id;
  return entries.flatMap((entry) => {
    if (entry.action !== "none" || entry.disputed || entry.taskId || !mustBeFiled(readLevel(entry.severity))) return [];
    const objections = entry.objections.filter((objection) => entry.droppedBy === "author" || objection.ownerId === entry.droppedBy);
    const against = objections.map((objection) => `${name(objection.ownerId)}: ${objection.reason}`).join(" ");
    const [by, why] =
      entry.droppedBy === "author"
        ? [`Withdrawn by its author, ${name(entry.ownerId)}, after an objection`, against]
        : entry.droppedBy
          ? [`Dropped on the objection of ${name(entry.droppedBy)}, which owns the area`, objections.map((objection) => objection.reason).join(" ")]
          : [`Dropped by the chair, ${chair.name}`, entry.chairReason ?? "it left the finding out of its ranking and gave no reason"];
    const text = personInfluenced ? {} : { title: oneLine(redactText(entry.title), 180), why: truncateAtSentence(oneLine(redactText(why || "no reason was given"), 1000), 500) };
    return [{ ref: entry.ref, level: readLevel(entry.severity), owner: name(entry.ownerId), by, ...text }];
  });
}

export const droppedLine = (entry: DroppedFinding, quoted: (title: string) => string = (title) => `"${title}"`) =>
  `- [${entry.level}] ${entry.title ? quoted(entry.title) : `${entry.ref} (text held back)`} from ${entry.owner}. ${entry.by}${entry.why ? `. Why: ${entry.why}` : ""}`;

/** In the digest these lines are the app's own (`withAgentText`): an agent's title is quoted so that it cannot look like the end of its quote. */
const digestTitle = (title: string) => inQuotes(title, 180);

export function droppedDigestLines(projectId: string, now: Date = new Date()): string[] {
  const since = new Date(now.getTime() - SINCE_MS).toISOString();
  const lines = ownersReviewRuns(projectId)
    .filter((run) => run.updatedAt >= since)
    .flatMap((run) => (prioritiseData(run).outcome?.dropped ?? []).map((entry) => `${droppedLine(entry, digestTitle)} (run ${run.id})`));
  if (!lines.length) return [];
  const more = lines.length - MAX_LINES;
  return ["High or critical findings the owners' review dropped (last two days):", ...lines.slice(0, MAX_LINES), ...(more > 0 ? [`- …and ${more} more, in the owners' chat`] : [])];
}
