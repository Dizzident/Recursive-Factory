import Link from "next/link";

import { FAILURE_TEXT } from "@/lib/host-updater/status";
import type { UpdateRecord, UpdaterOutcome } from "@/lib/host-updater/status";
import type { ParallelSummary } from "@/lib/parallel/summary";
import { formatSeconds, INTEGRATION_STATUS_LABELS } from "@/lib/session-status";

const INTEGRATION_LABEL: Record<ParallelSummary["integration"]["status"], string> = {
  empty: "Nothing merged yet",
  merging: "Merging and checking",
  ready: "Ready",
  attention: "Needs attention"
};

/**
 * One message per outcome of the host updater, in plain words for a person who does not program: what happened, what it
 * means for them and what to do. Its colour always comes with these words. Where only the server's operator can act,
 * it says to tell them; it names no command, file or commit.
 */
const SERVER_PERSON = "Tell the person who looks after the server";
export const UPDATER_MESSAGES: Record<UpdaterOutcome, { tone: "text-muted" | "text-warning" | "text-danger"; text: string }> = {
  up_to_date: { tone: "text-muted", text: "The live app runs the newest tested version. Nothing to do." },
  busy: { tone: "text-muted", text: "A new version is ready. It is installed when no work is running, so nothing is cut off. Nothing to do: the server looks again every 5 minutes." },
  quiescing: { tone: "text-warning", text: "A new version is ready. The app lets running work finish and starts nothing new for at most 90 minutes, then the update starts. Nothing to do." },
  gave_up_waiting: { tone: "text-warning", text: "The app stayed busy too long, so the update waits and work goes on as usual. The server tries again in 3 hours. Nothing to do." },
  updating: { tone: "text-muted", text: "The live app is being updated now. It is away for about a minute while the new version starts. Nothing to do." },
  rolled_back: { tone: "text-danger", text: "The last update did not work, so the server went back to the version before. New tasks are on hold; the notice on the Dashboard says why and what to do." },
  stopped_after_failures: { tone: "text-danger", text: `Three updates in a row did not work, so automatic updates stopped. The live app keeps running. ${SERVER_PERSON}: they start the updates again.` },
  needs_person: { tone: "text-warning", text: `A new version changes how the server itself runs, so it is not installed by itself. The live app keeps its version. ${SERVER_PERSON}: they check it and let it through.` },
  ci_waiting: { tone: "text-muted", text: "A new version waits for its tests on GitHub to finish. Nothing to do." },
  ci_failed: { tone: "text-warning", text: "The tests on GitHub failed for the newest version, so it is not installed. The live app keeps its version and the server waits for a fixed one. Nothing to do." },
  github_unreachable: { tone: "text-warning", text: "The server could not reach GitHub, so nothing changed. It tries again in 5 minutes. Nothing to do." },
  switched_off: { tone: "text-warning", text: `Automatic updates are switched off on the server. The live app keeps its version. ${SERVER_PERSON} if they should be on.` },
  policy_off: { tone: "text-muted", text: "Automatic updates are off, because Deploying is set to Ask me on the Autonomy page. Set it to Automatically to turn them on." },
  no_record: { tone: "text-warning", text: `The server does not know which version is running, so it installs nothing. ${SERVER_PERSON}: they write down the running version.` },
  hand_deploy_seen: { tone: "text-warning", text: `Someone changed the live app by hand, so the server installs nothing by itself. ${SERVER_PERSON}: they write down the running version.` },
  main_rewritten: { tone: "text-danger", text: `The published code no longer contains the version that runs, so the server installs nothing and never goes back by itself. ${SERVER_PERSON}: they decide what happens.` },
  disk_low: { tone: "text-danger", text: `The server's disk is too full for an update, so none was started. The live app keeps running. ${SERVER_PERSON}: they free some space.` },
  check_failed: { tone: "text-danger", text: `The server could not check the app or itself, so it did nothing. If this lasts an hour, ${SERVER_PERSON.toLowerCase()}.` },
  nothing_running: { tone: "text-danger", text: `At the last look no version of the app was running, and the server does not start one by itself. ${SERVER_PERSON} at once.` },
  hand_deploy_running: { tone: "text-muted", text: "Someone is updating the live app by hand on the server, so the automatic update waits until that ends. Nothing to do." },
  door_waiting: { tone: "text-warning", text: "A new version holds work that waits for your answer to a question only you decide, so it is not installed yet. Answer the open question on the Dashboard; the server looks again every 5 minutes." },
  door_unchecked: { tone: "text-warning", text: `The app could not check all of a new version: part of it could not be read, or was not made by the app. So it is not installed yet. Nothing waits for your answer; the server looks again every 5 minutes. If this lasts a day, ${SERVER_PERSON.toLowerCase()}.` },
  door_unavailable: { tone: "text-warning", text: `The server could not ask the app whether the new version may go live, so it installed nothing. It tries again in 5 minutes. If this lasts a day, ${SERVER_PERSON.toLowerCase()}.` }
};

