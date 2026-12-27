/**
 * Finds what combined work does on the must-ask list. An effect stays open until a person said yes to exactly that effect
 * of exactly this work in this project (`mergeYeses`, spent.ts): an account of the operator, an owner or a delegate does
 * not count, nor does an answer about another commit or merge result, or anything a plan, a report or a change-log line
 * says. What takes effect at the merge into rf/integration stops the merge (`takesEffectAtMerge`); the rest stops `main`
 * and deploys (main-door.ts).
 */
import { createHash } from "node:crypto";

import { detectHardStops } from "@/lib/autonomy/policy";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { findDecisionByKey, getSessionById } from "@/lib/mock-db";
import { redactText } from "@/lib/playbooks/text";
import type { ActorKind, AttentionItem, IntegrationState, Session } from "@/lib/types";

import { allowedBy, MUST_ASK_YES } from "./answers";
import { historyEffects, mustAskEffects } from "./effects";
import type { MustAskEffect } from "./effects";
import { loadProtectedList, protectedEffects } from "./protected";
import { readChangedFiles, readHistory } from "./read";
import { limitWork } from "./source";
import { mergeYeses } from "./spent";
import type { ReadGit } from "./read";

import { MAIN_DOOR_LATER } from "./when";
export { takesEffectAtMerge, takesEffectWhenPushed } from "./when";

const logger = getLogger("must-ask");

export const mustAskRule = (effects: readonly MustAskEffect[]) => `must_ask:${effects[0].item}`;

/** This app's own secrets, so that one of them in a changed file is found whatever it looks like. They are only compared. */
export function ownSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.entries(env).flatMap(([name, value]) => (value && value.length >= 12 && /SECRET|PASSWORD|_KEY$|TOKEN/.test(name) ? [value.trim()] : []));
}

/**
 * What this change would do that needs the owner and has no yes for exactly it. A change that cannot be read is such a
 * thing itself. `tree` and `commit`: a merge, of `commit` with this result; without them, the session's work at `to`.
 */
export async function openMustAsk(session: Pick<Session, "id" | "projectId">, git: ReadGit, change: { from: string; to: string; tree?: string; commit?: string } | undefined, options: { /** Only a person's yes takes an effect away, not the owners' settlement. */ personOnly?: boolean } = {}): Promise<MustAskEffect[]> {
  return (await mustAskOfChange(session, git, change, options)).open;
}

/** `openMustAsk`, with everything it found before any yes (`effects`), as the check before a push stores it (publish.ts). */
export async function mustAskOfChange(session: Pick<Session, "id" | "projectId">, git: ReadGit, change: { from: string; to: string; tree?: string; commit?: string } | undefined, options: { personOnly?: boolean } = {}): Promise<{ effects: MustAskEffect[]; open: MustAskEffect[] }> {
  let effects: MustAskEffect[] | undefined;
  try {
    const files = change && (await readChangedFiles(git, change.from, change.to));
    if (files && change) {
      const own = ownSecrets();
      // A secret in a version a later commit changed again, or in a commit message, is published with the history too.
      // What rf/integration or main holds already is not read again: `from` is on it.
      const endIds = new Set(files.flatMap(({ after }) => (after?.id ? [after.id] : [])));
      const found = mustAskEffects(files, own);
      // A protected file asks too, in the same question (decision 0066).
      const kept = protectedEffects(files, await loadProtectedList());
      // The history has a budget of its own: what it cannot read adds one line, and everything found above stays listed.
      const history = await readHistory(git, change.from, change.to, endIds).catch(() => undefined);
      let inHistory: MustAskEffect[];
      try {
        limitWork();
        inHistory = historyEffects(history, endIds, own, change);
      } catch (error) {
        logger.warn("could not read the history of a change in full", { projectId: session.projectId, sessionId: session.id, error: serializeError(error) });
        inHistory = historyEffects(undefined, endIds, own, change, "too_long");
      }
      effects = [...found, ...inHistory, ...kept];
    }
  } catch (error) {
    logger.error("could not check a change against the must-ask list", { projectId: session.projectId, sessionId: session.id, error: serializeError(error) });
  }
  effects ??= [
    {
      item: "rules",
      key: "unread:change",
      what: "The app could not read all of what this work changes, so it cannot tell whether it does something that needs you.",
      // For this content only. A merge made again has another commit but the same tree.
      fingerprint: createHash("sha256").update(JSON.stringify(["unread", session.id, change ? [change.from, change.tree ?? change.to] : (getSessionById(session.id)?.agentTurn?.endedAt ?? null)])).digest("hex").slice(0, 32)
    }
  ];
  const at = change?.tree === undefined ? { commit: change?.to ?? "" } : { commit: change.commit ?? "", tree: change.tree, base: change.from };
  const answered = mergeYeses(session.projectId, { sessionId: session.id, ...at }, options.personOnly);
  const open = effects.filter(({ fingerprint }) => !answered.has(fingerprint));
  logger.info("change checked against the must-ask list", { projectId: session.projectId, sessionId: session.id, effects: effects.map(({ key }) => key), open: open.length });
  return { effects, open };
}

