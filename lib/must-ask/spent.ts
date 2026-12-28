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
import { redactText } from "@/lib/playbooks/text";
import type { AttentionItem } from "@/lib/types";

import { allowedBy, personAnswered } from "./answers";
import type { MustAskEffect } from "./effects";
import { HOLD_KEY, holdReasonKind, isHoldReason, shownAlready } from "./hold-reasons";
import { PLACES } from "./places";
import { readHeldNoes } from "./held-noes";
import { NO_EFFECT_ENTRY, NO_EFFECT_SETTLES } from "./settle";

/** A yes as the door counts it: for these merge commits, or for every merge of `merge.commit` whose tree is `merge.tree`. */
export interface DoorYes {
  fingerprint: string;
  steps?: readonly string[];
  merge?: { commit: string; tree: string };
  /**
   * A held merge's yes may count for one merge of the same commit with another result (decision 0066), where the door
   * finds that merge's effects at the merge itself to be exactly `shown`, and the merge was made by `until`.
   */
  carry?: { shown: Array<{ key: string; fingerprint: string }>; until: number; item: AttentionItem };
  /** The commit its question judged from, where the door judges from as well. */
  from?: string;
  /**
   * The commit its question judged up to: a yes to what could not be read counts for exactly `from` to `to`. For any other
   * yes only a place `newestForMain` judges, since what a person allowed may let main go there.
   */
  to?: string;
}

/**
 * Every effect a person allowed in this project, with the question it was allowed in; without a yes that a later no of a
 * person about the same session's commit ended (`saysNo`), in any question.
 */
function personYeses(projectId: string): Array<{ item: AttentionItem; fingerprint: string }> {
  const items = listAttentionItems({ projectIds: [projectId] });
  const noes = [...items.flatMap((item) => noesIn(item)), ...readHeldNoes(projectId)];
  return items.flatMap((item) => {
    const { status, decision } = item;
    if (status !== "answered" || !decision?.answer || !personAnswered(decision.answer)) return [];
    const answeredAt = decision.answer.answeredAt;
    return allowedBy(decision, decision.answer.optionId).flatMap(({ fingerprint }) => {
      const about = yesAbout(item, fingerprint);
      return about && noes.some((no) => no.sessionId === about.sessionId && (no.commit === undefined || no.commit === about.commit) && no.at > answeredAt) ? [] : [{ item, fingerprint }];
    });
  });
}

/** The session and commit a yes is about: a held merge's part of the day's question, or finished work's reviewed commit. */
function yesAbout(item: AttentionItem, fingerprint: string): { sessionId: string; commit?: string } | undefined {
  const action = item.decision?.action;
  if (action?.type === "accept_work") return { sessionId: action.sessionId, ...(action.reviewedCommit ? { commit: action.reviewedCommit } : {}) };
  if (action?.type === "record_only" && action.topic === "publish") return { sessionId: action.sessionId, commit: action.commit };
  if (action?.type !== "record_only" || action.topic !== "main_door") return undefined;
  const held = action.groups?.find(({ fingerprints }) => fingerprints.includes(fingerprint))?.held;
  return held ? { sessionId: held.sessionId, ...(held.commit ? { commit: held.commit } : {}) } : undefined;
}

/** The groups of a day's question an answer sends back; undefined for an answer that is neither a yes nor a no. */
function sentBackGroups(optionId: string, count: number): number[] | undefined {
  const one = /^undo-(0|[1-9]\d{0,3})$/.exec(optionId);
  return optionId === "allow" ? [] : one ? [Number(one[1])] : optionId === "revert" ? [...Array(count).keys()] : undefined;
}

/**
 * The noes of a person in one answered question, by session and commit (`commit` absent: every commit of the session, where
 * the question does not say which): a held merge sent back in the day's question, held work sent back or kept out in a
 * question of its own, finished work sent back to its agent or stopped.
 */
