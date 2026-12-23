/**
 * Loosenings of the developer profile, as the daily digest lists them. They come from the profile's version history, so
 * a failed digest run does not drop them.
 */
import { listDeveloperProfileLoosenings, listUsers, readDeveloperProfileDigestMark, writeDeveloperProfileDigestMark } from "@/lib/mock-db";
import { oneLine } from "@/lib/playbooks/text";

/** A later run, failed or not, can replace the day's digest item, so each digest lists a week's loosenings again. */
const REPEAT_MS = 7 * 24 * 60 * 60 * 1000;

export function profileLooseningDigestLines(projectId: string, now: Date = new Date()): string[] {
  const listed = readDeveloperProfileDigestMark(projectId) ?? "";
  const weekAgo = new Date(now.getTime() - REPEAT_MS).toISOString();
  const versions = listDeveloperProfileLoosenings(projectId, listed < weekAgo ? listed : weekAgo);
  if (!versions.length) return [];
  const names = new Map(listUsers().map((user) => [user.id, user.username]));
  return [
    "Developer profile loosened:",
    ...versions.map((version) => `- ${version.createdAt.slice(0, 10)}, version ${version.number}, by ${oneLine(names.get(version.author) ?? version.author, 80)}: ${version.loosened.join(" ")}`)
  ];
}

export function markProfileLooseningsListed(projectId: string, now: Date = new Date()): void {
  writeDeveloperProfileDigestMark(projectId, now.toISOString());
}
