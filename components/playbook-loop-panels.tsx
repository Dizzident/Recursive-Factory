import { restorePlaybookVersionAction } from "@/app/(workspace)/playbooks/actions";
import { GRADE_CRITERION_LABELS } from "@/lib/playbooks/grading";
import { describeChange, proposalDiff } from "@/lib/playbooks/proposals";
import type { OutcomeComparison } from "@/lib/playbooks/proposals";
import { diffConfigs } from "@/lib/playbooks/snapshot";
import type { ConfigDiffEntry } from "@/lib/playbooks/snapshot";
import { formatTimestamp } from "@/lib/playbooks/view";
import type { PlaybookProposal, PlaybookVersion, RunGrade } from "@/lib/types";

const GRADE_STYLE = (overall: number) => (overall >= 4 ? "text-success" : overall >= 3 ? "text-warning" : "text-danger");

export function GradeBadge({ grade }: { grade: RunGrade }) {
  const detail = Object.entries(grade.scores)
    .map(([key, value]) => `${GRADE_CRITERION_LABELS[key as keyof typeof GRADE_CRITERION_LABELS]} ${value}`)
    .join(" • ");
  return (
    <span title={`${detail} — ${grade.justification}`} className={`font-semibold ${GRADE_STYLE(grade.overall)}`}>
      {grade.overall}/5
    </span>
  );
}

/** Line diff for the prompt fields, before/after for the rest. */
export function ConfigDiff({ entries }: { entries: ConfigDiffEntry[] }) {
  if (!entries.length) {
    return <p className="text-xs text-muted">No differences.</p>;
  }
  return (
    <div className="space-y-3">
      {entries.map((entry) => (
        <div key={entry.field}>
          <p className="text-[10px] uppercase tracking-wider text-accent">{entry.field}</p>
          {entry.lines ? (
            <pre className="max-h-72 overflow-auto whitespace-pre-wrap border border-neutral-900 bg-black p-2 font-mono text-[11px]">
              {entry.lines
                .filter((line, index, all) => line.kind !== "same" || all.slice(Math.max(0, index - 2), index + 3).some((near) => near.kind !== "same"))
                .map((line, index) => (
                  <span key={index} className={`block ${line.kind === "added" ? "bg-success/10 text-success" : line.kind === "removed" ? "bg-danger/10 text-danger" : "text-muted"}`}>
                    {line.kind === "added" ? "+ " : line.kind === "removed" ? "- " : "  "}
                    {line.text}
                  </span>
                ))}
            </pre>
          ) : (
            <p className="font-mono text-xs">
              <span className="text-danger">{entry.before}</span> → <span className="text-success">{entry.after}</span>
            </p>
          )}
        </div>
      ))}
    </div>
  );
}

export function PlaybookVersionHistory({ playbookId, versions }: { playbookId: string; versions: PlaybookVersion[] }) {
  return (
    <div className="rf-panel p-5" id="versions">
      <h2 className="mb-3 text-lg font-semibold uppercase tracking-wider text-accent">Version history</h2>
      <ul className="space-y-2 text-sm">
        {versions.map((version, index) => {
          const previous = versions[index + 1];
          return (
            <li key={version.id} className="border border-neutral-900 bg-black p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p>
                  <span className="font-semibold">v{version.number}</span>
                  {index === 0 ? <span className="ml-2 text-xs text-success">current</span> : null}
                  <span className="ml-3 text-xs text-muted">
                    {formatTimestamp(version.createdAt)} • {version.author}
                  </span>
                </p>
                {index > 0 ? (
                  <form action={restorePlaybookVersionAction}>
                    <input type="hidden" name="playbookId" value={playbookId} />
                    <input type="hidden" name="version" value={version.number} />
                    <button type="submit" className="rf-button-secondary">
                      Restore this version
                    </button>
                  </form>
                ) : null}
              </div>
              <p className="mt-1 text-xs text-muted">{version.note}</p>
              {previous ? (
                <details className="mt-2">
                  <summary className="cursor-pointer text-xs text-accent">Changes from v{previous.number}</summary>
                  <div className="mt-2">
                    <ConfigDiff entries={diffConfigs(previous.config, version.config)} />
                  </div>
                </details>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const OUTCOME_STYLE = { helped: "text-success", no_change: "text-muted", worse: "text-danger", pending: "text-muted" } as const;

export function ProposalCard({ proposal, outcome, showDiff = true }: { proposal: PlaybookProposal; outcome?: OutcomeComparison; showDiff?: boolean }) {
  return (
    <div className="border border-neutral-900 bg-black p-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-semibold">Change {describeChange(proposal.change)}</p>
        <span className="text-xs uppercase tracking-wider text-muted">
          {proposal.status}
          {proposal.appliedVersion ? ` • v${proposal.appliedVersion}` : ""}
        </span>
      </div>
      <p className="mt-1 text-xs text-muted">
        Priority <span className="text-text">{proposal.grade.priority}/100</span> • impact {proposal.grade.impact} • evidence {proposal.grade.evidence} • risk {proposal.grade.risk} • effort {proposal.grade.effort}
      </p>
      <p className="mt-2 whitespace-pre-line">{proposal.rationale}</p>
      {proposal.rejectionReason ? <p className="mt-2 text-xs text-danger">Rejected: {proposal.rejectionReason}</p> : null}
      {outcome ? (
        <p className={`mt-2 text-xs ${OUTCOME_STYLE[outcome.verdict]}`}>
          Outcome check: {outcome.verdict.replace("_", " ")} — {outcome.reasons.join("; ")}
          {outcome.recommendRestoreVersion ? ` — restore v${outcome.recommendRestoreVersion} from the version history.` : ""}
        </p>
      ) : null}
      {showDiff && proposal.status === "pending" ? (
        <details className="mt-2" open>
          <summary className="cursor-pointer text-xs text-accent">Diff against the current version</summary>
          <div className="mt-2">
            <ConfigDiff entries={proposalDiff(proposal)} />
          </div>
        </details>
      ) : null}
    </div>
  );
}
