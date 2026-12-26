/**
 * Finds what combined work does on the must-ask list. An effect stays open until a person said yes to exactly that effect
 * in this project (`allowedFingerprints`): an account of the operator, an owner or a delegate does not count, nor does an
 * answer to an earlier version of it, or anything a plan, a report or a change-log line says. What takes effect at the
 * merge into rf/integration stops the merge (`takesEffectAtMerge`); the rest stops `main` and deploys (main-door.ts).
 */
import { createHash } from "node:crypto";

import { detectHardStops } from "@/lib/autonomy/policy";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { findDecisionByKey, getSessionById, listAttentionItems, listAutopilotAudit } from "@/lib/mock-db";
import { redactText } from "@/lib/playbooks/text";
import type { ActorKind, AttentionItem, IntegrationState, Session } from "@/lib/types";

import { allowedMustAsk, MUST_ASK_YES } from "./answers";
import { mustAskEffects } from "./effects";
import type { MustAskEffect } from "./effects";
import { TEST_HELPER } from "./places";
import { readChangedFiles } from "./read";
import type { ReadGit } from "./read";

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
    effects = files && mustAskEffects(files, ownSecrets());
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
  const answered = options.personOnly ? allowedFingerprints(session.projectId) : answeredFingerprints(session.projectId);
  const open = effects.filter(({ fingerprint }) => !answered.has(fingerprint));
  logger.info("change checked against the must-ask list", { projectId: session.projectId, sessionId: session.id, effects: effects.map(({ key }) => key), open: open.length });
  return open;
}

/**
 * Every effect a person said yes to in this project, by fingerprint. A fingerprint is of the check, the file, the place and
 * what it was and becomes (`mustAskEffects`), so a yes counts until that effect changes, whichever work brings it.
 */
export function allowedFingerprints(projectId: string): Set<string> {
  return new Set(allowedMustAsk(listAttentionItems({ projectIds: [projectId] })).map(({ fingerprint }) => fingerprint));
}

/** How many audit entries are read for the changes the owners settled; older ones are not found, so their effects ask again. */
const AUDIT_DEPTH = 5000;

/**
 * Every effect a person said yes to, and every one the owners settled (settle.ts, recorded with the fingerprints of what
 * they settled, lib/autonomy/skipped-questions.ts), in this project. The owners settle an effect only when they did so
 * twice for one session: on the finished work and again on its exact merge (decision 0057).
 */
export function answeredFingerprints(projectId: string): Set<string> {
  const known = allowedFingerprints(projectId);
  const stages = new Map<string, Set<string>>();
  for (const entry of listAutopilotAudit(projectId, AUDIT_DEPTH)) {
    const { where, sessionId, fingerprints } = entry.refs ?? {};
    if (entry.ruleId !== "owners_settled_rule" || !sessionId || (where !== "Finished work" && where !== "Merge")) continue;
    for (const fingerprint of fingerprints?.split(",") ?? []) {
      if (!fingerprint) continue;
      const seen = stages.get(`${sessionId}\0${fingerprint}`) ?? new Set<string>();
      seen.add(where);
      stages.set(`${sessionId}\0${fingerprint}`, seen);
      if (seen.size === 2) known.add(fingerprint);
    }
  }
  return known;
}

/**
 * Files whose change takes effect as soon as it is on rf/integration, before any deploy: the owners and builders read
 * documents and instructions from there, GitHub runs its checks on every push of rf/** (the workflows, the image they
 * build, and what `npm ci` and the tests run), and the operator, the updater and the deploys run the scripts.
 */
