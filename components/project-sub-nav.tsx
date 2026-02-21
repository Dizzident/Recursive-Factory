import Link from "next/link";

const tabs = [
  { key: "overview", label: "Overview", suffix: "" },
  { key: "sessions", label: "Sessions", suffix: "/sessions" },
  { key: "repositories", label: "Repositories", suffix: "/repositories" },
  { key: "docs", label: "Documentation", suffix: "/docs" }
] as const;

export function ProjectSubNav({ projectId, active }: { projectId: string; active: (typeof tabs)[number]["key"] }) {
  return (
    <nav className="flex flex-wrap gap-2 rounded-lg border border-slate-200 bg-panel p-2">
      {tabs.map((tab) => (
        <Link
          key={tab.key}
          href={`/projects/${projectId}${tab.suffix}`}
          className={`rounded-md px-3 py-1.5 text-sm font-medium ${
            active === tab.key ? "bg-accent text-white" : "text-slate-700 hover:bg-slate-100"
          }`}
        >
          {tab.label}
        </Link>
      ))}
    </nav>
  );
}
