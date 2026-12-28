/**
 * The app's side of the host updater's failures (docs/HOST_UPDATER.md): one attention item on the factory's own project
 * for each update that did not go through, and for a newer version that waits for a person, built from fixed sentences
 * and validated fields of the updater's files (lib/host-updater/status.ts), never from free text.
 */
import { FAILURE_TEXT, readUpdaterHistory, readUpdaterStatus } from "@/lib/host-updater/status";
import type { UpdateRecord, UpdaterOutcome } from "@/lib/host-updater/status";
import { getLogger, serializeError } from "@/lib/logging/logger";
import { areNewTasksHeld } from "@/lib/dispatch/pause";
import { createAttentionItem, getProjectById, listAllProjects, listAttentionItems, readMetadataValue, writeMetadataValue } from "@/lib/mock-db";
import { noteOver, noteUnsure } from "@/lib/notices/store";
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

/** The condition key of each notice, so that it can close by itself once settled (`settleNotices`). */
const KEY_PREFIX = "host-update/";
const failureKey = (record: UpdateRecord) => `${KEY_PREFIX}failure/${record.id.toLowerCase()}`;
const WAIT_KEY_NAMES: Partial<Record<UpdaterOutcome, string>> = { needs_person: "needs-person", stopped_after_failures: "stopped", door_unchecked: "door-unchecked" };
const waitKey = (outcome: UpdaterOutcome, candidate: string) => `${KEY_PREFIX}${WAIT_KEY_NAMES[outcome]}/${candidate.slice(0, 12).toLowerCase()}`;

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

/**
 * Since when fresh reports say that the app could not check a new version (`door_unchecked`), across versions: the
 * panel says it at once, a notice only once it lasted DOOR_UNCHECKED_TELL_MS (it may clear by itself at the next look).
 */
export const DOOR_UNCHECKED_SINCE_KEY = "host_updater_door_unchecked_since";
export const DOOR_UNCHECKED_TELL_MS = 24 * 60 * 60_000;