function noesIn(item: AttentionItem): Array<{ sessionId: string; commit?: string; at: string }> {
  const { status, decision } = item;
  if (status !== "answered" || !decision?.answer || !personAnswered(decision.answer)) return [];
  const { optionId, answeredAt: at } = decision.answer;
  const action = decision.action;
  if (!action) return [];
  if (action.type === "accept_work") return optionId === "keep_going" || optionId === "stop" ? [{ sessionId: action.sessionId, ...(action.reviewedCommit ? { commit: action.reviewedCommit } : {}), at }] : [];
  if (action.type === "integration_review") return optionId === "send_back" || optionId === "keep_out" ? [{ sessionId: action.sessionId, ...(action.commit ? { commit: action.commit } : {}), at }] : [];
  if (action.type !== "record_only" || action.topic !== "main_door" || !action.groups) return [];
  const chosen = sentBackGroups(optionId, action.groups.length) ?? [];
  return chosen.flatMap((index) => {
    const held = action.groups![index]?.held;
    return held ? [{ sessionId: held.sessionId, ...(held.commit ? { commit: held.commit } : {}), at }] : [];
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
export function mergeYeses(projectId: string, at: { sessionId: string; commit: string; tree?: string; base?: string }, personOnly = false): Set<string> {
  const state = getSessionById(at.sessionId)?.integrationState;
  // Once: the merge that was made used them. A push of the same commit after the merge still counts a person's yes to
  // publish it (review of 6dbdf79e), not the yes that accepted the work.
  const merged = state?.status === "merged";
  if (merged && at.tree !== undefined) return new Set();
  // A person's yes to a held merge is of exactly that change: the commit, the result and the commit of rf/integration it
  // was combined with. A hold or a merge without the last is not matched.
  const exact = (hold: { commit?: string; tree: string; base?: string } | undefined) => Boolean(hold?.commit) && hold!.commit === at.commit && hold!.tree === at.tree && Boolean(at.base) && hold!.base === at.base;
  const covered = personYeses(projectId).flatMap(({ item, fingerprint }) => {
    const action = item.decision!.action;
    if (action.type === "accept_work") return !merged && action.sessionId === at.sessionId && action.reviewedCommit === at.commit ? [fingerprint] : [];
    // The question before a push of completed work (lib/must-ask/publish.ts): for exactly that commit, never at a merge.
    if (action.type === "record_only" && action.topic === "publish") return at.tree === undefined && action.sessionId === at.sessionId && action.commit === at.commit ? [fingerprint] : [];
    if (action.type !== "record_only" || action.topic !== "main_door" || at.tree === undefined) return [];
    // Every held merge of the question that showed this effect, not only the first: the same change in two held merges
    // was allowed for each.
    const mine = action.groups?.some(({ fingerprints, held }) => fingerprints.includes(fingerprint) && held?.sessionId === at.sessionId && exact(held));
    return mine && exact(state?.mustAskHeld) ? [fingerprint] : [];
  });
  const owners = personOnly || at.tree === undefined ? [] : settled(projectId).filter(({ sessionId, commit, tree }) => sessionId === at.sessionId && commit === at.commit && tree === at.tree);
  return new Set([...covered, ...owners.map(({ fingerprint }) => fingerprint)]);
}

/** How long a person's yes to a held merge may carry its commit into another merge result (decision 0066). */
export const CARRY_DAYS = 7;
/** At most this many differences are named when a yes does not carry. */
const MAX_DIFFERENCES = 6;

/** What a person allowed for a held merge: the question, when, and what it showed for that merge. */
interface HeldYes {
  item: AttentionItem;
  day: string;
  answeredAt: number;
  shown: MustAskEffect[];
}

/**
 * The newest answer of a person to a day's question that showed this session's merge of exactly `commit`, when it let
 * that merge go ahead ("Allow", or an undo of another group); undefined when there is none, or when the newest said no.
 */
function heldYesFor(projectId: string, sessionId: string, commit: string): HeldYes | undefined {
  const answered = listAttentionItems({ projectIds: [projectId] }).flatMap((item) => {
    const { status, decision } = item;
    const action = decision?.action;
    if (status !== "answered" || !decision?.answer || action?.type !== "record_only" || action.topic !== "main_door" || !personAnswered(decision.answer)) return [];
    const group = (action.groups ?? []).find(({ held }) => held?.sessionId === sessionId && held.commit === commit);
    const answeredAt = Date.parse(decision.answer.answeredAt);
    return group && Number.isFinite(answeredAt) ? [{ item, group, answeredAt }] : [];
  });
  const newest = answered.sort((one, other) => other.answeredAt - one.answeredAt)[0];
  if (!newest) return undefined;
  // A later no of a person about this commit, in any question, ends the yes.
  const at = newest.item.decision!.answer!.answeredAt;
  const noes = [...listAttentionItems({ projectIds: [projectId] }).flatMap((item) => noesIn(item)), ...readHeldNoes(projectId)];
  if (noes.some((no) => no.sessionId === sessionId && (no.commit === undefined || no.commit === commit) && no.at > at)) return undefined;
  const decision = newest.item.decision!;
  const { group } = newest;
  const allowed = new Set(allowedBy(decision, decision.answer!.optionId).map(({ fingerprint }) => fingerprint));
  // Said no to this merge (sent back, Not now): nothing carries, and nothing was allowed before.
  if (!group.fingerprints.length || !group.fingerprints.every((fingerprint) => allowed.has(fingerprint))) return undefined;
  const mine = new Set(group.fingerprints);
  return { item: newest.item, day: decision.answer!.answeredAt.slice(0, 10), answeredAt: newest.answeredAt, shown: (decision.mustAsk ?? []).filter(({ fingerprint }) => mine.has(fingerprint)) };
}

export type CarryCheck = { carried: true; decisionId: string; shown: MustAskEffect[] } | { carried: false; earlier?: { day: string; different: string[] } };

/**
 * Whether a person's yes to a held merge of this session's `commit` carries it into this merge, whatever its result
 * (decision 0066, "A yes for one commit"): the yes is for that commit, for the must-ask effects it showed and for the
 * reasons it showed. It carries only where, at this merge:
 * - `atMerge`, the must-ask effects that take effect here and that no other yes answers, are exactly those shown, each
 *   with the same fingerprint (made from the file as it becomes, or from the place and what was found there), or a rule
 *   document changed since only by other merges allowed in the same answer (`joined`, `joinedByAllowed` in main-door.ts);
 * - every open reason (`reasons`, worked out on this very merge, with the owners' review of exactly this result) was
 *   shown already: the same kind and owner, naming nothing more (`shownAlready`); what no yes answers never carries;
 * - the app combined no file with such an effect by itself (`combined`: the files it kept both sides of);
 * - the yes is at most CARRY_DAYS old, and was not used for a merge of this session already (`carriedYes`).
 * Otherwise `earlier` says, in plain words, when an earlier version was allowed and what is different now.
 */
export function carriedYes(projectId: string, at: { sessionId: string; commit: string; now?: number }, merge: { atMerge: readonly MustAskEffect[]; reasons: readonly MustAskEffect[]; combined: readonly string[]; effects: readonly MustAskEffect[]; joined?: (effect: MustAskEffect, item: AttentionItem) => boolean }): CarryCheck {
  const state = getSessionById(at.sessionId)?.integrationState;
  if (state?.status === "merged") return { carried: false };
  const yes = heldYesFor(projectId, at.sessionId, at.commit);
  if (!yes) return { carried: false };
  const different: string[] = [];
  const say = (text: string) => redactText(text);
  if ((at.now ?? Date.now()) - yes.answeredAt > CARRY_DAYS * 86_400_000) different.push(`More than ${CARRY_DAYS} days have passed since your yes.`);
  if (state?.carriedYes?.includes(yes.item.id)) different.push("Your yes was used for adding it once already.");
  const shownEffects = yes.shown.filter((effect) => !isHoldReason(effect));
  const shownReasons = yes.shown.filter(isHoldReason);
  const now = merge.atMerge.filter((effect) => !isHoldReason(effect));
  const nowPrints = new Set(now.map(({ fingerprint }) => fingerprint));
  const shownPrints = new Set(shownEffects.map(({ fingerprint }) => fingerprint));
  for (const effect of now) {
    if (shownPrints.has(effect.fingerprint)) continue;
    // "Allow all": a rule document changed since only by other merges allowed in the same answer, combined by git.
    if (shownEffects.some(({ key }) => key === effect.key) && merge.joined?.(effect, yes.item)) continue;
    different.push(shownEffects.some(({ key }) => key === effect.key) ? `This changed again since then: ${say(effect.what)}` : `This is new: ${say(effect.what)}`);
  }
  for (const effect of shownEffects) if (!nowPrints.has(effect.fingerprint) && !now.some(({ key }) => key === effect.key)) different.push(`This is no longer part of it: ${say(effect.what)}`);
  for (const reason of merge.reasons) {
    if (shownAlready(reason, shownReasons)) continue;
    if (holdReasonKind(reason) === "not_reviewed") {
      different.push(`Your yes counts for another version only once the owners have looked at it: ${say(reason.what)}`);
      continue;
    }
    // Which owner, where the reason is an owner's: its name was cleaned when the reason was made.
    const owner = holdReasonKind(reason) === "escalated" ? reason.key.slice(`${HOLD_KEY}escalated:`.length) : "";
    different.push(`New since then: ${say(reason.what)}${owner ? ` (${owner})` : ""}`);
  }
  const combined = new Set(merge.combined);
  if (merge.effects.some(({ path }) => path && combined.has(path))) different.push("The app had to combine it with other work by itself, in a part that needs your yes.");
  if (!different.length) return { carried: true, decisionId: yes.item.id, shown: yes.shown };
  const named = [...new Set(different)];
  return { carried: false, earlier: { day: yes.day, different: [...named.slice(0, MAX_DIFFERENCES), ...(named.length > MAX_DIFFERENCES ? [`And ${named.length - MAX_DIFFERENCES} more.`] : [])] } };
}

/** Every yes the door to main counts: the day's question's, by its merges, and what the owners settled, by its merge. */
export function doorYeses(projectId: string): DoorYes[] {
  const asked = personYeses(projectId).flatMap(({ item, fingerprint }): DoorYes[] => {
    const action = item.decision!.action;
    if (action.type !== "record_only" || action.topic !== "main_door") return [];
    const group = action.groups?.find(({ fingerprints }) => fingerprints.includes(fingerprint));
    const from = action.from ?? action.main;
    if (group?.held) {
      if (!group.held.commit) return [];
      const mine = new Set(group.fingerprints);
      const shown = (item.decision!.mustAsk ?? []).filter((effect) => mine.has(effect.fingerprint) && !isHoldReason(effect)).map(({ key, fingerprint: one }) => ({ key, fingerprint: one }));
      const until = Date.parse(item.decision!.answer!.answeredAt) + CARRY_DAYS * 86_400_000;
      return [{ fingerprint, merge: { commit: group.held.commit, tree: group.held.tree }, from, ...(action.tip ? { to: action.tip } : {}), carry: { shown, until, item } }];
    }
    // A question of older code, without groups, names no merges; one about what could not be read names its range in the fingerprint.
    return [{ fingerprint, steps: group?.culprits ?? [], from, ...(action.tip ? { to: action.tip } : {}) }];
  });
  return [...asked, ...settled(projectId).map(({ fingerprint, commit, tree }) => ({ fingerprint, merge: { commit, tree } }))];
}

/**
 * When a person allowed the session's finished work at `commit` to be published, and the effects that covered: by
 * accepting it, or by a yes to the question before its push (lib/autonomy/publish-check.ts). It only adds a sentence to
 * the day's question; it allows nothing at the door.
 */
export function publishedYes(projectId: string, sessionId: string, commit: string): { day: string; fingerprints: Set<string> } | undefined {
  const yeses = personYeses(projectId).filter(({ item: { decision } }) => {
    const action = decision!.action;
    if (action.type === "accept_work") return action.sessionId === sessionId && action.reviewedCommit === commit;
    return action.type === "record_only" && action.topic === "publish" && action.sessionId === sessionId && action.commit === commit;
  });
  const days = yeses.map(({ item }) => item.decision!.answer!.answeredAt.slice(0, 10)).sort();
  return yeses.length ? { day: days.at(-1)!, fingerprints: new Set(yeses.map(({ fingerprint }) => fingerprint)) } : undefined;
}
