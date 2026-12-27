/**
 * A change to a protected file (`diffHardStopPaths`, lib/playbooks/owner-review.ts) as one more thing only a person may
 * allow, asked in the day's one question like the rest of the must-ask list (decision 0066). Every protected file still
 * needs the person's own yes; only where and when it is asked changed: the owners never settle it (settle.ts leaves it
 * open), and an account of the operator, an owner or a delegate never answers it (`personAnswered`).
 *
 * The words are for a person who does not program: what changes for them and what could go wrong. File names stay in the
 * question's details.
 */
import { createHash } from "node:crypto";

import type { ChangedFile, MustAskEffect } from "./effects";
import { PROTECTED_KEY } from "./when";

export { isProtectedEffect, PROTECTED_KEY } from "./when";

interface Kind {
  /** Lower is more serious; the day's question lists the most serious first. */
  rank: number;
  what: string;
  risk: string;
}

const KINDS: ReadonlyArray<{ test: (path: string) => boolean; kind: Kind }> = [
  {
    test: (path) => /^lib\/autonomy\/(?:policy|policy-store|policy-intent|hard-stops)\.ts$|^lib\/playbooks\/owner-review\.ts$/.test(path),
    kind: { rank: 1, what: "The list of what always needs your yes, or the code that decides when the app asks you, would change.", risk: "If this is wrong, the app could stop asking you about things you wanted to decide yourself." }
  },
  {
    test: (path) => /^docs\/security\/policy\.md$/i.test(path),
    kind: { rank: 2, what: "The security rules that the owners and the agents follow would change.", risk: "If the new rules are weaker, agents could be allowed to do things you did not want." }
  },
  {
    test: (path) => /^docs\/security\/host-safety-list\.md$/i.test(path),
    kind: { rank: 2, what: "The list of things agents must never do on this computer would change.", risk: "If something is taken off the list, agents are no longer warned against doing it on this computer." }
  },
  {
    test: (path) => /^lib\/autonomy\/(?:decisions|decision-rules|who-accepted|acceptance-carry|continuations)\.ts$|^lib\/delegate\//.test(path),
    kind: { rank: 3, what: "Who may answer the app's questions, or whose yes counts, would change.", risk: "If this is wrong, someone else, or the app itself, could say yes in your place." }
  },
  {
    test: (path) => /^lib\/claude\/(?:oauth-token-store|auth-terminal-store|one-shot-login)\.ts$|^lib\/project-user-runtime\.ts$/.test(path),
    kind: { rank: 3, what: "How the app keeps and uses its logins and keys would change.", risk: "If this is wrong, a login or key could be used where it should not be, or be seen by someone who should not see it." }
  },
  {
    test: (path) => /(^|\/)\.gitattributes"?$/i.test(path),
    kind: { rank: 3, what: "A setting that controls how the app combines work would change.", risk: "It could change files when work is combined, without anyone seeing it." }
  },
  {
    test: (path) => /^"?(?:\.\/)?screens(?:\/|"?$)/i.test(path),
    kind: { rank: 5, what: "The approved design of a screen of the app would change.", risk: "The app could end up looking or working differently from the design you approved." }
  }
];

const GATE_CODE: Kind = { rank: 4, what: "The code that decides what the app does on its own, and when it asks you or the owners, would change.", risk: "If this is wrong, the app could do things without asking that you or the owners wanted to check first." };

/** What a change to this protected file means for a person, and how serious it is. */
export function protectedKind(path: string): Kind {
  return KINDS.find(({ test }) => test(path))?.kind ?? GATE_CODE;
}

/** Loads the list of protected files (`diffHardStopPaths`) when it is needed: that module loads much of the app, and the
 * modules of the must-ask list are loaded by it. */
export async function loadProtectedList(): Promise<ProtectedList> {
  return (await import("@/lib/playbooks/owner-review")).diffHardStopPaths;
}

export type ProtectedList = (files: readonly string[]) => string[];

/** The fingerprint of a protected file as it becomes: its mode and object id, or null where it is removed. */
export function protectedFingerprint(path: string, after: readonly [string, string | null] | null): string {
  return createHash("sha256").update(JSON.stringify([`${PROTECTED_KEY}${path}`, after])).digest("hex").slice(0, 32);
}

/**
 * One effect per changed protected file. A yes counts for the file as it becomes (its object id and mode, or its removal),
 * as for every check that names no place (`mustAskEffects`), so the same change asks once at the merge and at the door,
 * and any later change of the file asks again. The yes ends once that change is on `main` (spent.ts): putting back a
 * version allowed once asks again then.
 */
export function protectedEffects(files: readonly ChangedFile[], diffHardStopPaths: ProtectedList): MustAskEffect[] {
  return files.flatMap((file) => {
    if (!diffHardStopPaths([file.path]).length) return [];
    const key = `${PROTECTED_KEY}${file.path}`;
    const after = file.after ? ([file.after.mode, file.after.id ?? file.after.text ?? null] as const) : null;
    return [{ item: "rules" as const, key, what: protectedKind(file.path).what, fingerprint: protectedFingerprint(file.path, after), path: file.path }];
  });
}