const utcMinute = (time: string) => `${time.slice(0, 16).replace("T", " ")} UTC`;

const RESULT_TEXT: Record<UpdateRecord["result"], string> = {
  deployed: "the live app was updated",
  rolled_back: "the update did not work, and the version before came back",
  rollback_failed: "the update did not work, and going back to the version before did not finish",
  aborted: "the update did not start"
};

/** One line per update: when, what happened, and why one did not go through. */
function UpdateLine({ record }: { record: UpdateRecord }) {
  const extras = [record.hostUpdated ? "the part that runs the agents was updated too" : "", record.dataRestored ? "the app's data went back to the copy made when the update began; what was recorded after that is kept in a separate copy" : ""].filter(Boolean);
  return (
    <li className={record.result === "deployed" ? "text-muted" : "text-danger"}>
      {utcMinute(record.startedAt)}: {RESULT_TEXT[record.result]}
      {record.reason ? `, because ${FAILURE_TEXT[record.reason]}` : ""}
      {extras.length ? ` (${extras.join("; ")})` : ""}
    </li>
  );
}

function ServerUpdates({ status, history }: { status: ParallelSummary["updater"]; history: ParallelSummary["updaterHistory"] }) {
  if (!status || status.state === "missing") return null;
  const updates = history?.state === "history" ? history.updates.slice(0, 5) : [];
  return (
    <div>
      <h3 className="text-xs font-bold uppercase tracking-wider text-muted">Server Updates</h3>
      {status.state === "rejected" ? (
        <p className="mt-1 text-sm text-muted">The server's update status could not be read. If this lasts, {SERVER_PERSON.toLowerCase()}.</p>
      ) : status.stale ? (
        // The old outcome is left out, so it never looks current.
        <p className="mt-1 text-sm text-warning">
          The server has not reported on updates since {utcMinute(status.report.time)}, so its automatic updates may have stopped. {SERVER_PERSON}.
        </p>
      ) : (
        <>
          <p className={`mt-1 text-sm ${UPDATER_MESSAGES[status.report.outcome].tone}`}>{UPDATER_MESSAGES[status.report.outcome].text}</p>
          <p className="mt-1 text-xs text-muted">Checked {utcMinute(status.report.time)}</p>
          {status.report.savedCopies ? (
            <p className="mt-1 text-xs text-warning">
              The server keeps {status.report.savedCopies} {status.report.savedCopies === 1 ? "copy" : "copies"} of the app&apos;s data from failed updates ({status.report.savedCopiesMb} MB), because they may hold records nothing else has. They are never deleted by themselves; {SERVER_PERSON.toLowerCase()} before deciding to delete them.
            </p>
          ) : null}
        </>
      )}
      {history?.state === "rejected" ? <p className="mt-1 text-xs text-muted">The list of past updates could not be read.</p> : null}
      {updates.length ? <ul className="mt-1 space-y-0.5 text-xs">{updates.map((record) => <UpdateLine key={record.id} record={record} />)}</ul> : null}
    </div>
  );
}

const BLOCKER_STATE = { not_started: "which has not started yet", in_progress: "which is in progress", ended: "which has since ended" } as const;

/** Why a batch waits, naming the session that holds it back. */
function Blocker({ projectId, blocker }: { projectId: string; blocker: NonNullable<ParallelSummary["waitingBatches"][number]["blockedBy"]> }) {
  if (blocker.state === "gone") {
    return (
      <>
        {blocker.lead} {blocker.sessionId}, which no longer exists. This is checked again at the next look at the queue.
      </>
    );
  }
  return (
    <>
      {blocker.lead}{" "}
      <Link href={`/projects/${projectId}/sessions/${blocker.sessionId}`} className="break-words text-accent">
        {blocker.title}
      </Link>
      , {BLOCKER_STATE[blocker.state]}.
    </>
  );
}