/** What a session keeps about its merges that were held, whatever happens to it next. */
export function keptHolds(state: IntegrationState | undefined): Partial<IntegrationState> {
  const { holds, objectedOwnerIds, requeuedQuestions, carriedYes, requeuedForCommit, triedCommit, personNo } = state ?? {};
  return { ...(holds === undefined ? {} : { holds }), ...(objectedOwnerIds ? { objectedOwnerIds } : {}), ...(requeuedQuestions ? { requeuedQuestions } : {}), ...(carriedYes ? { carriedYes } : {}), ...(requeuedForCommit ? { requeuedForCommit } : {}), ...(triedCommit ? { triedCommit } : {}), ...(personNo ? { personNo } : {}) };
}

/** One more hold of a session's merge, and the owners who did not approve it. */
export function heldAgain(state: IntegrationState | undefined, objected: readonly string[] = []): Partial<IntegrationState> {
  // Work held before holds were counted: how often is not known, so it stays uncounted and only a person accepts it.
  const uncounted = state?.holds === undefined && Boolean(state?.personMustAccept || state?.reacceptanceRequired);
  return { ...(uncounted ? {} : { holds: (state?.holds ?? 0) + 1 }), objectedOwnerIds: [...new Set([...(state?.objectedOwnerIds ?? []), ...objected])] };
}

/**
 * Whether this account may accept finished work of the session after its merge was held: only a person may (decision
 * 0053: the operator's yes overrides an owner's own ordinary question and nothing else, not work held before). The
 * merge is then reviewed under the rules of `reviewMergedChange` for work a person did not accept.
 */
export function mayReaccept(session: Pick<Session, "integrationState"> | undefined, kind: ActorKind | undefined): boolean {
  if (kind === "person") return true;
  const state = session?.integrationState;
  return !state?.personMustAccept && !state?.reacceptanceRequired;
}

/**
 * Whether only a person may choose this option: where it lets something on the list happen, and where it accepts work
 * whose merge was held and that this account may not accept (`mayReaccept`). Any account may send such work back.
 */
export function needsPersonToChoose(item: Pick<AttentionItem, "decision">, optionId: string, kind?: ActorKind): boolean {
  if (!item.decision) return false;
  const { action, mustAsk, ruleId } = item.decision;
  // Putting the day's question off closes it for the day: only the person it is for may do that (decision 0066).
  if (action.type === "record_only" && action.topic === "main_door" && optionId === MAIN_DOOR_LATER) return true;
  // Keeping completed work off GitHub closes the person's own question for that commit: only they may do that either.
  if (action.type === "record_only" && action.topic === "publish") return true;
  // An undo of one group that allows the rest lets something happen as well.
  if (!MUST_ASK_YES.has(optionId)) return allowedBy(item.decision, optionId).length > 0;
  if (mustAsk?.length) return true;
  if (action.type !== "accept_work") return false;
  const session = getSessionById(action.sessionId);
  const held = session?.integrationState?.personMustAccept || session?.integrationState?.reacceptanceRequired;
  return Boolean(held && ruleId.startsWith("hard_stop:")) || !mayReaccept(session, kind);
}

/** The part of a question that says what would happen, one sentence each. All of them: a yes covers every one. */
export function describeMustAsk(effects: readonly MustAskEffect[]): string {
  const said = [...new Set(effects.map(({ what }) => redactText(what)))];
  return [`If you accept this, ${said.length === 1 ? "this happens" : "these things happen"}:`, ...said.map((what) => `- ${what}`)].join("\n");
}

/** Whether finished work waits only for the owner's yes. Nothing runs in it, so it holds up no work whose area is not known to be the same. */
export function waitsForOwner(session: Pick<Session, "id" | "projectId" | "agentTurn">): boolean {
  const item = session.agentTurn?.state === "idle" ? findDecisionByKey(session.projectId, `accept:${session.id}:${session.agentTurn.endedAt}`) : undefined;
  return item?.status === "open" && Boolean(item.decision?.mustAsk?.length);
}
