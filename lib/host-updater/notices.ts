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


const minute = (time: string) => `${time.slice(0, 16).replace("T", " ")} UTC`;
/**
 * The notices are for a person who does not program: what happened, what it means for them and what to do, with no
 * command, file or commit id. What only the server's operator can do is said as "tell the person who looks after the
 * server", and docs/HOST_UPDATER.md tells that person how.
 */
const SERVER_PERSON = "Tell the person who looks after the server";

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
    ? ` The app's data went back to the copy made when the update began (${minute(record.startedAt)}). What the app recorded after that is not lost: it is kept in a separate copy on the server, but the running app does not show it.`
    : "";
  if (record.result === "aborted") {
    return {
      severity: "warning" as const,
      title: `An update of the live app did not start: ${reason}`,
      detail: `The server stopped before it installed the new version, so the live app kept running as it was and nothing was undone. It does not try that version again; the next fixed version is tried by itself.`,
      recommendation: "Nothing to do now. If it happens again, tell the person who looks after the factory's code."
    };
  }
  if (record.result === "rollback_failed") {
    return {
      severity: "critical" as const,
      title: "An update of the live app failed, and going back did not finish",
      detail: `The update that began at ${minute(record.startedAt)} failed: ${reason}. The server then tried to go back to the version before, and that did not finish either. If the earlier version could not run, the server started the new one again with new tasks on hold, or none at all; the Server Updates part of the factory's project page says what runs now.${restored} New tasks are on hold in every project, and automatic updates stopped.`,
      recommendation: `${SERVER_PERSON} now: only they can look at the server and start updates again.`
    };
  }
  return {
    severity: "warning" as const,
    title: `An update of the live app did not work and was undone: ${reason}`,
    detail: `The update began at ${minute(record.startedAt)}. Since ${minute(record.endedAt)} the live app runs the version before again.${restored} New tasks are on hold in every project, so nothing new starts on a version that may be broken. The server does not try that version again; the next fixed version is tried by itself.`,
    recommendation: 'Tell the person who looks after the factory\'s code, so that they fix it. Once the fix is live, release "Hold new tasks" on the Autonomy page.'
  };
}

const WAIT_NOTICES: Partial<Record<UpdaterOutcome, () => { severity: "warning" | "critical"; title: string; detail: string; recommendation: string }>> = {
  needs_person: () => ({
    severity: "warning",
    title: "A new version waits for a person before it goes live",
    detail: "The new version changes how the server itself runs (its setup, its safety checks or the updater), and such a change is never installed without a person. The live app keeps its version until then.",
    recommendation: `${SERVER_PERSON}: they check the change and let it through.`
  }),
  stopped_after_failures: () => ({
    severity: "critical",
    title: "Automatic updates of the live app stopped after three failed updates in a row",
    detail: "The live app keeps running the version it has, but no new version is installed until a person starts the updates again.",
    recommendation: `${SERVER_PERSON}: once the fault is fixed, they start the updates again.`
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
        notice.detail += " It was the third failed update in a row, so automatic updates stopped until the person who looks after the server starts them again.";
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
        createAttentionItem({ projectId: TEMPLATE_PROJECT_ID, link: `/projects/${TEMPLATE_PROJECT_ID}`, ...notice() });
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
