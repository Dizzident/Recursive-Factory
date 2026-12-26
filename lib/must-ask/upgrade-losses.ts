/**
 * What a data upgrade may delete, by step, written down before it runs: `{ "applyUpgradeToV40": ["rows of sessions"] }`
 * in upgrade-losses.json. An entry there is what a person is asked about when the work is accepted (effects.ts), and the
 * step may delete no more than its entry says, and only after a yes to exactly that entry (upgrade-guard.ts).
 */
import { createHash } from "node:crypto";

export const UPGRADE_LOSSES_FILE = "lib/must-ask/upgrade-losses.json";

const LOSS = /^(?:rows of|the table|the column) [\w.]{1,120}$/;

/** Undefined when the file does not say it in this form. */
export function readLosses(text: string): Map<string, string[]> | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const entries = Object.entries(value);
    if (!entries.every(([step, losses]) => /^applyUpgradeToV\d+$/.test(step) && Array.isArray(losses) && losses.length > 0 && losses.every((loss) => typeof loss === "string" && LOSS.test(loss)))) return undefined;
    return new Map(entries as Array<[string, string[]]>);
  } catch {
    return undefined;
  }
}

/** Of one step and exactly what it may delete; the same in the question and when the step runs. */
export function lossesFingerprint(step: string, losses: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify(["upgrade-losses", step, [...new Set(losses)].sort()])).digest("hex").slice(0, 32);
}
