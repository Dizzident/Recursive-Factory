/**
 * Every reason a merge is held for a person, besides what on the must-ask list it would make take effect (decision 0066,
 * "One place for a held merge"). Each is stored with the hold as an effect of its own, so that the day's one question
 * shows it in the app's own words and a person's yes there answers exactly the reasons it showed, for exactly the commit
 * and result the hold names (`mergeYeses`, lib/must-ask/spent.ts). At the merge they are worked out again; one that was
 * not shown and answered holds the merge again.
 */
import { createHash } from "node:crypto";

import { redactText } from "@/lib/playbooks/text";

import type { MustAskEffect } from "./effects";
import { ownerWords } from "./owner-words";

export const HOLD_KEY = "held:";
/** How a file an owner's escalation names is written in its salt. */
export const ESCALATION_FILE = "file:";

export type HoldReasonKind = "escalated" | "unread" | "unshown" | "unanswered" | "needs_person" | "kept_out" | "not_reviewed" | "unchecked" | "carries_refused";

/** The app's own sentence for each reason, for a person who does not program. */
const WHAT: Record<HoldReasonKind, string> = {
  escalated: "The owners cannot settle this change themselves and leave it to you.",
  unread: "The app could not read all of this change, so nobody could check all of it.",
  // Files the app read whole that did not fit in what an owner was shown at the merge, even in further passes, and that no
  // other owner of them saw whole and approved (`unseenForRoom`, lib/integration-review.ts).
  unshown: "Part of this change did not fit in what one of its owners was shown, so that owner did not check all of it.",
  unanswered: "The owners left questions about this work for you, and they have not been answered yet.",
  needs_person: "This work needs your own yes, and you have not given it for this version.",
  kept_out: "You kept this work out before, or it could not be given back to an agent. If you allow it now, it is added.",
  not_reviewed: "No owner could look at this change.",
  unchecked: "The app could not check everything about this change. It tries again by itself, and adds nothing meanwhile.",
  carries_refused: "This work contains other work you said no to. It cannot be added while it contains that work."
};

/** The sentence when the reason names one owner. */
const WHAT_OF: Partial<Record<HoldReasonKind, (about: string) => string>> = {
  not_reviewed: (about) => `${about} could not look at this change.`
};

/** What could go wrong, per reason. */
export const HOLD_RISKS: Record<HoldReasonKind, string> = {
  escalated: "If the owners' concern is right, the change could do something you did not want.",
  unread: "The app cannot tell what the part it could not read does.",
  unshown: "What that owner did not see could be something that needs you.",
  unanswered: "If what the owners asked about is a real problem, it goes in without an answer.",
  needs_person: "If this is wrong, work you did not accept goes in.",
  kept_out: "If you still do not want it, it goes in anyway.",
  not_reviewed: "Nobody but the agent that wrote it has looked at it.",
  unchecked: "What the app could not check could be something that needs you.",
  carries_refused: "If it were added, work you said no to would go in with it."
};

/**
 * One reason as an effect. `about` tells reasons of one kind apart (an owner's name, the questions left), and `salt` is
 * what makes another reason of the same kind a new one (the files that could not be read, the questions' ids).
 */
export function holdReason(kind: HoldReasonKind, options: { about?: string; detail?: string; salt?: readonly string[] } = {}): MustAskEffect {
  // An owner's name is the owner's own text: cleaned like the owners' words before it stands in the app's own sentence.
  const about = options.about === undefined ? "" : ownerWords(options.about, ABOUT_CHARS);
  const key = `${HOLD_KEY}${kind}${about ? `:${about}` : ""}`;
  return {
    item: "rules",
    key,
    what: about && WHAT_OF[kind] ? WHAT_OF[kind]!(about) : WHAT[kind],
    // Redacted when stored: it is shown to a person and kept with the hold.
    ...(options.detail ? { detail: redactText(options.detail).slice(0, HOLD_DETAIL_CHARS) } : {}),
    fingerprint: createHash("sha256").update(JSON.stringify([key, ...[...(options.salt ?? [])].sort()])).digest("hex").slice(0, 32),
    // Redacted when stored, as the detail is; compared only with what was stored the same way.
    salt: [...new Set((options.salt ?? []).map((part) => redactText(part)))].sort()
  };
}

/**
 * Whether a person who was shown `shown` was shown everything `reason` says: the same reason of the same kind and owner
 * (its key), naming nothing that one did not (its salt, such as the files and kinds of an owner's escalation, the same or
 * fewer). A record without its salt counts only with the very same fingerprint. Never for what no yes answers, and never
 * for "could not look": the owners must have looked at the result a yes is carried into. An owner's escalation counts only
 * where it names the files that owner looked at (`escalationKinds`, lib/integration-review.ts): one that names none, as
 * a record of older code, never carries.
 */
