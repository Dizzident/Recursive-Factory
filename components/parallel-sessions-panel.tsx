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

/** One sentence per outcome of the host updater; its colour always comes with these words. */
export const UPDATER_MESSAGES: Record<UpdaterOutcome, { tone: "text-muted" | "text-warning" | "text-danger"; text: string }> = {
  up_to_date: { tone: "text-muted", text: "The server runs the newest tested version of main." },
  busy: { tone: "text-muted", text: "A newer version waits until no agent turn, merge, review, scheduled job or planning is running. The updater looks every 5 minutes." },
  quiescing: { tone: "text-warning", text: "A newer version waits: the app starts no new merge, scheduled job, review or planning until what runs has ended, for at most 90 minutes." },
  gave_up_waiting: { tone: "text-warning", text: "The app did not become idle in time, so it starts new work again. The updater asks again in 3 hours." },
  updating: { tone: "text-muted", text: "The server is being updated now. The app is away for about a minute while the new version starts." },
  rolled_back: { tone: "text-danger", text: "The last update failed and the earlier version runs again. The updater waits for a newer commit on main; the notice says why." },
  stopped_after_failures: { tone: "text-danger", text: "Automatic updates stopped after three failed updates in a row. A person clears them on the server, see docs/HOST_UPDATER.md." },
  needs_person: { tone: "text-warning", text: "A newer version changes files that run on the server itself. A person accepts it on the server, see docs/HOST_UPDATER.md." },
  ci_waiting: { tone: "text-muted", text: "A newer version waits for GitHub CI to pass on exactly that commit." },
  ci_failed: { tone: "text-warning", text: "GitHub CI did not pass on the newest commit of main, so it is not deployed. The updater waits for a newer commit." },
  github_unreachable: { tone: "text-warning", text: "The updater could not reach GitHub, so it did nothing. It tries again in 5 minutes." },
  switched_off: { tone: "text-warning", text: "Automatic updates are switched off on the server, see docs/HOST_UPDATER.md." },
  policy_off: { tone: "text-muted", text: "Automatic updates are off: Deploying is set to Ask me on the Autonomy page." },
  no_record: { tone: "text-warning", text: "Waiting: the updater does not know which version is running. Record it on the server, see docs/HOST_UPDATER.md." },
  hand_deploy_seen: { tone: "text-warning", text: "The running version was changed by hand, so the updater waits. Record it on the server, see docs/HOST_UPDATER.md." },
  main_rewritten: { tone: "text-danger", text: "main no longer contains the running version. The updater never goes back by itself; a person decides, see docs/HOST_UPDATER.md." },
  disk_low: { tone: "text-danger", text: "Not enough free disk space for an update, so none was started. Free some space on the server." },
  check_failed: { tone: "text-danger", text: "The updater could not check the app or the server, so it did nothing. Read its log on the server, see docs/HOST_UPDATER.md." },
  nothing_running: { tone: "text-danger", text: "At the last look no version of the app was running, so the updater did nothing. A person deploys by hand, see docs/HOST_UPDATER.md." },
  hand_deploy_running: { tone: "text-muted", text: "A deploy by hand is running on the server, so the updater waits for it to end." }
};

const utcMinute = (time: string) => `${time.slice(0, 16).replace("T", " ")} UTC`;

const RESULT_TEXT: Record<UpdateRecord["result"], string> = {
  deployed: "deployed",
  rolled_back: "rolled back",
  rollback_failed: "failed, and the earlier version did not come back",
  aborted: "not started"
};

/** One line per update: when, from which commit to which, and why one did not go through. */
function UpdateLine({ record }: { record: UpdateRecord }) {
  const extras = [record.hostUpdated ? "agent host replaced too" : "", record.dataRestored ? `database put back to the backup; later records kept in ${record.savedCopy}` : ""].filter(Boolean);
  return (
    <li className={record.result === "deployed" ? "text-muted" : "text-danger"}>
      {utcMinute(record.startedAt)}: {record.from.slice(0, 7)} to {record.to.slice(0, 7)}, {RESULT_TEXT[record.result]}
      {record.reason ? `: ${FAILURE_TEXT[record.reason]}` : ""}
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
        <p className="mt-1 text-sm text-muted">The updater status could not be read. Check the status file on the server, see docs/HOST_UPDATER.md.</p>
      ) : status.stale ? (
        // The old outcome is left out, so it never looks current.
        <p className="mt-1 text-sm text-warning">
          The updater has not reported since {utcMinute(status.report.time)}. Check the timer on the server, see docs/HOST_UPDATER.md.
        </p>
      ) : (
        <>
          <p className={`mt-1 text-sm ${UPDATER_MESSAGES[status.report.outcome].tone}`}>{UPDATER_MESSAGES[status.report.outcome].text}</p>
          <p className="mt-1 text-xs text-muted">
            Checked {utcMinute(status.report.time)}
            {status.report.deployed ? ` • Running version ${status.report.deployed.slice(0, 7)}` : ""}
            {status.report.candidate ? ` • Waiting version ${status.report.candidate.slice(0, 7)}` : ""}
          </p>
          {status.report.savedCopies ? (
            <p className="mt-1 text-xs text-warning">
              Copies of the database left by failed updates: {status.report.savedCopies} ({status.report.savedCopiesMb} MB) in the backups folder of the data volume. They can hold records no other copy has, so they are kept until a person deletes them.
            </p>
          ) : null}
        </>
      )}
      {history?.state === "rejected" ? <p className="mt-1 text-xs text-muted">The list of updates could not be read.</p> : null}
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
