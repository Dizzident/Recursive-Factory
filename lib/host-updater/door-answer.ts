/**
 * What `dist/host-update-door.js` (scripts/host-update-door.mjs) prints for the host updater (scripts/host-updater.sh,
 * `door_verdict`), apart from asking the door to main itself, so that it can be tested without a container.
 *
 * The first line is "DOOR-ALLOWED <candidate>" (code 0), "DOOR-WAITS <candidate>" (code 2) where a person's answer is
 * among what it waits for (an effect without a yes, held work), or "DOOR-UNCHECKED <candidate>" (code 3) where nothing it
 * waits for is a person's answer (what the app could not read or check, a step it did not make), then at most
 * MAX_REASONS reasons of at most REASON_CHARS characters each, so that the whole answer stays far below the 8 KB the
 * updater reads (more than that counts as no answer). Code 1 and no lines: the arguments are wrong, or the door answered
 * about another commit than the one asked about; the updater then installs nothing.
 */
import { HOLDS_REFUSED, HOLDS_WAITING, WAITS_FOR_YES } from "@/lib/must-ask/main-door";
import type { MainDoorVerdict } from "@/lib/must-ask/main-door";

const ID = /^[0-9a-f]{40}$/;
const PROJECT_ID = /^p-[a-z0-9_-]+$/;
export const MAX_REASONS = 10;
export const REASON_CHARS = 300;

export type DoorAsk = (input: { projectId: string; commit: string; main: string }) => Promise<MainDoorVerdict>;

/** Whether a reason of the door is one a person's answer ends: a must-ask effect without a yes, or work held for a person. */
const forAPerson = (reason: string) => reason.startsWith(WAITS_FOR_YES) || reason === HOLDS_WAITING || reason === HOLDS_REFUSED;

export async function doorAnswer(argv: readonly string[], ask: DoorAsk): Promise<{ code: 0 | 1 | 2 | 3; lines: string[] }> {
  const [projectId, deployed, candidate] = argv;
  if (argv.length !== 3 || !PROJECT_ID.test(projectId ?? "") || !ID.test(deployed ?? "") || !ID.test(candidate ?? "")) return { code: 1, lines: [] };
  const verdict = await ask({ projectId, commit: candidate, main: deployed });
  if (verdict.commit !== candidate) return { code: 1, lines: [] };
  const allowed = verdict.allowed === true;
  const reasons = verdict.reasons.map((reason) => `- ${reason.replace(/[^\x20-\x7e\u00a0-\uffff]+/g, " ").replace(/\s+/g, " ").trim().slice(0, REASON_CHARS)}`);
  const shown = reasons.slice(0, MAX_REASONS);
  if (reasons.length > MAX_REASONS) shown.push(`- and ${reasons.length - MAX_REASONS} more`);
  const [code, word] = allowed ? ([0, "DOOR-ALLOWED"] as const) : verdict.reasons.some(forAPerson) ? ([2, "DOOR-WAITS"] as const) : ([3, "DOOR-UNCHECKED"] as const);
  return { code, lines: [`${word} ${candidate}`, ...shown] };
}
