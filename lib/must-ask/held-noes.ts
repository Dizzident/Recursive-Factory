/**
 * A person's "no" to a session's work at one commit (decision 0066, "One rule for every no"): written by every question
 * that offers a no, always with the commit it is about, and open until the app has carried it out: the work kept out
 * (no agent, no cost), given back to its agent, an undo of the merge that brought it in filed, or, where it is live
 * already, a task for an agent to take it out. Then it ends, and the session's state or the undo is what stops the door.
 * While it is open, the merge and the door refuse every commit that contains it (`waitingWork`, `openNoIn`,
 * lib/must-ask/main-door.ts), any earlier yes to it ends (`personYeses`, lib/must-ask/spent.ts), and a later yes of a
 * person to the same session and commit ends it.
 */
import { heldNoesKey, inWriteTransaction, readMetadataValue, writeMetadataValue } from "@/lib/mock-db";

export interface HeldNo {
  sessionId: string;
  commit: string;
  /** What the person chose; absent on records of older code, which were all "Send it back". */
  choice?: "keep_out" | "send_back";
  /** The question it was answered in, and when. */
  decisionId: string;
  at: string;
  /** What an undo takes out where the commit went in meanwhile: as an "Undo" of the same group would. */
  undo?: { group: number; files: string[]; fingerprints: string[]; what: string[]; from?: string };
  /** The person was told once that it could not be carried out yet. */
  noticed?: true;
  /** What the person chose was carried out already; only whether the commit is in already could not be told yet. */
  carried?: true;
  /** Being carried out until then, by the answer or by a run of the integration worker, so that only one does it. */
  claimedUntil?: string;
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

const same = (one: Pick<HeldNo, "sessionId" | "commit">, other: Pick<HeldNo, "sessionId" | "commit">) => one.sessionId === other.sessionId && one.commit === other.commit;

/** Writes a no, read again in one write transaction: the latest answer about the same session and commit replaces an earlier one. */
export function writeNo(projectId: string, no: HeldNo): void {
  inWriteTransaction(() => writeHeldNoes(projectId, [...readHeldNoes(projectId).filter((entry) => !same(entry, no)), no]));
}

/** Ends the open no about this session and commit (carried out, or a later yes), in one write transaction. */
export function endNo(projectId: string, sessionId: string, commit: string): void {
  inWriteTransaction(() => {
    const noes = readHeldNoes(projectId);
    const left = noes.filter((entry) => !same(entry, { sessionId, commit }));
    if (left.length !== noes.length) writeHeldNoes(projectId, left);
  });
}

/** Changes the open no about this session and commit, where it is still open. */
export function updateNo(projectId: string, no: Pick<HeldNo, "sessionId" | "commit">, patch: Partial<HeldNo>): void {
  inWriteTransaction(() => {
    const noes = readHeldNoes(projectId);
    if (noes.some((entry) => same(entry, no))) writeHeldNoes(projectId, noes.map((entry) => (same(entry, no) ? { ...entry, ...patch } : entry)));
  });
}

/** How long one carrying out of a no may take before another may start it again (a process stopped meanwhile). */
export const NO_CLAIM_MS = 10 * 60_000;

/**
 * Takes the open no about this session and commit to carry it out, in one write transaction: false where it is gone, or
 * another answer or run carries it out now.
 */
export function claimNo(projectId: string, no: Pick<HeldNo, "sessionId" | "commit">, now = Date.now()): boolean {
  return inWriteTransaction(() => {
    const noes = readHeldNoes(projectId);
    const found = noes.find((entry) => same(entry, no));
    if (!found || (found.claimedUntil && Date.parse(found.claimedUntil) > now)) return false;
    writeHeldNoes(projectId, noes.map((entry) => (same(entry, no) ? { ...entry, claimedUntil: new Date(now + NO_CLAIM_MS).toISOString() } : entry)));
    return true;
  });
}
