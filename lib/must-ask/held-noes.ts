/**
 * A person's "no" to a held commit (send it back, keep it out) that could not be carried out at once, because the work was
 * no longer held at the result the question showed (decision 0066). The no holds for that commit: the merge and the door
 * refuse it (`waitingWork`, lib/must-ask/main-door.ts), any earlier yes to it ends (`personYeses`, lib/must-ask/spent.ts),
 * and the work goes back to an agent as soon as the session can take it (`carryOutNoes`).
 */
import { heldNoesKey, readMetadataValue, writeMetadataValue } from "@/lib/mock-db";

export interface HeldNo {
  sessionId: string;
  commit: string;
  /** The question it was answered in, and when. */
  decisionId: string;
  at: string;
  /** What an undo takes out where the commit went in meanwhile: as an "Undo" of the same group would. */
  undo?: { group: number; files: string[]; fingerprints: string[]; what: string[]; from?: string };
}

export function readHeldNoes(projectId: string): HeldNo[] {
  try {
    const value = JSON.parse(readMetadataValue(heldNoesKey(projectId)) ?? "[]") as unknown;
    return Array.isArray(value) ? (value as HeldNo[]).filter((entry) => typeof entry?.sessionId === "string" && typeof entry.commit === "string") : [];
  } catch {
    return [];
  }
}

export function writeHeldNoes(projectId: string, entries: readonly HeldNo[]): void {
  writeMetadataValue(heldNoesKey(projectId), JSON.stringify(entries));
}