const AT_MERGE: readonly RegExp[] = [
  /^docs\//,
  /(?:^|\/)(?:AGENTS|CLAUDE)(?:\.local)?\.md$/i,
  /^\.claude\//,
  /^\.github\//,
  /^scripts\//,
  /(?:^|\/)(?:Dockerfile[^/]*|\.dockerignore)$/i,
  /(?:^|\/)(?:package(?:-lock)?|npm-shrinkwrap)\.json$/,
  /(?:^|\/)\.npmrc$/,
  /^(?:vite|vitest)\.(?:config|workspace)\.[^/]+$/,
  TEST_HELPER,
  /(?:^|\/)node_modules\//,
  /(?:^|\/)\.gitattributes$/i
];

/**
 * Whether an effect takes effect at the merge into rf/integration, so that it has to stop the merge itself. Everything
 * else takes effect only when it is deployed, and stops `main` and the deploys instead (main-door.ts). An effect without
 * a file, or with a name git had to quote, counts as one at the merge; so does what could not be read, and a secret in
 * the code, which is out once rf/integration is pushed to GitHub (`takesEffectWhenPushed`).
 */
export function takesEffectAtMerge(effect: Pick<MustAskEffect, "path" | "key">): boolean {
  const { path } = effect;
  return !path || path.startsWith('"') || takesEffectWhenPushed(effect) || AT_MERGE.some((pattern) => pattern.test(path));
}

/**
 * Whether an effect is out as soon as a branch with it is pushed to GitHub, where the repository may be public: a secret
 * in the code, or a file that could not be read and might hold one. Finished work with such an effect is asked about
 * before it is accepted, because accepting it pushes its branch (lib/session-lifecycle.ts).
 */
export function takesEffectWhenPushed(effect: Pick<MustAskEffect, "key">): boolean {
  return /^(?:secret|unread):/.test(effect.key ?? "");
}

/** What a session keeps about its merges that were held, whatever happens to it next. */
export function keptHolds(state: IntegrationState | undefined): Partial<IntegrationState> {
  const { holds, objectedOwnerIds, operatorReaccepted } = state ?? {};
  return { ...(holds === undefined ? {} : { holds }), ...(objectedOwnerIds ? { objectedOwnerIds } : {}), ...(operatorReaccepted ? { operatorReaccepted } : {}) };
}

/** One more hold of a session's merge, and the owners who did not approve it. */
export function heldAgain(state: IntegrationState | undefined, objected: readonly string[] = []): Partial<IntegrationState> {
  // Work held before holds were counted: how often is not known, so it stays uncounted and only a person accepts it.
  const uncounted = state?.holds === undefined && Boolean(state?.personMustAccept || state?.reacceptanceRequired);
  return { ...(uncounted ? {} : { holds: (state?.holds ?? 0) + 1 }), objectedOwnerIds: [...new Set([...(state?.objectedOwnerIds ?? []), ...objected])] };
}

/**
 * Whether this account may accept finished work of the session after its merge was held. The operator may once, after one
 * hold; after a second one, or for any other account that is not a person's, only a person may. The merge is then
 * reviewed under the rules of `reviewMergedChange` for work a person did not accept.
 */
export function mayReaccept(session: Pick<Session, "integrationState" | "agentTurn"> | undefined, kind: ActorKind | undefined): boolean {
  if (kind === "person") return true;
  const state = session?.integrationState;
  if (!state?.personMustAccept && !state?.reacceptanceRequired) return true;
  // The agent itself asked for a person, which another question can stand before.
  if (detectHardStops(session?.agentTurn?.lastText ?? "").includes("agent_requested")) return false;
  return kind === "operator" && state.holds === 1 && !(state.reacceptanceRequired && state.operatorReaccepted);
}

/**
 * Whether only a person may choose this option: where it lets something on the list happen, and where it accepts work
 * whose merge was held and that this account may not accept (`mayReaccept`). Any account may send such work back.
 */
export function needsPersonToChoose(item: Pick<AttentionItem, "decision">, optionId: string, kind?: ActorKind): boolean {
  if (!item.decision || !MUST_ASK_YES.has(optionId)) return false;
  const { action, mustAsk, ruleId } = item.decision;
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
