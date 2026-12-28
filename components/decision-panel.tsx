import Link from "next/link";
import type { ReactNode } from "react";

import { WorkflowHistoryLink } from "@/components/workflow-history-link";

import { answerDecisionAction } from "@/app/(workspace)/autonomy/actions";
import { EmptyState } from "@/components/empty-state";
import { whyCannotAnswer } from "@/lib/autonomy/decisions";
import { describeRule } from "@/lib/autonomy/labels";
import { shownAdvice } from "@/lib/autonomy/recommendation";
import { whyPersonAccepts } from "@/lib/autonomy/who-accepted";
import type { AttentionItem } from "@/lib/types";
import { MERGED_BY_HAND } from "@/lib/autonomy/who-accepted";

/** Groups decisions of a project that were batched together, newest batch first. */
export function groupDecisionBatches(items: AttentionItem[]): Array<{ batchId: string; projectId: string; items: AttentionItem[] }> {
  const batches = new Map<string, { batchId: string; projectId: string; items: AttentionItem[] }>();
  for (const item of items) {
    const batchId = item.decision?.batchId ?? item.projectId;
    const batch = batches.get(batchId) ?? { batchId, projectId: item.projectId, items: [] };
    batch.items.push(item);
    batches.set(batchId, batch);
  }
  return [...batches.values()].sort((a, b) => (b.items[0]?.createdAt ?? "").localeCompare(a.items[0]?.createdAt ?? ""));
}

/** Finished work that `answerDecision` lets only a person accept, and why. */
function WaitsForPerson({ item }: { item: AttentionItem }) {
  const why = whyPersonAccepts(item.decision);
  return why ? <p className="mt-1 text-xs text-warning">Waits for a person, who alone can accept this work. {why}</p> : null;
}

/**
 * "Needs your decision": the only place the app asks the user for something. Each decision says what happened, why the
 * app could not decide, what each option does and which policy rule asked, with answer controls.
 */
export function DecisionPanel({
  items,
  projectNames,
  viewerId,
  returnTo = "/dashboard",
  total,
  children
}: {
  items: AttentionItem[];
  projectNames: Map<string, string>;
  /** Who reads the page: an answer this account may not give is not offered. */
  viewerId: string;
  returnTo?: string;
  /** Questions in all pages, when `items` is one page. */
  total?: number;
  /** Filters above and page links below the questions. */
  children?: { filters: ReactNode; pager: ReactNode };
}) {
  const batches = groupDecisionBatches(items);
  return (
    <div className="rf-panel rf-clip border-warning p-6" id="decisions">
      <div className="mb-5 flex items-center justify-between">
        <h2 className="text-lg uppercase tracking-wider text-warning">Needs your decision</h2>
        <span className="text-xs uppercase tracking-wider text-muted">{total ?? items.length} waiting</span>
      </div>
      {children?.filters}
      {items.length === 0 ? (
        <EmptyState title="Nothing needs you" description="The app is handling everything it can. It will ask here when it cannot proceed." />
      ) : (
        <div className="space-y-6">
          {batches.map((batch) => (
            <section key={batch.batchId} className="space-y-3">
              <p className="text-[10px] uppercase tracking-wider text-muted">
                {projectNames.get(batch.projectId) ?? batch.projectId} • {batch.items.length} question{batch.items.length === 1 ? "" : "s"}
              </p>
              <ul className="space-y-3 text-sm">
                {batch.items.map((item) => (
                  <li key={item.id} id={`decision-${item.id}`} className="border border-warning/60 bg-black p-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="font-semibold text-text">{item.title}</p>
                      <span className="ml-auto text-[10px] uppercase text-muted">{item.createdAt.slice(0, 16).replace("T", " ")}</span>
                    </div>
                    <p className="mt-2 font-medium text-text">{item.decision?.question}</p>
                    <p className="mt-2 whitespace-pre-line text-muted">{item.detail.slice((item.decision?.question ?? "").length).trim()}</p>
                    {item.decision?.details ? (
                      <details className="mt-2 text-xs text-muted">
                        <summary className="cursor-pointer uppercase tracking-wider hover:text-accent">Details (files, commits and sessions, for someone who reads code)</summary>
                        <p className="mt-1 whitespace-pre-line">{item.decision.details}</p>
                      </details>
                    ) : null}
                    <p className="mt-2 text-[10px] uppercase tracking-wider text-muted">Asked because: {describeRule(item.decision?.ruleId ?? "")}</p>
                    <WaitsForPerson item={item} />
                    {/* Boxed, so text quoted above (agent or owner words) cannot pass for the app's advice. */}
                    <div className="mt-3 border border-muted/60 p-3">
                      <p className="text-[10px] uppercase tracking-wider text-muted">Advice</p>
                      <p className="mt-1 whitespace-pre-line text-muted">{shownAdvice(item)}</p>
                    </div>
                    <div className="mt-3 space-y-2">
                      {/* "Already merged by hand", which older questions offered, is no longer taken (decision 0066). */}
                      {item.decision?.options.filter((option) => !(item.decision!.action.type === "integration_review" && option.id === MERGED_BY_HAND)).map((option) => {
                        const refused = whyCannotAnswer(viewerId, item, option.id);
                        return refused ? (
                        <p key={option.id} className="text-xs text-warning">
                          {option.label}: {refused}
                        </p>
                        ) : (
                        <form key={option.id} action={answerDecisionAction} className="flex flex-wrap items-center gap-2">
                          <input type="hidden" name="itemId" value={item.id} />
                          <input type="hidden" name="optionId" value={option.id} />
                          <input type="hidden" name="returnTo" value={returnTo} />
                          {option.needsText ? (
                            <input name="text" required placeholder={option.description} aria-label={option.label} className="rf-input min-w-[16rem] flex-1" />
                          ) : null}
                          {item.decision?.action.type === "approve_plan" && option.id === "approve" ? (
                            <input name="text" maxLength={4000} placeholder="Conditions (optional)" aria-label="Conditions (optional)" className="rf-input min-w-[16rem] flex-1" />
                          ) : null}
                          <button
                            type="submit"
                            className={
                              option.id === "approve" || option.id === "accept"
                                ? "rf-button-primary"
                                : // Closes a plan: the danger style, never primary.
                                  option.id === "release"
                                  ? "rf-button-secondary border-danger text-danger hover:bg-danger"
                                  : "rf-button-secondary"
                            }
                            title={option.description}
                          >
                            {option.label}
                          </button>
                          {!option.needsText ? <span className="text-xs text-muted">{option.description}</span> : null}
                        </form>
                        );
                      })}
                    </div>
                    {item.link ? (
                      <Link href={item.link} className="mt-3 inline-block text-xs uppercase tracking-wider text-muted hover:text-accent">
                        Open details
                      </Link>
                    ) : null}
                    <WorkflowHistoryLink action={item.decision?.action} className="ml-4 mt-3 inline-block text-xs uppercase tracking-wider text-muted hover:text-accent" />
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
      {children?.pager}
    </div>
  );
}
