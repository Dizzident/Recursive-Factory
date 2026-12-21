import type { ReactNode } from "react";

import type { DispatcherSummary } from "@/lib/dispatch/summary";

const time = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

/** What the dispatcher is waiting for, how much is queued and when it looks again. */
export function DispatcherStatusPanel({ summary, checkButton }: { summary: DispatcherSummary; checkButton?: ReactNode }) {
  return (
    <article className="rf-panel space-y-3 p-5" id="dispatcher">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg uppercase tracking-wider text-accent">Work queue</h2>
        {checkButton}
      </div>
      <dl className="grid gap-4 text-sm md:grid-cols-3">
        <div>
          <dt className="text-[10px] uppercase tracking-wider text-muted">Queued tasks</dt>
          <dd className="text-2xl font-semibold">{summary.queueDepth}</dd>
          {summary.heldCount ? <dd className="text-xs text-muted">{summary.heldCount} on hold</dd> : null}
        </div>
        <div>
          <dt className="text-[10px] uppercase tracking-wider text-muted">Next check</dt>
          <dd>{summary.schedulerOff ? "Automatic checks are off" : summary.nextCheckAt ? time(summary.nextCheckAt) : "Not scheduled yet"}</dd>
          {summary.lastCheckAt ? <dd className="text-xs text-muted">Last check {time(summary.lastCheckAt)}</dd> : null}
        </div>
        <div>
          <dt className="text-[10px] uppercase tracking-wider text-muted">Waiting because</dt>
          <dd>{summary.reason ?? "Not checked yet."}</dd>
        </div>
      </dl>
    </article>
  );
}
