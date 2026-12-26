/**
 * The daily digest's one line about automatic updates (docs/decisions/0061-unattended-updates.md): the app's moves of
 * the default branch in the last day, and for Recursive Factory itself the server's updates from the host updater's
 * list (lib/host-updater/status.ts). Nothing when neither happened nor waits.
 */
import { readMainMoveRecord } from "@/lib/auto-update/main-move";
import { FAILURE_TEXT, readUpdaterHistory } from "@/lib/host-updater/status";
import { TEMPLATE_PROJECT_ID } from "@/lib/playbooks/templates";

const DAY_MS = 24 * 60 * 60_000;

export function autoUpdateDigestLines(projectId: string, now: Date = new Date()): string[] {
  const since = now.getTime() - DAY_MS;
  const parts: string[] = [];
  const record = readMainMoveRecord(projectId);
  const moves = (record.moves ?? []).filter((move) => Date.parse(move.at) >= since);
  if (moves.length) {
    parts.push(`main moved ${moves.length === 1 ? "once" : `${moves.length} times`}, last to ${moves.at(-1)!.to.slice(0, 7)}`);
  } else if (record.phase === "refused" && record.at && Date.parse(record.at) >= since) {
    parts.push(`main was not moved: ${record.reason ?? "it needs a person"}`);
  }
  if (projectId === TEMPLATE_PROJECT_ID) {
    const history = readUpdaterHistory(now.getTime());
    if (history.state === "history") {
      const recent = history.updates.filter((update) => Date.parse(update.startedAt) >= since);
      const deployed = recent.filter((update) => update.result === "deployed");
      const failed = recent.filter((update) => update.result !== "deployed");
      if (deployed.length) parts.push(`the server was updated ${deployed.length === 1 ? "once" : `${deployed.length} times`}, now ${deployed[0]!.to.slice(0, 7)}`);
      if (failed.length) {
        const reason = failed[0]!.reason;
        parts.push(`${failed.length} update${failed.length === 1 ? "" : "s"} went back or did not start${reason ? ` (newest: ${FAILURE_TEXT[reason]})` : ""}`);
      }
    }
  }
  return parts.length ? [`Automatic updates in the last day: ${parts.join("; ")}.`] : [];
}
