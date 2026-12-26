import Link from "next/link";

import { acknowledgeAttentionAction, dismissAttentionAction } from "@/app/(workspace)/playbooks/actions";
import type { ReactNode } from "react";

import { EmptyState } from "@/components/empty-state";
import { MAX_ATTENTION_VERSION_CHARS, type AttentionItem, type AttentionVersion } from "@/lib/types";

const SEVERITY_STYLES: Record<AttentionItem["severity"], string> = {
  info: "border border-accent bg-accent/10 text-accent",
  warning: "border border-warning bg-warning/20 text-warning",
  critical: "border border-danger bg-danger/20 text-danger"
};

const when = (date: string) => date.slice(0, 16).replace("T", " ");

/** How often an item was raised, when its text last changed, and the wordings it had before. */
function Repeats({ item }: { item: AttentionItem }) {
  const seen = item.seenCount ?? 1;
  const history = item.history ?? [];
  const facts = [
    item.textUpdatedAt ? `Updated ${when(item.textUpdatedAt)} (${item.versionCount ?? history.length + 1} versions)` : "",
    seen > 1 ? `Seen ${seen} times, last seen ${when(item.lastSeenAt ?? item.updatedAt)}` : ""
  ].filter(Boolean);
  if (!facts.length) return null;
  return (
    <div className="mt-2 text-xs text-muted">
      <p>{facts.join(" • ")}</p>
      {history.length ? (
        <details className="mt-1">
          <summary className="cursor-pointer uppercase tracking-wider hover:text-accent">
            Earlier versions ({history.length}
            {(item.versionCount ?? 1) - 1 > history.length ? ", older ones not kept" : ""})
          </summary>
          <ul className="mt-2 space-y-2 border-l border-neutral-900 pl-3">
            {[...history].reverse().map((version, index) => (
              <li key={`${version.date}-${index}`}>
                <p className="text-text">
                  {when(version.date)} • {version.severity} • {version.title}
                </p>
                <p className="whitespace-pre-line">{version.detail}</p>
                {version.recommendation ? <p>Next: {version.recommendation}</p> : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

/** Whether an earlier description is the current one: equal, or only cut with `…` at the history cap. */
function sameDescription(version: AttentionVersion, current: string): boolean {
  if (version.detail === current) return true;
  const stored = version.title.length + version.detail.length + (version.recommendation?.length ?? 0);
  return stored === MAX_ATTENTION_VERSION_CHARS && version.detail.endsWith("…") && current.startsWith(version.detail.slice(0, -1));
}

/** The description, or "Was: … / Now: …" when the last repeat changed the title or the description. */
function Description({ item }: { item: AttentionItem }) {
  const was = item.history?.at(-1);
  const titleChanged = Boolean(was) && was!.title !== item.title;
  return (
    <p className="mt-2 whitespace-pre-line text-muted">
      {was && (titleChanged || !sameDescription(was, item.detail))
        ? `Was: ${titleChanged ? `${was.title} • ` : ""}${was.detail}\nNow: ${item.detail}`
        : item.detail}
    </p>
  );
}

/** "Needs your attention" inbox: items raised by playbook runs, with acknowledge and dismiss. */
export function AttentionPanel({
  items,
  projectNames,
  returnTo = "/dashboard",
  title = "Needs your attention",
  total,
  children
}: {
  items: AttentionItem[];
  projectNames: Map<string, string>;
  returnTo?: string;
  title?: string;
  /** Open items in all pages, when `items` is one page. Without it `items` is everything and the first 10 are shown. */
  total?: number;
  /** Filters above and page links below the items. */
  children?: { filters: ReactNode; pager: ReactNode };
}) {
  const shown = total === undefined ? items.slice(0, 10) : items;
  return (
    <div className="rf-panel rf-clip p-6" id="attention">
      <div className="mb-5 flex items-center justify-between">
        <h2 className="text-lg uppercase tracking-wider text-accent">{title}</h2>
        <span className="text-xs uppercase tracking-wider text-muted">{total ?? items.length} open</span>
      </div>
      {children?.filters}
      {items.length === 0 ? (
        <EmptyState title="All clear" description="No playbook has raised anything for you." />
      ) : (
        <ul className="space-y-3 text-sm">
          {shown.map((item) => (
            <li key={item.id} className="border border-neutral-900 bg-black p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className={`px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider ${SEVERITY_STYLES[item.severity]}`}>{item.severity}</span>
                <p className="font-semibold text-text">{item.title}</p>
                <span className="ml-auto text-[10px] uppercase text-muted">
                  {projectNames.get(item.projectId) ?? item.projectId} • {item.createdAt.slice(0, 16).replace("T", " ")}
                </span>
              </div>
              <Description item={item} />
              {item.recommendation ? <p className="mt-1 text-xs text-text">Next: {item.recommendation}</p> : null}
              <Repeats item={item} />
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <form action={acknowledgeAttentionAction}>
                  <input type="hidden" name="itemId" value={item.id} />
                  <input type="hidden" name="returnTo" value={returnTo} />
                  <button type="submit" className="rf-button-secondary">
                    Acknowledge
                  </button>
                </form>
                <form action={dismissAttentionAction}>
                  <input type="hidden" name="itemId" value={item.id} />
                  <input type="hidden" name="returnTo" value={returnTo} />
                  <button type="submit" className="rf-button-secondary">
                    Dismiss
                  </button>
                </form>
                {item.link ? (
                  <Link href={item.link} className="text-xs uppercase tracking-wider text-muted hover:text-accent">
                    {item.link.includes("/sessions/") ? "View session" : "View report"}
                  </Link>
                ) : null}
              </div>
            </li>
          ))}
        </ul>
      )}
      {total === undefined && items.length > 10 ? <p className="mt-3 text-xs text-muted">{items.length - 10} more open items.</p> : null}
      {children?.pager}
    </div>
  );
}