function doorUncheckedLasted(report: { outcome: UpdaterOutcome; time: string } | undefined, now: number): boolean {
  if (!report) return false;
  const stored = readMetadataValue(DOOR_UNCHECKED_SINCE_KEY) ?? "";
  if (report.outcome !== "door_unchecked") {
    if (stored) writeMetadataValue(DOOR_UNCHECKED_SINCE_KEY, "");
    return false;
  }
  const since = Date.parse(stored);
  if (!Number.isFinite(since)) {
    writeMetadataValue(DOOR_UNCHECKED_SINCE_KEY, report.time);
    return false;
  }
  return now - since >= DOOR_UNCHECKED_TELL_MS;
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
  }),
  door_unchecked: () => ({
    severity: "warning",
    title: "For a day the live app was not updated: the app could not check the new version",
    detail: "A new version is ready, but for a day now the app could not check all of it: part of it could not be read, or was not made by the app. So the server keeps the version it has and installs nothing new. It looks again every 5 minutes, and installs the new version by itself once the app can check it.",
    recommendation: `${SERVER_PERSON} about this notice.`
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
    // A wait closed as over is forgotten, so that it is raised again if it comes back.
    const over = settleNotices(history.state === "history" ? history.updates : undefined, report, now);
    if (over.length) {
      const kept = noticed.filter((id) => !over.some((prefix) => id.startsWith(prefix)));
      noticed.splice(0, noticed.length, ...kept);
      writeMetadataValue(NOTICED_KEY, JSON.stringify(noticed));
    }
    for (const record of failed.reverse()) {
      if (noticed.includes(record.id)) continue;
      const notice = failureNotice(record);
      // The failure that stopped the updates says so itself: one notice, not two.
      if (stopId && record.to === report!.candidate && !noticed.includes(stopId)) {
        notice.severity = "critical";
        notice.detail += " It was the third failed update in a row, so automatic updates stopped until the person who looks after the server starts them again.";
        raised.push(stopId);
      }
      createAttentionItem({ projectId: TEMPLATE_PROJECT_ID, link: `/projects/${TEMPLATE_PROJECT_ID}`, key: failureKey(record), ...notice });
      raised.push(record.id);
      items++;
    }
    const lasted = doorUncheckedLasted(report, now);
    if (report?.candidate && (report.outcome !== "door_unchecked" || lasted)) {
      const notice = WAIT_NOTICES[report.outcome];
      const id = `${report.outcome}:${report.candidate}`;
      if (notice && !noticed.includes(id) && !raised.includes(id)) {
        const key = waitKey(report.outcome, report.candidate);
        // A wait the app closed as over that came back opens its notice again.
        const closed = listAttentionItems({ projectIds: [TEMPLATE_PROJECT_ID] }).find((item) => item.key === key && item.status === "cleared");
        createAttentionItem({ projectId: TEMPLATE_PROJECT_ID, link: `/projects/${TEMPLATE_PROJECT_ID}`, key, ...(closed ? { reopenItemId: closed.id } : {}), ...notice() });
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

const FAILURE_SETTLED =
  "A later update went live, no project holds new tasks any more, and automatic updates run: what this notice asked for is done.";
const NEEDS_PERSON_SETTLED = "The new version no longer waits for a person: it went live, or the server moved on to another version.";
const STOPPED_SETTLED = "Automatic updates run again.";
const DOOR_UNCHECKED_SETTLED = "The app can check the new version again, or the server moved on to another version.";
const SETTLED: Partial<Record<UpdaterOutcome, string>> = { needs_person: NEEDS_PERSON_SETTLED, stopped_after_failures: STOPPED_SETTLED, door_unchecked: DOOR_UNCHECKED_SETTLED };

/**
 * Closes the updater's notices whose cause is over, with the reason on each, and returns the start of the noticed id of
 * each wait it closed (`<outcome>:<first 12 digits of the version>`), so that a wait that comes back is raised again. A failure is over once a later update went live, no project holds new
 * tasks and updates neither stopped nor left nothing running; a wait once a fresh report shows another state in two
 * tests at least eight minutes apart (lib/notices/store.ts), or its version went live. Without a readable history or a
 * fresh report nothing closes, and a closing under way starts again.
 */
function settleNotices(updates: UpdateRecord[] | undefined, report: { outcome: UpdaterOutcome; candidate: string | null } | undefined, now: number): string[] {
  const open = listAttentionItems({ projectIds: [TEMPLATE_PROJECT_ID], status: "open" }).filter((item) => item.key?.startsWith(KEY_PREFIX) && item.kind !== "decision");
  if (!open.length) return [];
  const at = new Date(now);
  const over: string[] = [];
  let anyHeld: boolean | undefined;
  const held = () => (anyHeld ??= listAllProjects().some((project) => areNewTasksHeld(project.id)));
  for (const item of open) {
    const key = item.key!;
    const record = updates?.find((entry) => failureKey(entry) === key);
    if (key.startsWith(`${KEY_PREFIX}failure/`)) {
      const later = record && updates!.some((entry) => entry.result === "deployed" && entry.startedAt > record.startedAt);
      const running = report && report.outcome !== "stopped_after_failures" && report.outcome !== "nothing_running";
      if (later && running && !held()) noteOver(item.id, FAILURE_SETTLED, at, true);
      else noteUnsure(item.id);
      continue;
    }
    const outcome = (Object.keys(WAIT_KEY_NAMES) as UpdaterOutcome[]).find((name) => key.startsWith(`${KEY_PREFIX}${WAIT_KEY_NAMES[name]}/`));
    if (!outcome) continue;
    const candidate = key.slice(key.lastIndexOf("/") + 1);
    const wentLive = updates?.some((entry) => entry.result === "deployed" && entry.to.startsWith(candidate));
    const still = report?.outcome === outcome && report.candidate?.startsWith(candidate);
    if (wentLive || (report && !still)) {
      const result = noteOver(item.id, SETTLED[outcome]!, at, Boolean(wentLive));
      if (result === "closed") over.push(`${outcome}:${candidate}`);
    } else noteUnsure(item.id);
  }
  return over;
}