export function shownAlready(reason: MustAskEffect, shown: readonly MustAskEffect[]): boolean {
  if (answeredByNoYes(reason) || holdReasonKind(reason) === "not_reviewed") return false;
  // An owner's escalation counts as shown only where it names files, all of them named in the one shown, with the same
  // owner and the same structured kinds or fewer; one that names no file never carries to another result.
  if (holdReasonKind(reason) === "escalated" && !reason.salt?.some((part) => part.startsWith(ESCALATION_FILE))) return false;
  return shown.some((one) => one.fingerprint === reason.fingerprint || (one.key === reason.key && Array.isArray(one.salt) && Array.isArray(reason.salt) && reason.salt.every((part) => one.salt!.includes(part))));
}

/** At most this many characters of an owner's name in a reason. */
const ABOUT_CHARS = 80;

/** At most this many characters of a reason's detail, and of each line in it. */
export const HOLD_DETAIL_CHARS = 4000;
const LINE_CHARS = 300;

/** Lines for a reason's detail: each cut short on its own, so that a long one cannot push out the ones after it. */
export function detailLines(lines: readonly string[]): string {
  return lines.map((line) => (line.length > LINE_CHARS ? `${line.slice(0, LINE_CHARS - 1).trimEnd()}\u2026` : line)).join("\n");
}

export const isHoldReason = (effect: Pick<MustAskEffect, "key">): boolean => (effect.key ?? "").startsWith(HOLD_KEY);

export function holdReasonKind(effect: Pick<MustAskEffect, "key">): HoldReasonKind | undefined {
  if (!isHoldReason(effect)) return undefined;
  const kind = effect.key.slice(HOLD_KEY.length).split(":")[0] as HoldReasonKind;
  return kind in WHAT ? kind : undefined;
}

/**
 * Whether an owner is still missing from a held merge: no owner could look, or one of them could not, as the hold's open
 * reasons say (decision 0066, "The owners first"). Such a merge waits for that owner to try again, for at most
 * OWNERS_WAIT_DAYS from its first hold (lib/must-ask/main-door.ts), also when another owner escalated it: the person is
 * asked once, with every owner's view.
 */
export function ownerMissing(held: { effects: readonly Pick<MustAskEffect, "key">[]; owners?: { verdict: string } }): boolean {
  return held.owners?.verdict === "not_run" || held.effects.some((effect) => holdReasonKind(effect) === "not_reviewed");
}

/** After this many failures in a row to check a held merge, it is in the day's question, with no yes (decision 0066). */
export const UNCHECKED_ASK_AFTER = 3;

/** What the app could not check about a merge: checked again by itself, and asked about after UNCHECKED_ASK_AFTER failures. */
export const isUnchecked = (effect: Pick<MustAskEffect, "key">): boolean => holdReasonKind(effect) === "unchecked";

/** Work that contains other work a person said no to (decision 0066, "Held work carried in by other work"). */
export const carriesRefused = (effect: Pick<MustAskEffect, "key">): boolean => holdReasonKind(effect) === "carries_refused";

/** The detail of a `carries_refused` reason: which session's commit the work contains (`holdRefusedCarry`, lib/integration.ts). */
export const refusedCarryDetail = (sessionId: string, commit: string) => `Session ${sessionId}, commit ${commit}.`;

/**
 * What a hold of work that contains refused work stores where other holds store the merge result: nothing was combined
 * (`holdRefusedCarry`, lib/integration.ts), so it names none.
 */
export const NOT_COMBINED = "not-combined:";
export const notCombined = (commit: string) => `${NOT_COMBINED}${commit}`;

/** The session and commit a `carries_refused` reason names; undefined for any other reason, or a detail of older form. */
export function refusedCarried(effect: Pick<MustAskEffect, "key" | "detail">): { sessionId: string; commit: string } | undefined {
  if (!carriesRefused(effect)) return undefined;
  const found = /^Session (\S+), commit ([0-9a-f]{40}(?:[0-9a-f]{24})?)\.$/.exec(effect.detail ?? "");
  return found ? { sessionId: found[1]!, commit: found[2]! } : undefined;
}

/** Reasons no yes in the day's question answers: what the app could not check, and work that contains work a person refused. */
export const answeredByNoYes = (effect: Pick<MustAskEffect, "key">): boolean => isUnchecked(effect) || carriesRefused(effect);

/**
 * The reasons of one held merge, bound to its session and the commit it would combine: a yes to the same reason of
 * another held merge, in the same question or another, never answers them, and "Send one back" leaves the others allowed.
 */
export function boundReasons(reasons: readonly MustAskEffect[], at: { sessionId: string; commit: string }): MustAskEffect[] {
  return reasons.map((reason) => (isHoldReason(reason) ? { ...reason, fingerprint: createHash("sha256").update(JSON.stringify(["merge", reason.fingerprint, at.sessionId, at.commit])).digest("hex").slice(0, 32) } : reason));
}
