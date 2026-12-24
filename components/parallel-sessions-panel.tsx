import Link from "next/link";

import type { UpdaterOutcome } from "@/lib/host-updater/status";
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
  up_to_date: { tone: "text-muted", text: "No new version on the server." },
  busy: { tone: "text-muted", text: "Skipped for now: the app is busy. The updater tries again in 15 minutes." },
  integration_attention: { tone: "text-warning", text: "Waiting: the integration branch needs attention. See Integration branch above." },
  no_record: { tone: "text-warning", text: "Waiting: the updater does not know which version is running. Record it on the server, see docs/HOST_UPDATER.md." },
  update_waiting: { tone: "text-warning", text: "A newer version is waiting. The updater only reports: deploy it by hand, see docs/HOST_UPDATER.md." },
  integration_unavailable: {
    tone: "text-warning",
    text: "The integration branch has work the server does not have yet, so the updater cannot compare the two. Update the server by hand, see docs/HOST_UPDATER.md."
  },
  check_failed: { tone: "text-danger", text: "The updater could not check the app or the server, so it did nothing. Read its log on the server, see docs/HOST_UPDATER.md." }
};

const utcMinute = (time: string) => `${time.slice(0, 16).replace("T", " ")} UTC`;

function ServerUpdates({ status }: { status: ParallelSummary["updater"] }) {
  if (!status || status.state === "missing") return null;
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
        </>
      )}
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

      <ServerUpdates status={summary.updater} />
    </article>
  );
}