/** Sessions running now against the limit, what is waiting and why, and the state of the integration branch. */
export function ParallelSessionsPanel({ projectId, summary }: { projectId: string; summary: ParallelSummary }) {
  const { integration } = summary;
  return (
    <article className="rf-panel space-y-4 p-5" id="parallel-sessions">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg uppercase tracking-wider text-accent">Parallel sessions</h2>
        <span className="text-xs uppercase tracking-wider text-muted">
          {summary.running.length} of {summary.limit} running
          {summary.projectLimit > summary.limit ? ` (project limit ${summary.projectLimit}, held to the global cap of ${summary.globalCap})` : ""}
        </span>
      </div>

      {summary.running.length === 0 ? (
        <p className="text-sm text-muted">No session is working right now.</p>
      ) : (
        <ul className="space-y-1 text-sm">
          {summary.running.map((session) => (
            <li key={session.id}>
              <Link href={`/projects/${projectId}/sessions/${session.id}`} className="text-accent">
                {session.id}
              </Link>{" "}
              <span className="text-muted">
                {session.branchName ?? "shared checkout"}
                {session.areas?.length ? ` • ${session.areas.join(", ")}` : ""}
              </span>
            </li>
          ))}
        </ul>
      )}

      {summary.failedInstalls.total ? (
        <div>
          <h3 className="text-xs font-bold uppercase tracking-wider text-danger">Failed dependency installs ({summary.failedInstalls.total})</h3>
          <p className="mt-1 text-xs text-muted">Open a session and ask its agent to run npm ci and fix what it reports.</p>
          <ul className="mt-1 space-y-1 text-sm">
            {summary.failedInstalls.newest.map((session) => (
              <li key={session.id}>
                <Link href={`/projects/${projectId}/sessions/${session.id}`} className="text-accent">
                  {session.title}
                </Link>{" "}
                <span className="text-muted">— npm ci failed after {formatSeconds(session.durationMs)}</span>
              </li>
            ))}
          </ul>
          {summary.failedInstalls.total > summary.failedInstalls.newest.length ? (
            <p className="mt-1 text-xs text-muted">Showing the newest {summary.failedInstalls.newest.length}.</p>
          ) : null}
        </div>
      ) : null}

      <div>
        <h3 className="text-xs font-bold uppercase tracking-wider text-muted">Waiting</h3>
        {summary.waitingSessions.length === 0 && summary.waitingBatches.length === 0 ? (
          <p className="mt-1 text-sm text-muted">Nothing is waiting.</p>
        ) : (
          <ul className="mt-1 space-y-1 text-sm">
            {summary.waitingSessions.map((session) => (
              <li key={session.id}>
                <Link href={`/projects/${projectId}/sessions/${session.id}`} className="text-accent">
                  {session.title}
                </Link>{" "}
                <span className="text-muted">— {session.reason}</span>
              </li>
            ))}
            {summary.waitingBatches.map((batch) => (
              <li key={batch.taskIds.join(",")} className="break-words">
                {batch.title}{" "}
                <span className="text-muted">
                  ({batch.taskIds.join(", ")}) — {batch.blockedBy ? <Blocker projectId={projectId} blocker={batch.blockedBy} /> : batch.reason}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div>
        <h3 className="text-xs font-bold uppercase tracking-wider text-muted">Integration branch ({integration.branch})</h3>
        <p className="mt-1 text-sm">
          <span className={integration.status === "attention" ? "text-warning" : integration.status === "ready" ? "text-success" : "text-text"}>{INTEGRATION_LABEL[integration.status]}</span>
          {integration.mergedSessionIds.length ? <span className="text-muted"> • merged: {integration.mergedSessionIds.join(", ")}</span> : null}
          {integration.queuedSessionIds.length ? <span className="text-muted"> • queued: {integration.queuedSessionIds.join(", ")}</span> : null}
        </p>
        {integration.note ? <p className="mt-1 text-xs text-muted">{integration.note}</p> : null}
        {summary.integrationSessions.length ? (
          <ul className="mt-2 space-y-1 text-xs text-muted">
            {summary.integrationSessions.map((session) => (
              <li key={session.id}>
                {session.id}: {INTEGRATION_STATUS_LABELS[session.status]}
                {session.message ? ` — ${session.message}` : ""}
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      {summary.ci.length ? (
        <div>
          <h3 className="text-xs font-bold uppercase tracking-wider text-muted">GitHub CI</h3>
          <p className="mt-1 text-xs text-muted">Only runs started by a push are read. CI that is started by hand (workflow_dispatch) shows no new result here.</p>
          <ul className="mt-1 space-y-1 text-sm">
            {summary.ci.map((result) => (
              <li key={result.branch}>
                {result.branch}: <span className={result.passed ? "text-success" : "text-danger"}>{result.passed ? "Passing" : "Failing"}</span>
                <span className="text-muted">
                  {" "}
                  • {result.commit} • {result.at.slice(0, 16).replace("T", " ")} UTC •{" "}
                </span>
                <a href={result.url} target="_blank" rel="noreferrer" className="text-accent">
                  Run
                </a>
                {result.notRun ? (
                  <p className="text-xs">
                    <span className="text-warning">CI did not run</span>
                    <span className="text-muted"> — {result.notRun.reason} </span>
                    <a href={result.notRun.url} target="_blank" rel="noreferrer" className="text-accent">
                      Run that did not start
                    </a>
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <ServerUpdates status={summary.updater} history={summary.updaterHistory} />
    </article>
  );
}
