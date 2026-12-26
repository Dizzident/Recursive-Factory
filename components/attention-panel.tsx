import Link from "next/link";

import { acknowledgeAttentionAction, dismissAttentionAction } from "@/app/(workspace)/playbooks/actions";
import type { ReactNode } from "react";

import { EmptyState } from "@/components/empty-state";
import { laterReports } from "@/lib/notices/same-condition";
import { AGENT_TEXT_HEADING, inQuotes, splitAgentText } from "@/lib/playbooks/text";
import { MAX_ATTENTION_VERSION_CHARS, type AttentionItem, type AttentionVersion } from "@/lib/types";

const SEVERITY_STYLES: Record<AttentionItem["severity"], string> = {
  info: "border border-accent bg-accent/10 text-accent",
  warning: "border border-warning bg-warning/20 text-warning",
  critical: "border border-danger bg-danger/20 text-danger"
};

const when = (date: string) => date.slice(0, 16).replace("T", " ");

/** What the page knows about an item beside its record. */
export interface AttentionNote {
  /** What only the user can do: the app's own fixed text, never an agent's. */
  userAction?: string;
  /** The playbook whose finding it is. */
  reportedBy?: string;
  /** For a rollup: the open notices it lists, most severe first. */
  lists?: Array<{ id: string; title: string; severity: AttentionItem["severity"] }>;
  /** A notice the Team Manager thinks is about the same condition. */
  sameAs?: { id: string; title: string };
}

const EVENT_LABELS = { closed: "Closed", reopened: "Opened again", raised: "Raised" } as const;

/** Notices a rollup shows at once; its link leads to all of them. */
const MAX_LISTED = 50;

/** What happened to the notice. */
function Trail({ item }: { item: AttentionItem }) {
  const events = item.events ?? [];
  if (!events.length) return null;
  return (
    <details className="mt-1">
      <summary className="cursor-pointer uppercase tracking-wider hover:text-accent">What happened to it ({events.length})</summary>
      <ul className="mt-2 space-y-2 border-l border-neutral-900 pl-3">
        {[...events].reverse().map((event, index) => (
          <li key={`${event.at}-${index}`}>
            {when(event.at)} • {EVENT_LABELS[event.what]} by {event.by === "app" ? "the app" : event.by} • {event.note}
          </li>
        ))}
      </ul>
    </details>
  );
}

/** What later runs reported for the same notice in other words: always open, so a new problem is never behind an old text. */
function LaterReports({ item }: { item: AttentionItem }) {
  const { shown: reports, leftOut, count } = laterReports(item);
  if (!reports.length) return null;
  return (
    <div className="mt-2 border border-neutral-900 p-3 text-xs text-muted">
      <p className="text-text">
        {count} later {count === 1 ? "report" : "reports"} in other words, the latest of {when(reports.at(-1)!.date)}. Newest first:
      </p>
      <Wordings versions={reports} />
      {leftOut > 0 ? (
        <p className="mt-2">
          {leftOut} older {leftOut === 1 ? "report is" : "reports are"} left out here.{" "}
          {item.sourcePlaybookId ? <Link href={`/playbooks/${item.sourcePlaybookId}`} className="underline hover:text-accent">Read them in this playbook&apos;s runs</Link> : null}
        </p>
      ) : null}
    </div>
  );
}

function Wordings({ versions }: { versions: AttentionVersion[] }) {
  return (
    <ul className="mt-2 space-y-2 border-l border-neutral-900 pl-3">
      {[...versions].reverse().map((version, index) => (
        <li key={`${version.date}-${index}`}>
          <p className="text-text">
            {when(version.date)} • {version.severity} • {version.title}
          </p>
          <p className="whitespace-pre-line">{version.detail}</p>
          {version.recommendation ? <p>Next: {version.recommendation}</p> : null}
          {version.joined && version.link ? <Link href={version.link} className="uppercase tracking-wider hover:text-accent">View report</Link> : null}
        </li>
      ))}
    </ul>
  );
}

/** How often an item was raised, when its text last changed, and the wordings it had before. */
function Repeats({ item }: { item: AttentionItem }) {
  const seen = item.seenCount ?? 1;
  const all = item.history ?? [];
  const history = all.filter((version) => !version.joined);
  const dropped = (item.versionCount ?? 1) - 1 > all.length ? ", older ones not kept" : "";
  // A later report leaves the text as it was, so it is no "Updated".
  const updated = item.textUpdatedAt && (item.versionCount || all.length) && !all.at(-1)?.joined;
  const facts = [
    updated ? `Updated ${when(item.textUpdatedAt!)} (${item.versionCount ?? all.length + 1} versions)` : "",
    seen > 1 ? `Seen ${seen} times, last seen ${when(item.lastSeenAt ?? item.updatedAt)}` : ""
  ].filter(Boolean);
  if (!facts.length && !history.length && !item.events?.length) return null;
  return (
    <div className="mt-2 text-xs text-muted">
      {facts.length ? <p>{facts.join(" • ")}</p> : null}
      {history.length ? (
        <details className="mt-1">
          <summary className="cursor-pointer uppercase tracking-wider hover:text-accent">
            Earlier versions ({history.length}
            {dropped})
          </summary>
          <Wordings versions={history} />
        </details>
      ) : null}
      <Trail item={item} />
    </div>
  );
}

