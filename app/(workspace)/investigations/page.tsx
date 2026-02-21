import Link from "next/link";
import { redirect } from "next/navigation";

import { EmptyState } from "@/components/empty-state";
import { requireSessionUser } from "@/lib/auth";
import { runInvestigation } from "@/lib/mock-db";

async function startInvestigationAction(formData: FormData) {
  "use server";

  const query = String(formData.get("query") || "").trim();
  const scope = String(formData.get("scope") || "parent_repo");

  if (!query) {
    redirect("/investigations?error=missing_query");
  }

  const encodedQuery = encodeURIComponent(query);
  const normalizedScope = scope === "all_services" ? "all_services" : "parent_repo";
  redirect(`/investigations?query=${encodedQuery}&scope=${normalizedScope}`);
}

export default async function InvestigationsPage({
  searchParams
}: {
  searchParams: Promise<{ query?: string; scope?: "parent_repo" | "all_services"; error?: string }>;
}) {
  await requireSessionUser();
  const params = await searchParams;
  const query = params.query?.trim();
  const scope = params.scope === "all_services" ? "all_services" : "parent_repo";
  const result = query ? runInvestigation(query, scope) : null;
  const markdown = result
    ? [
        `# Investigation Report`,
        ``,
        `- Query: ${result.query}`,
        `- Scope: ${result.scope === "all_services" ? "All Services" : "Parent Repo Only"}`,
        `- Generated: ${new Date(result.generatedAt).toISOString()}`,
        ``,
        `## Summary`,
        result.summary,
        ``,
        `## Findings`,
        ...result.items.map((item) => `- ${item.service} • ${item.filePath} • ${item.githubUrl}`)
      ].join("\n")
    : "";
  const exportHref = result ? `data:text/markdown;charset=utf-8,${encodeURIComponent(markdown)}` : "#";

  return (
    <section className="space-y-6">
      <div className="rounded-xl border border-slate-200 bg-panel p-6">
        <h1 className="text-2xl font-bold">Investigation Mode</h1>
        <p className="mt-2 text-sm text-muted">
          Run deep-dive analysis queries across parent repository or all linked services.
        </p>

        {params.error ? (
          <p className="mt-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            Enter an investigation query before starting.
          </p>
        ) : null}

        <form action={startInvestigationAction} className="mt-6 space-y-4">
          <label className="block text-sm font-medium">
            Investigation Query
            <input
              name="query"
              defaultValue={query ?? ""}
              placeholder="Analyze security patterns across all services"
              className="mt-1 w-full rounded-md border border-slate-300 px-3 py-2"
            />
          </label>

          <fieldset className="space-y-2">
            <legend className="text-sm font-medium">Scope Selector</legend>
            <label className="flex items-center gap-2 text-sm">
              <input type="radio" name="scope" value="parent_repo" defaultChecked={scope === "parent_repo"} />
              Parent Repo Only
            </label>
            <label className="flex items-center gap-2 text-sm">
              <input type="radio" name="scope" value="all_services" defaultChecked={scope === "all_services"} />
              All Services
            </label>
          </fieldset>

          <div className="flex flex-wrap gap-2">
            <button type="submit" className="rounded-md bg-accent px-4 py-2 text-sm font-semibold text-white hover:opacity-90">
              Start Investigation
            </button>
            <a
              href={exportHref}
              download={result ? `investigation-${Date.now()}.md` : undefined}
              className={`rounded-md border px-4 py-2 text-sm font-medium ${
                result ? "border-slate-300 hover:bg-slate-50" : "cursor-not-allowed border-slate-200 text-slate-400"
              }`}
            >
              Export Report
            </a>
            <Link href="/investigations" className="rounded-md border border-slate-300 px-4 py-2 text-sm font-medium hover:bg-slate-50">
              Close
            </Link>
          </div>
        </form>
      </div>

      <div className="rounded-xl border border-slate-200 bg-panel p-6">
        <h2 className="text-lg font-semibold">Results</h2>
        {!result ? (
          <div className="mt-3">
            <EmptyState title="No Results Loaded" description="Enter a query and click Start Investigation." />
          </div>
        ) : (
          <div className="mt-4 space-y-4">
            <p className="rounded-md bg-slate-100 px-3 py-2 text-sm">{result.summary}</p>
            {result.items.map((item) => (
              <article key={`${item.service}-${item.filePath}`} className="rounded-md border border-slate-200 p-4">
                <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-sm">
                  <p className="font-medium">
                    {item.service} • {item.filePath}
                  </p>
                  <a href={item.githubUrl} target="_blank" rel="noreferrer" className="font-medium text-accent">
                    Open in GitHub
                  </a>
                </div>
                <pre className="overflow-x-auto rounded-md bg-slate-900 p-3 text-xs text-emerald-300">{item.snippet}</pre>
              </article>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
