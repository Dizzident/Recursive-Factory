/**
 * What a yes to something on the must-ask list is good for (decisions 0062 and 0066): one exact thing, once.
 * - At a merge into rf/integration (`mergeYeses`): the commit combined, the merge's second parent, and the merge's tree.
 *   The yes to a held merge counts while the session's hold names that same commit and tree, and the hold is cleared when
 *   the work is merged; the yes to finished work counts for the commit it was given on while the work is not merged; what
 *   the owners settled counts where they settled the finished work at that commit and the merge with that tree.
 * - At the door to `main` (`doorYeses`, main-door.ts): the merge commits it was given for. An effect counts as allowed only
 *   where every step that changed its file since the commit judged from is one of them. Finished work's yes never does.
 */
import { getSessionById, listAttentionItems, listAutopilotAudit } from "@/lib/mock-db";
import type { AttentionItem } from "@/lib/types";

import { allowedBy, personAnswered } from "./answers";
import { PLACES } from "./places";
import { NO_EFFECT_ENTRY, NO_EFFECT_SETTLES } from "./settle";

/** A yes as the door counts it: for these merge commits, or for every merge of `merge.commit` whose tree is `merge.tree`. */
export interface DoorYes {
  fingerprint: string;
  steps?: readonly string[];
  merge?: { commit: string; tree: string };
  /** The commit its question judged from, where the door judges from as well. */
  from?: string;
}

/** Every effect a person allowed in this project, with the question it was allowed in. */
function personYeses(projectId: string): Array<{ item: AttentionItem; fingerprint: string }> {
  return listAttentionItems({ projectIds: [projectId] }).flatMap((item) => {
    const { status, decision } = item;
    if (status !== "answered" || !decision?.answer || !personAnswered(decision.answer)) return [];
    return allowedBy(decision, decision.answer.optionId).map(({ fingerprint }) => ({ item, fingerprint }));
  });
}

/** The places the owners may settle today, as `path#name`. */
const SETTLE_PLACES = new Set(PLACES.filter(({ settle }) => settle).map(({ path, name }) => `${path}#${name}`));
/** How many audit entries are read for what the owners settled; older ones are not found, so their effects ask again. */
const AUDIT_DEPTH = 5000;

/**
 * What the owners settled, by session and fingerprint: only where they did so on the finished work at `commit` and again on
 * its merge of that commit with `tree` (decision 0057, recorded by lib/autonomy/skipped-questions.ts), and only what meets
 * today's rules: every owner said "stricter" (or "changes no decision" while that counts), at places they may settle today.
 * A record of older code says neither, or names no tree, and counts for nothing.
 */
function settled(projectId: string): Array<{ sessionId: string; fingerprint: string; commit: string; tree: string }> {
  const entries = listAutopilotAudit(projectId, AUDIT_DEPTH).flatMap(({ ruleId, refs }) => {
    if (ruleId !== "owners_settled_rule" || !refs?.sessionId || !refs.commit) return [];
    if (!(refs.verdicts === "stricter" || (refs.verdicts === "mixed" && NO_EFFECT_SETTLES))) return [];
    if (!refs.places || !refs.places.split(",").every((place) => SETTLE_PLACES.has(place) || (NO_EFFECT_SETTLES && place.startsWith(NO_EFFECT_ENTRY)))) return [];
    return [{ where: refs.where, sessionId: refs.sessionId, commit: refs.commit, tree: refs.tree, combined: refs.combined, fingerprints: refs.fingerprints?.split(",").filter(Boolean) ?? [] }];
  });
  const merges = entries.filter(({ where, tree, combined }) => where === "Merge" && tree && combined);
  return entries.flatMap((work) =>
    work.where !== "Finished work"
      ? []
      : merges.flatMap((merge) => (merge.sessionId === work.sessionId && merge.combined === work.commit ? work.fingerprints.filter((fingerprint) => merge.fingerprints.includes(fingerprint)).map((fingerprint) => ({ sessionId: work.sessionId, fingerprint, commit: work.commit, tree: merge.tree! })) : []))
  );
}

/**
 * The effects a yes covers at the merge of the session's `commit` into rf/integration with the result `tree`, or, without
 * a tree, at the push of its finished work at `commit`. `personOnly`: not what the owners settled.
 */
export function mergeYeses(projectId: string, at: { sessionId: string; commit: string; tree?: string }, personOnly = false): Set<string> {
  const state = getSessionById(at.sessionId)?.integrationState;
  // Once: the merge that was made used them.
  if (state?.status === "merged") return new Set();
  const exact = (hold: { commit?: string; tree: string } | undefined) => Boolean(hold?.commit) && hold!.commit === at.commit && hold!.tree === at.tree;
  const covered = personYeses(projectId).flatMap(({ item, fingerprint }) => {
    const action = item.decision!.action;
    if (action.type === "accept_work") return action.sessionId === at.sessionId && action.reviewedCommit === at.commit ? [fingerprint] : [];
    if (action.type !== "record_only" || action.topic !== "main_door" || at.tree === undefined) return [];
    // Every held merge of the question that showed this effect, not only the first: the same change in two held merges
    // was allowed for each.
    const mine = action.groups?.some(({ fingerprints, held }) => fingerprints.includes(fingerprint) && held?.sessionId === at.sessionId && exact(held));
    return mine && exact(state?.mustAskHeld) ? [fingerprint] : [];
  });
  const owners = personOnly || at.tree === undefined ? [] : settled(projectId).filter(({ sessionId, commit, tree }) => sessionId === at.sessionId && commit === at.commit && tree === at.tree);
  return new Set([...covered, ...owners.map(({ fingerprint }) => fingerprint)]);
}

/** Every yes the door to main counts: the day's question's, by its merges, and what the owners settled, by its merge. */
export function doorYeses(projectId: string): DoorYes[] {
  const asked = personYeses(projectId).flatMap(({ item, fingerprint }): DoorYes[] => {
    const action = item.decision!.action;
    if (action.type !== "record_only" || action.topic !== "main_door") return [];
    const group = action.groups?.find(({ fingerprints }) => fingerprints.includes(fingerprint));
    const from = action.from ?? action.main;
    if (group?.held) return group.held.commit ? [{ fingerprint, merge: { commit: group.held.commit, tree: group.held.tree }, from }] : [];
    // A question of older code, without groups, names no merges; one about what could not be read names its range in the fingerprint.
    return [{ fingerprint, steps: group?.culprits ?? [], from }];
  });
  return [...asked, ...settled(projectId).map(({ fingerprint, commit, tree }) => ({ fingerprint, merge: { commit, tree } }))];
}

/** When a person allowed the session's finished work at `commit` to be published, and the effects that covered. */
export function publishedYes(projectId: string, sessionId: string, commit: string): { day: string; fingerprints: Set<string> } | undefined {
  const yeses = personYeses(projectId).filter(({ item: { decision } }) => decision!.action.type === "accept_work" && decision!.action.sessionId === sessionId && decision!.action.reviewedCommit === commit);
  return yeses.length ? { day: yeses[0].item.decision!.answer!.answeredAt.slice(0, 10), fingerprints: new Set(yeses.map(({ fingerprint }) => fingerprint)) } : undefined;
}