/** Whether an earlier description is the current one: equal, or only cut with `…` at the history cap. */
function sameDescription(version: AttentionVersion, current: string): boolean {
  if (version.detail === current) return true;
  const stored = version.title.length + version.detail.length + (version.recommendation?.length ?? 0);
  return stored === MAX_ATTENTION_VERSION_CHARS && version.detail.endsWith("…") && current.startsWith(version.detail.slice(0, -1));
}

/** The app's own part as text, an agent's part in a frame of its own: however a line wraps, it cannot pass for the app's. */
function DetailText({ item }: { item: AttentionItem }) {
  // Only the app writes such a detail; in a finding the heading would be an agent's words too.
  const parts = item.appNotice ? splitAgentText(item.detail) : undefined;
  if (!parts) return item.detail;
  return (
    <>
      {parts.app}
      <span className="mt-2 block border-l-2 border-neutral-700 pl-3">
        <span className="block text-xs uppercase tracking-wider">{AGENT_TEXT_HEADING}</span>
        {parts.agent}
      </span>
    </>
  );
}

/** The description, or "Was: … / Now: …" when the last repeat changed the title or the description. */
function Description({ item }: { item: AttentionItem }) {
  const was = item.history?.filter((version) => !version.joined).at(-1);
  const titleChanged = Boolean(was) && was!.title !== item.title;
  // A digest or a run that did not finish is another one each time: what it was before is under "Earlier versions".
  const changed = was && !item.appNotice && (titleChanged || !sameDescription(was, item.detail));
  return (
    <p className="mt-2 whitespace-pre-line text-muted">
      {changed ? `Was: ${titleChanged ? `${was.title} • ` : ""}${was.detail}\nNow: ${item.detail}` : <DetailText item={item} />}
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
  notes,
  id = "attention",
  children
}: {
  items: AttentionItem[];
  projectNames: Map<string, string>;
  returnTo?: string;
  title?: string;
  /** Open items in all pages, when `items` is one page. Without it `items` is everything and the first 10 are shown. */
  total?: number;
  notes?: Map<string, AttentionNote>;
  id?: string;
  /** Filters above and page links below the items. */
  children?: { filters: ReactNode; pager: ReactNode };
}) {
  const shown = total === undefined ? items.slice(0, 10) : items;
  return (
    <div className="rf-panel rf-clip p-6" id={id}>
      <div className="mb-5 flex items-center justify-between">
        <h2 className="text-lg uppercase tracking-wider text-accent">{title}</h2>
        <span className="text-xs uppercase tracking-wider text-muted">{total ?? items.length} open</span>
      </div>
      {children?.filters}
      {items.length === 0 ? (
        <EmptyState title="All clear" description="No playbook has raised anything for you." />
      ) : (
        <ul className="space-y-3 text-sm">
          {shown.map((item) => {
            const note = notes?.get(item.id);
            return (
            <li key={item.id} className="border border-neutral-900 bg-black p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className={`px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider ${SEVERITY_STYLES[item.severity]}`}>{item.severity}</span>
                {item.high ? <span className="border border-warning px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-warning">High</span> : null}
                {note?.userAction ? <span className="border border-warning bg-warning/20 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-warning">Only you</span> : null}
                <p className="font-semibold text-text">{item.title}</p>
                <span className="ml-auto text-[10px] uppercase text-muted">
                  {projectNames.get(item.projectId) ?? item.projectId} • {item.createdAt.slice(0, 16).replace("T", " ")}
                </span>
              </div>
              <Description item={item} />
              {note?.userAction ? <p className="mt-1 text-xs text-warning">What you have to do: {note.userAction}</p> : null}
              {item.recommendation && !note?.userAction ? <p className="mt-1 text-xs text-text">Next: {item.recommendation}</p> : null}
              {note?.sameAs ? <p className="mt-1 text-xs text-muted">The Team Manager thinks this is the same condition as {inQuotes(note.sameAs.title, 200)} ({note.sameAs.id}).</p> : null}
              {note?.reportedBy ? <p className="mt-1 text-xs text-muted">Reported by the playbook {note.reportedBy}. The app has not checked it.</p> : null}
              {note?.lists ? (
                <ul className="mt-2 space-y-1 border-l border-neutral-900 pl-3 text-xs text-muted">
                  {note.lists.slice(0, MAX_LISTED).map((listed) => (
                    <li key={listed.id}>
                      {listed.severity} • <Link href={`/dashboard?att_q=${listed.id}#attention`} className="text-text hover:text-accent">{listed.title}</Link>
                    </li>
                  ))}
                  <li>
                    {note.lists.length > MAX_LISTED ? `${note.lists.length - MAX_LISTED} more are not listed here. ` : ""}
                    <Link href={`/dashboard?att_q=${item.id}#attention`} className="uppercase tracking-wider hover:text-accent">Show all {note.lists.length} in full</Link>
                  </li>
                </ul>
              ) : null}
              <LaterReports item={item} />
              <Repeats item={item} />
              <div className="mt-3 flex flex-wrap items-center gap-2">
                {note?.lists?.length ? null : (
                  <>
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
                  </>
                )}
                {item.link ? (
                  <Link href={item.link} className="text-xs uppercase tracking-wider text-muted hover:text-accent">
                    {item.link.includes("/sessions/") ? "View session" : "View report"}
                  </Link>
                ) : null}
              </div>
            </li>
            );
          })}
        </ul>
      )}
      {total === undefined && items.length > 10 ? <p className="mt-3 text-xs text-muted">{items.length - 10} more open items.</p> : null}
      {children?.pager}
    </div>
  );
}
