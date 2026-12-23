import Link from "next/link";

import { askOwnerAction } from "@/app/(workspace)/projects/[projectId]/actions";
import type { ConsultAnswer, Playbook, PlaybookRun } from "@/lib/types";

const ASK_LABELS: Record<string, string> = { "architect-owner": "Ask the architect", "security-owner": "Ask security", "ux-designer-owner": "Ask the UX designer" };

export function askLabel(owner: Pick<Playbook, "name" | "templateKey">): string {
  return (owner.templateKey && ASK_LABELS[owner.templateKey]) || `Ask ${owner.name}`;
}

const CONFIDENCE_STYLE: Record<ConsultAnswer["confidence"], string> = { high: "text-success", medium: "text-warning", low: "text-danger" };

export function AnswerView({ answer }: { answer: ConsultAnswer }) {
  return (
    <div className="space-y-2 text-sm">
      <p className="whitespace-pre-wrap">{answer.answer}</p>
      <p className="text-xs text-muted">
        Confidence: <span className={CONFIDENCE_STYLE[answer.confidence]}>{answer.confidence}</span>
        {answer.sources.length ? ` • Relied on: ${answer.sources.map((source) => `${source.kind === "document" ? "doc" : "code"} ${source.path}`).join(", ")}` : ""}
      </p>
      {answer.proposedDocChange ? (
        <p className="text-xs text-muted">
          Proposed documentation change ({answer.proposedDocChange.files.map((file) => file.path).join(", ")}): {answer.proposedDocChange.reason}
        </p>
      ) : null}
    </div>
  );
}

/** "Ask the architect" / "Ask security" forms, the answers so far and the owners' recent decisions. */
export function OwnersPanel({
  projectId,
  owners,
  consults,
  decisions
}: {
  projectId: string;
  owners: Playbook[];
  consults: Array<{ run: PlaybookRun; owner: Playbook }>;
  decisions: Array<{ run: PlaybookRun; owner: Playbook }>;
}) {
  if (!owners.length) {
    return null;
  }
  return (
    <article className="rf-panel p-5" data-testid="owners-panel">
      <h2 className="text-lg uppercase tracking-wider text-accent">Owners</h2>
      <p className="mt-1 text-sm text-muted">Owners keep the design and security of this project deliberate. Ask them anything; they answer from their documents and the code.</p>
      <div className="mt-3 grid gap-3 lg:grid-cols-2">
        {owners.map((owner) => (
          <form key={owner.id} action={askOwnerAction} className="space-y-2 border border-neutral-900 bg-black p-3">
            <input type="hidden" name="projectId" value={projectId} />
            <input type="hidden" name="ownerId" value={owner.id} />
            <label className="block text-xs uppercase tracking-wider text-accent">
              {askLabel(owner)}
              <textarea name="question" required maxLength={4000} rows={2} className="rf-input mt-2" placeholder="What do you want to know?" />
            </label>
            <button type="submit" className="rf-button-secondary">
              Ask
            </button>
          </form>
        ))}
      </div>
      {consults.length ? (
        <ul className="mt-4 space-y-2 text-sm">
          {consults.map(({ run, owner }) => (
            <li key={run.id} className="border border-neutral-900 bg-black px-3 py-2">
              <p className="text-xs text-muted">
                {owner.name} • {run.createdAt.slice(0, 16).replace("T", " ")} • <Link href={`/playbooks/${owner.id}?run=${run.id}`}>run</Link>
              </p>
              <p className="font-medium">{run.owner?.question}</p>
              {run.owner?.answer ? (
                <AnswerView answer={run.owner.answer} />
              ) : (
                <p className="text-muted">{run.status === "failed" ? `No answer: ${run.error ?? "the run failed"}` : "Working on it…"}</p>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {decisions.length ? (
        <div className="mt-4">
          <h3 className="text-xs uppercase tracking-wider text-muted">Owner decisions</h3>
          <ul className="mt-2 space-y-1 text-sm">
            {decisions.map(({ run, owner }) => (
              <li key={run.id} className="border border-neutral-900 bg-black px-3 py-2">
                {owner.name} • {run.owner?.kind === "plan_review" ? "plan" : run.owner?.sessionId ?? "review"} • {run.owner?.verdict?.decision ?? run.status}
                {run.owner?.verdict ? ` — ${run.owner.verdict.summary}` : ""}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </article>
  );
}
