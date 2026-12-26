/**
 * Asks the owner before finished or combined work does something on the must-ask list. An effect stays open until a
 * person said yes to exactly that effect for this session: an account of the operator or a delegate does not count, nor
 * does an answer to an earlier version of it, or anything a plan, a report or a change-log line says.
 */
import { createHash } from "node:crypto";

import { getLogger, serializeError } from "@/lib/logging/logger";
import { findDecisionByKey, getSessionById, listAttentionItems } from "@/lib/mock-db";
import { redactText } from "@/lib/playbooks/text";
import type { AttentionItem, Session } from "@/lib/types";

import { allowedMustAsk, MUST_ASK_YES } from "./answers";
import { mustAskEffects } from "./effects";
import type { MustAskEffect } from "./effects";
import { readChangedFiles } from "./read";
import type { ReadGit } from "./read";

const logger = getLogger("must-ask");

export const mustAskRule = (effects: readonly MustAskEffect[]) => `must_ask:${effects[0].item}`;

/** This app's own secrets, so that one of them in a changed file is found whatever it looks like. They are only compared. */
function ownSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.entries(env).flatMap(([name, value]) => (value && value.length >= 12 && /SECRET|PASSWORD|_KEY$|TOKEN/.test(name) ? [value.trim()] : []));
}

/** What this change would do that needs the owner and has no yes yet. A change that cannot be read is such a thing itself. */
export async function openMustAsk(session: Pick<Session, "id" | "projectId">, git: ReadGit, change: { from: string; to: string; tree?: string } | undefined): Promise<MustAskEffect[]> {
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
  // Only this session's: a yes from other work was about the state of the code then.
  const asked = listAttentionItems({ projectIds: [session.projectId] }).filter((item) => (item.decision?.action as { sessionId?: string } | undefined)?.sessionId === session.id);
  const allowed = new Set(allowedMustAsk(asked).map(({ fingerprint }) => fingerprint));
  const open = effects.filter(({ fingerprint }) => !allowed.has(fingerprint));
  logger.info("change checked against the must-ask list", { projectId: session.projectId, sessionId: session.id, effects: effects.map(({ key }) => key), open: open.length });
  return open;
}

/**
 * Whether only a person may choose this option: where it lets something on the list happen, and where it accepts work
 * that is held until a person accepts it. Any account may send such work back.
 */
export function needsPersonToChoose(item: Pick<AttentionItem, "decision">, optionId: string): boolean {
  if (!item.decision || !MUST_ASK_YES.has(optionId)) return false;
  const { action, mustAsk } = item.decision;
  const held = action.type === "accept_work" && getSessionById(action.sessionId)?.integrationState?.reacceptanceRequired;
  return Boolean(mustAsk?.length || held);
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
