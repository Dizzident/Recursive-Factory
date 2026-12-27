import Link from "next/link";

import type { NowLine, NowPanel as Panel } from "@/lib/dashboard/now";

const DOT: Record<NowLine["tone"], string> = {
  running: "animate-pulse bg-success",
  waiting: "bg-warning",
  attention: "bg-danger"
};

/** The Dashboard's "What the app is doing now": the sentences come from `describeNow` (lib/dashboard/now.ts). */
export function NowPanel({ panel, showProjectNames }: { panel: Panel; showProjectNames: boolean }) {
  return (
    <div className="rf-panel rf-clip p-6" id="now">
      <h2 className="mb-4 text-lg uppercase tracking-wider text-accent">What the app is doing now</h2>
      {panel.quiet ? <p className="text-sm text-muted">{panel.quiet}</p> : null}
      <div className="space-y-4">
        {panel.groups.map((group) => (
          <section key={group.projectId} aria-label={group.projectName}>
            {showProjectNames ? <h3 className="mb-2 text-xs uppercase tracking-wider text-muted">{group.projectName}</h3> : null}
            <ul className="space-y-2 text-sm">
              {group.lines.map((line, index) => (
                <li key={index} data-tone={line.tone} className="flex items-start gap-3 border-b border-neutral-900 px-2 py-2">
                  <span aria-hidden="true" className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${DOT[line.tone]}`} />
                  <div className="min-w-0">
                    <p className={line.tone === "attention" ? "text-danger" : "text-text"}>
                      {line.href ? (
                        <Link href={line.href} className="hover:text-accent">
                          {line.text}
                        </Link>
                      ) : (
                        line.text
                      )}
                    </p>
                    {line.quotes?.map((quote, at) => (
                      <p key={at} className="mt-1 break-words text-xs text-muted">
                        {quote.label}: &ldquo;{quote.text}&rdquo;
                      </p>
                    ))}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
