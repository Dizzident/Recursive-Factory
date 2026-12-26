import type { ReactNode } from "react";

import { EmptyState } from "@/components/empty-state";
import { decidedLabel, describeActor, describeRule } from "@/lib/autonomy/labels";
import type { AutopilotAuditEntry } from "@/lib/types";

const KIND_LABEL: Record<Exclude<AutopilotAuditEntry["kind"], "decision_answered">, string> = {
  automatic: "Done automatically",
  decision_requested: "Asked you",
  blocked: "Stopped",
  recorded: "Recorded"
};

/** Recent automatic actions and decisions of the project's autopilot: who or which rule decided, when, and the outcome. */
export function AutopilotActivity({
  entries,
  users,
  checkButton,
  allHref,
  countLabel = "recent",
  children
}: {
  entries: AutopilotAuditEntry[];
  users: Map<string, string>;
  checkButton?: ReactNode;
  /** Link to the full, filtered list. */
  allHref?: string;
  countLabel?: string;
  /** Filters above and page links below the entries. */
  children?: { filters: ReactNode; pager: ReactNode };
}) {
  return (
    <article className="rf-panel p-5" id="autopilot">
      <div className="flex items-center justify-between">
        <h2 className="text-lg uppercase tracking-wider text-accent">Autopilot activity</h2>
        <div className="flex items-center gap-3">
          <span className="text-xs uppercase tracking-wider text-muted">
            {entries.length} {countLabel}
          </span>
          {allHref ? (
            <a href={allHref} className="text-xs uppercase tracking-wider text-muted hover:text-accent">
              View all
            </a>
          ) : null}
          {checkButton}
        </div>
      </div>
      {children?.filters}
      {entries.length === 0 ? (
        <EmptyState title="Nothing yet" description="Automatic actions and decisions about this project are listed here." />
      ) : (
        <ul className="mt-3 space-y-2 text-sm">
          {entries.map((entry) => (
            <li key={entry.id} className="border-b border-neutral-900 px-2 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[10px] font-bold uppercase tracking-wider text-accent">{entry.kind === "decision_answered" ? decidedLabel(entry.actorKind) : KIND_LABEL[entry.kind]}</span>
                <span className="text-text">{entry.summary}</span>
                <span className="ml-auto text-[10px] uppercase text-muted">{entry.createdAt.slice(0, 16).replace("T", " ")}</span>
              </div>
              <p className="mt-1 text-xs text-muted">
                {entry.outcome} • {describeActor(entry, users)} • {describeRule(entry.ruleId)}
              </p>
            </li>
          ))}
        </ul>
      )}
      {children?.pager}
    </article>
  );
}
