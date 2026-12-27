/**
 * A person's "no" to a session's work at one commit (decision 0066, "One rule for every no"), kept as two records:
 *
 * - The refusal (`RefusedCommit`): the project's list of refused commits, apart from any session's state, with who said
 *   no and when. The merge and the door refuse whatever contains one (`waitingWork`, `heldWorkIn`, lib/must-ask/main-door.ts)
 *   until the app's undo of the step that brought it in stands on the line (`undoneOnLine`; once found, its commit is kept
 *   here as `undoneBy` and only git is asked after that), or a person says yes: to that work later (`endForYes`), or to
 *   an agent's merge that took it out (`passedBy`). Nothing else ends it: not a merged session, not agents giving up,
 *   not a dropped request.
 * - The job (`HeldNo`): carrying out what the person chose. Written by every question that offers a no, always with the
 *   commit it is about, together with the refusal and, where the question stored the commit, in the same transaction as
 *   the answer itself (`answerDecision`, lib/autonomy/decisions.ts). Open until the app has carried it out: the work kept
 *   out (no agent, no cost), given back to its agent, an undo of the merge that brought it in filed, or, where it is live
 *   already, a task for an agent to take it out. Then it ends; the refusal stays.
 *
 * A yes ends only refusals and jobs older than itself, by the time the person answered, also when that answer is carried
 * out later (`endForYes`).
 */
import { heldNoesKey, inWriteTransaction, readMetadataValue, refusedCommitsKey, writeMetadataValue } from "@/lib/mock-db";

export interface HeldNo {
  sessionId: string;
  commit: string;
  /** What the person chose; absent on records of older code, which were all "Send it back". */
  choice?: "keep_out" | "send_back";
  /** The question it was answered in, and when the person answered. */
  decisionId: string;
  at: string;
  /** Who said no; absent on records of older code. */
  by?: string;
  /** The commit is the one the question stored, not one the app took when the answer came (`answeredCommit`). */
  asked?: true;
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

/** One refused commit of the project (rule 1 of "One rule for every no", decision 0066). */
export interface RefusedCommit {
  sessionId: string;
  commit: string;
  /** When the person answered no, the newest no where there were several. */
  at: string;
  by?: string;
  decisionId: string;
  /**
   * The step of rf/integration an undo was filed for once this commit was found there (`undoRefusedOnLine`,
   * lib/must-ask/main-door.ts), and `carrier`: another session's merge it takes out whole, told once the undo stands.
   */
  undoFiled?: { step: string; at: string; carrier?: string };
  /** The app's undo of that step, found standing on rf/integration's line once: a commit that holds it is clear of this refusal. */
  undoneBy?: string;
  /**
   * A person's yes to an agent's merge that took this commit out where the app's own undo could not be made (decision
   * 0066): a commit that holds that merge is clear of this refusal. `asked`: the question about that merge.
   */
  passedBy?: { merge: string; at: string; by: string; decisionId: string };
  asked?: { merge: string; decisionId: string };
}

export function readRefused(projectId: string): RefusedCommit[] {
  try {
    const value = JSON.parse(readMetadataValue(refusedCommitsKey(projectId)) ?? "[]") as unknown;
    return Array.isArray(value) ? (value as RefusedCommit[]).filter((entry) => typeof entry?.sessionId === "string" && typeof entry.commit === "string") : [];
  } catch {
    return [];
  }
}

function writeRefused(projectId: string, entries: readonly RefusedCommit[]): void {
  writeMetadataValue(refusedCommitsKey(projectId), JSON.stringify(entries));
}

const later = (one: string, other: string) => (Date.parse(one) > Date.parse(other) ? one : other);

/** A no about the same session and commit answered after `no`, by its answer time (`writeNo`). */
export function newerNo(projectId: string, no: Pick<HeldNo, "sessionId" | "commit" | "at" | "decisionId">): RefusedCommit | undefined {
  return readRefused(projectId).find((entry) => same(entry, no) && entry.decisionId !== no.decisionId && Date.parse(entry.at) > Date.parse(no.at));
}

/**
 * Writes a no and its refusal in one write transaction. The newest answer about the same session and commit wins, by its
 * answer time: it replaces an earlier job and gives the refusal its time, question and who; an older answer written
 * later changes neither, and no job is written for it, so that its choice is never carried out over the newer one.
 * Returns whether this no is the newest.
 */
export function writeNo(projectId: string, no: HeldNo): boolean {
  return inWriteTransaction(() => {
    const refused = readRefused(projectId);
    const before = refused.find((entry) => same(entry, no));
    if (before && before.decisionId !== no.decisionId && Date.parse(before.at) > Date.parse(no.at)) return false;
    writeHeldNoes(projectId, [...readHeldNoes(projectId).filter((entry) => !same(entry, no)), no]);
    const { by: _by, ...kept } = before ?? ({} as Partial<RefusedCommit>);
    const entry: RefusedCommit = { ...kept, sessionId: no.sessionId, commit: no.commit, at: before ? later(before.at, no.at) : no.at, decisionId: no.decisionId, ...(no.by ? { by: no.by } : {}) };
    writeRefused(projectId, [...refused.filter((one) => !same(one, no)), entry]);
    return true;
  });
}

/** Changes the refusal of this session and commit, where it is still there. */
export function updateRefused(projectId: string, refusal: Pick<RefusedCommit, "sessionId" | "commit">, patch: Partial<RefusedCommit>): void {
  inWriteTransaction(() => {
    const refused = readRefused(projectId);
    if (refused.some((entry) => same(entry, refusal))) writeRefused(projectId, refused.map((entry) => (same(entry, refusal) ? { ...entry, ...patch } : entry)));
  });
}

/**
 * A person's yes to this session's work (rule 3): ends every refusal and job of the session whose commit the yes covers
 * (`covers`: the commit said yes to, or one it contains) and that is older than the yes, by the time the person answered.
 * A no given after the yes stays, also when the yes is carried out later. Nothing ends where that time is not known.
 */
export function endForYes(projectId: string, sessionId: string, answeredAt: string | undefined, covers: (commit: string) => boolean): RefusedCommit[] {
  const yes = Date.parse(answeredAt ?? "");
  if (!Number.isFinite(yes)) return [];
  const ends = (entry: { sessionId: string; commit: string; at: string }) => entry.sessionId === sessionId && Date.parse(entry.at) < yes && covers(entry.commit);
  return inWriteTransaction(() => {
    const noes = readHeldNoes(projectId);
    if (noes.some(ends)) writeHeldNoes(projectId, noes.filter((entry) => !ends(entry)));
    const refused = readRefused(projectId);
    const ended = refused.filter(ends);
    if (ended.length) writeRefused(projectId, refused.filter((entry) => !ends(entry)));
    return ended;
  });
}

/** Ends the job of the no about this session and commit once it is carried out; its refusal stays. */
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
