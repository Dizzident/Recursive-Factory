/**
 * The app's side of the host updater's failures (docs/HOST_UPDATER.md): one attention item on the factory's own project
 * for each update that did not go through, and for a newer version that waits for a person, built from fixed sentences
 * and validated fields of the updater's files (lib/host-updater/status.ts), never from free text.
 */
import { FAILURE_TEXT, readUpdaterHistory, readUpdaterStatus } from "@/lib/host-updater/status";
import type { UpdateRecord, UpdaterOutcome } from "@/lib/host-updater/status";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { createAttentionItem, getProjectById, readMetadataValue, writeMetadataValue } from "@/lib/mock-db";
import { TEMPLATE_PROJECT_ID } from "@/lib/playbooks/templates";

const logger = getLogger("host-updater.notices");

/** Ids of the updates and waits already raised, newest last: an item a person dismissed is not raised again. */
export const NOTICED_KEY = "host_updater_noticed";
const MAX_NOTICED = 100;


const short = (commit: string) => commit.slice(0, 7);
const minute = (time: string) => `${time.slice(0, 16).replace("T", " ")} UTC`;
const SERVER_LOG = "Read why on the server: journalctl --user -u recursive-factory-updater, and the updater's log (docs/HOST_UPDATER.md).";

function readNoticed(): string[] {
  try {
    const stored = JSON.parse(readMetadataValue(NOTICED_KEY) ?? "[]") as unknown;
    return Array.isArray(stored) ? stored.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

function failureNotice(record: UpdateRecord) {
  const reason = FAILURE_TEXT[record.reason!];
  const restored = record.dataRestored
    ? ` The database was put back to the backup taken when the update began (${minute(record.startedAt)}): what the app recorded after that is in ${record.savedCopy} in the backups folder of the data volume, not in the running app.`
    : "";
  if (record.result === "aborted") {
    return {
      severity: "warning" as const,
      title: `Server update to ${short(record.to)} not started: ${reason}`,
      detail: `The updater stopped before it started the new version, so ${short(record.from)} kept running and nothing was undone. It does not try ${short(record.to)} again by itself; a newer commit on main is tried.`,
      recommendation: `${SERVER_LOG} Fix it in a new commit.`
    };
  }
  if (record.result === "rollback_failed") {
    return {
      severity: "critical" as const,
      title: `Server update to ${short(record.to)} failed and going back did not finish`,
      detail: `The update from ${short(record.from)} began at ${minute(record.startedAt)} and failed: ${reason}. Going back to ${short(record.from)} did not finish: the app could not be stopped, the database could not be put back, ${short(record.from)} did not start, its agent host did not come back or the network check failed (the updater's log says which). When ${short(record.from)} could not run on its data, the updater started ${short(record.to)} again with new tasks held; the running version is on the factory's project page.${restored} New tasks are held in every project. Automatic updates stop until a person clears them on the server.`,
      recommendation: `A person must look at the server now. ${SERVER_LOG}`
    };
  }
  return {
    severity: "warning" as const,
    title: `Server update to ${short(record.to)} rolled back: ${reason}`,
    detail: `The update from ${short(record.from)} began at ${minute(record.startedAt)}. The app runs ${short(record.from)} again since ${minute(record.endedAt)}.${restored} New tasks are held in every project (Autonomy page, "Hold new tasks"). The updater does not try ${short(record.to)} again by itself; a newer commit on main is tried.`,
    recommendation: `${SERVER_LOG} Fix it in a new commit, then release "Hold new tasks".`
  };
}

const WAIT_NOTICES: Partial<Record<UpdaterOutcome, (candidate: string) => { severity: "warning" | "critical"; title: string; detail: string; recommendation: string }>> = {
  needs_person: (candidate) => ({
    severity: "warning",
    title: `Server update to ${short(candidate)} waits for a person`,
    detail: `Since the running version, main changed files that run on the server itself and are never deployed without a person: the compose file, the Dockerfile, .dockerignore, .env files, the updater, the deploy scripts, the network check, the CI workflows or anything under .data; or it added or changed a link or a submodule.`,
    recommendation: `A person reads the changes to those files, and if they are right runs on the server: recursive-factory-updater --accept ${candidate} (docs/HOST_UPDATER.md).`
  }),
  stopped_after_failures: (candidate) => ({
    severity: "critical",
    title: "Automatic server updates stopped after three failed updates in a row",
    detail: `The last one tried ${short(candidate)}. The updater tries nothing more until a person clears the failures on the server.`,
    recommendation: `${SERVER_LOG} After the fix is on main, run on the server: recursive-factory-updater --clear-failures.`
  })
};

/** Raises what is new since the last call. Returns how many items it raised. Never throws. */
export function raiseHostUpdateNotices(now: number = Date.now()): number {
  try {
    if (!getProjectById(TEMPLATE_PROJECT_ID)) return 0;
    const noticed = readNoticed();
    const raised: string[] = [];
    let items = 0;
    const history = readUpdaterHistory(now);
    const failed = history.state === "history" ? history.updates.filter((record) => record.result !== "deployed") : [];
    const status = readUpdaterStatus(now);
    const report = status.state === "report" && !status.stale ? status.report : undefined;
    const stopId = report?.outcome === "stopped_after_failures" && report.candidate ? `stopped_after_failures:${report.candidate}` : undefined;
    for (const record of failed.reverse()) {
      if (noticed.includes(record.id)) continue;
      const notice = failureNotice(record);
      // The failure that stopped the updates says so itself: one notice, not two.
      if (stopId && record.to === report!.candidate && !noticed.includes(stopId)) {
        notice.severity = "critical";
        notice.detail += " It was the third failed update in a row: automatic updates stopped until a person clears them on the server (recursive-factory-updater --clear-failures).";
        raised.push(stopId);
      }
      createAttentionItem({ projectId: TEMPLATE_PROJECT_ID, link: `/projects/${TEMPLATE_PROJECT_ID}`, ...notice });
      raised.push(record.id);
      items++;
    }
    if (report?.candidate) {
      const notice = WAIT_NOTICES[report.outcome];
      const id = `${report.outcome}:${report.candidate}`;
      if (notice && !noticed.includes(id) && !raised.includes(id)) {
        createAttentionItem({ projectId: TEMPLATE_PROJECT_ID, link: `/projects/${TEMPLATE_PROJECT_ID}`, ...notice(report.candidate) });
        raised.push(id);
        items++;
      }
    }
    if (raised.length) writeMetadataValue(NOTICED_KEY, JSON.stringify([...noticed, ...raised].slice(-MAX_NOTICED)));
    return items;
  } catch (error) {
    logger.warn("host update notices could not be raised", { error: serializeError(error) });
    return 0;
  }
}
