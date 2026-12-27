/**
 * Finds what combined work does on the must-ask list. An effect stays open until a person said yes to exactly that effect
 * in this project (`allowedFingerprints`): an account of the operator, an owner or a delegate does not count, nor does an
 * answer to an earlier version of it, or anything a plan, a report or a change-log line says. What takes effect at the
 * merge into rf/integration stops the merge (`takesEffectAtMerge`); the rest stops `main` and deploys (main-door.ts).
 */
import { createHash } from "node:crypto";

import { detectHardStops } from "@/lib/autonomy/policy";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { findDecisionByKey, getSessionById } from "@/lib/mock-db";
import { redactText } from "@/lib/playbooks/text";
import type { ActorKind, AttentionItem, IntegrationState, Session } from "@/lib/types";

import { allowedBy, MUST_ASK_YES } from "./answers";
import { mustAskEffects } from "./effects";
import type { MustAskEffect } from "./effects";
import { PLACES } from "./places";
import { loadProtectedList, protectedEffects } from "./protected";
import { readChangedFiles } from "./read";
import { endUnwaiting, personYeses, settledSource, settledYeses, spentYeses } from "./spent";
import type { YesUse } from "./spent";
import type { ReadGit } from "./read";
import { NO_EFFECT_ENTRY, NO_EFFECT_SETTLES } from "./settle";

import { MAIN_DOOR_LATER } from "./when";
export { takesEffectAtMerge, takesEffectWhenPushed } from "./when";

const logger = getLogger("must-ask");

export const mustAskRule = (effects: readonly MustAskEffect[]) => `must_ask:${effects[0].item}`;

/** This app's own secrets, so that one of them in a changed file is found whatever it looks like. They are only compared. */
export function ownSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.entries(env).flatMap(([name, value]) => (value && value.length >= 12 && /SECRET|PASSWORD|_KEY$|TOKEN/.test(name) ? [value.trim()] : []));
}

/** What this change would do that needs the owner and has no person's yes yet. A change that cannot be read is such a thing itself. */
export async function openMustAsk(session: Pick<Session, "id" | "projectId">, git: ReadGit, change: { from: string; to: string; tree?: string } | undefined, options: { /** Only a person's yes takes an effect away, not the owners' settlement. */ personOnly?: boolean } = {}): Promise<MustAskEffect[]> {
  let effects: MustAskEffect[] | undefined;
  try {
    const files = change && (await readChangedFiles(git, change.from, change.to));
    // A protected file asks too, in the same question (decision 0066).
    effects = files && [...mustAskEffects(files, ownSecrets()), ...protectedEffects(files, await loadProtectedList())];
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
  const answered = options.personOnly ? allowedFingerprints(session.projectId, "merge") : answeredFingerprints(session.projectId, "merge");
  const open = effects.filter(({ fingerprint }) => !answered.has(fingerprint));
  logger.info("change checked against the must-ask list", { projectId: session.projectId, sessionId: session.id, effects: effects.map(({ key }) => key), open: open.length });
  return open;
}

/**
 * Every effect a person said yes to in this project, by fingerprint, that can be shown to wait still (spent.ts): the work
 * it was given for is still what it was given on, and its change has not reached main. A fingerprint is of the check, the
 * file, the place and what it was and becomes (`mustAskEffects`). A yes found to wait no more is stored as ended here.
 * `use`: which check asks (`spentYeses`).
 */
export function allowedFingerprints(projectId: string, use: YesUse = "door"): Set<string> {
  const waiting = endUnwaiting(projectId, personYeses(projectId));
  const spent = spentYeses(projectId, use);
  return new Set(waiting.flatMap(({ source, fingerprint }) => (spent.has(`${source}:${fingerprint}`) ? [] : [fingerprint])));
}

/** How many audit entries are read for the changes the owners settled; older ones are not found, so their effects ask again. */
const AUDIT_DEPTH = 5000;

/**
 * Every effect a person said yes to, and every one the owners settled (settle.ts, recorded with the fingerprints of what
 * they settled, lib/autonomy/skipped-questions.ts), in this project. The owners settle an effect only when they did so
 * twice for one session: on the finished work and again on its exact merge (decision 0057).
 */
/** The places the owners may settle today, as `path#name`. */
const SETTLE_PLACES = new Set(PLACES.filter(({ settle }) => settle).map(({ path, name }) => `${path}#${name}`));

export function answeredFingerprints(projectId: string, use: YesUse = "door"): Set<string> {
  const known = allowedFingerprints(projectId, use);
  // Evaluated each time, not stored: the finished-work stage is settled while the session is not completed yet.
  const settled = settledYeses(projectId, AUDIT_DEPTH);
  const spent = spentYeses(projectId, use);
  const stages = new Map<string, Set<string>>();
  for (const { sessionId, fingerprint, where, verdicts, places, waits } of settled) {
    if (where !== "Finished work" && where !== "Merge") continue;
    // Only what meets today's rules: every owner said "stricter" (or "changes no decision" while that counts), and only at
    // places the owners may settle today. A record of older code says neither, and then the matter is open again.
    if (!(verdicts === "stricter" || (verdicts === "mixed" && NO_EFFECT_SETTLES))) continue;
    if (!places || !places.split(",").every((place) => SETTLE_PLACES.has(place) || (NO_EFFECT_SETTLES && place.startsWith(NO_EFFECT_ENTRY)))) continue;
    // Only while the session's work is still what was settled, and not after its change reached main.
    if (!waits || spent.has(`${settledSource(sessionId)}:${fingerprint}`)) continue;
    const seen = stages.get(`${sessionId}\0${fingerprint}`) ?? new Set<string>();
    seen.add(where);
    stages.set(`${sessionId}\0${fingerprint}`, seen);
    if (seen.size === 2) known.add(fingerprint);
  }
  return known;
}

/** What a session keeps about its merges that were held, whatever happens to it next. */
export function keptHolds(state: IntegrationState | undefined): Partial<IntegrationState> {
  const { holds, objectedOwnerIds } = state ?? {};
  return { ...(holds === undefined ? {} : { holds }), ...(objectedOwnerIds ? { objectedOwnerIds } : {}) };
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
